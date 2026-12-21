// Pump.fun 6H Paper Sprint bot: paper money only, no network, no real orders.
//
// Idea: most fresh pump.fun curves die, so this bot only buys early momentum
// that many distinct wallets are already paying for, and it leaves quickly.
// A coin must show broad buying (many unique buyers, buy volume well above
// sell volume, no single wallet dominating, the creator not selling), a
// price that has risen from its first trade without already rolling over
// from its peak, and fresh net buying in the last ~100 slots. Position size
// follows the curve's own size cap, so early thin curves get small stakes.
// Exits are mechanical: a hard stop, a trailing stop once a position has
// been meaningfully green, a take-profit, a creator-sell exit, a flow
// reversal exit, and time/staleness stops so the five position slots keep
// turning over into new coins instead of sitting in dead ones.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry filters -------------------------------------------------------
const MIN_AGE_SLOTS = 5; // let a few trades print before judging a coin
const MAX_AGE_SLOTS = 900; // ~6 minutes: momentum entries are early or never
const MIN_TRADES = 30;
const MIN_UNIQUE_BUYERS = 20;
const MIN_REAL_RESERVE_SOL = 6; // below this the 1%-of-reserve cap is dust
const MAX_REAL_RESERVE_SOL = 45; // late curves have most of the move behind them
const MIN_PRICE_RISE = 1.3; // price vs first trade: demand proven demand
const MAX_PRICE_RISE = 2.2; // ...but do not chase a coin that already ran far
const MAX_PEAK_DRAWDOWN = 0.06; // entry price within 6% of the coin's peak
const MIN_BUY_SELL_VOLUME_RATIO = 3.5;
const MAX_SELL_BUY_COUNT_RATIO = 0.25;
const MAX_SINGLE_BUYER_SHARE = 0.35; // one wallet dominating = dump risk
const FLOW_WINDOW_SLOTS = 100; // ~40 seconds of fresh flow
const MIN_RECENT_NET_FLOW_SOL = 0.9;
const MIN_RECENT_BUYS = 7;
// The guardrail needs round trips on at least 20 coins in a 6-hour window
// (~54,000 slots). If entry pace falls behind that, filters relax in steps
// so selectivity never trades away guardrail eligibility.
const WINDOW_SLOTS = 54_000;
const TARGET_ENTRIES = 26;

// ---- sizing --------------------------------------------------------------
const MIN_STAKE_LAMPORTS = 12_000_000n; // 0.012 SOL, above the 0.01 guardrail
const MAX_STAKE_LAMPORTS = 60_000_000n; // 0.06 SOL even on a strong curve
const BUY_SLIPPAGE_BPS = 150; // do not chase a price that ran during latency
const SELL_SLIPPAGE_BPS = 400; // a failed exit is retried next batch

// ---- exits ---------------------------------------------------------------
const HARD_STOP_RATIO = 0.92; // sell value / cost at or below this: out
const TRAILING_ARM_RATIO = 1.2; // trailing stop arms once this green
const TRAILING_GIVEBACK = 0.92; // sell if value falls to 92% of its peak
const TAKE_PROFIT_RATIO = 1.6;
const TIME_STOP_SLOTS = 450; // ~3 min without progress: out
const TIME_STOP_MAX_RATIO = 1.02;
const MAX_HOLD_SLOTS = 1500; // ~10 min hard cap unless strongly green
const STALE_SLOTS = 120; // no trades for this long and not green: out
const FLOW_REVERSAL_SOL = -0.15; // net selling in the flow window
const FLOW_REVERSAL_MAX_RATIO = 1.05;

interface CoinStats {
  createdSlot: number;
  creator: string;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  buys: number;
  sells: number;
  buyVolume: number; // lamports, as a float (volumes stay well below 2^53)
  sellVolume: number;
  buyers: Set<string>;
  buyerVolume: Map<string, number>;
  creatorSellVolume: number;
  flow: Array<[number, number, boolean]>; // [slot, signed lamports, isBuy]
  entered: boolean;
  entrySlot: number;
  peakValueRatio: number;
  exitSent: boolean;
}

const coins = new Map<string, CoinStats>();
const everEntered = new Set<string>();
const filledEntries = new Set<string>(); // buys that actually filled (pace)
let batchesSeen = 0;
let firstSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale before dividing so the float keeps precision at lamport scale.
  return Number((virtualQuote * 1_000_000_000n) / virtualToken) / 1_000_000_000;
}

function newStats(slot: number, creator: string): CoinStats {
  return {
    createdSlot: slot,
    creator,
    firstPrice: 0,
    peakPrice: 0,
    lastPrice: 0,
    lastTradeSlot: slot,
    trades: 0,
    buys: 0,
    sells: 0,
    buyVolume: 0,
    sellVolume: 0,
    buyers: new Set(),
    buyerVolume: new Map(),
    creatorSellVolume: 0,
    flow: [],
    entered: false,
    entrySlot: -1,
    peakValueRatio: 0,
    exitSent: false,
  };
}

function recentFlow(stats: CoinStats, nowSlot: number): { netSol: number; buys: number } {
  let net = 0;
  let buys = 0;
  for (const [slot, signed, isBuy] of stats.flow) {
    if (nowSlot - slot > FLOW_WINDOW_SLOTS) continue;
    net += signed;
    if (isBuy) buys += 1;
  }
  return { netSol: net / SOL, buys };
}

function pruneFlow(stats: CoinStats, nowSlot: number): void {
  // Flow entries are appended in slot order; drop the expired prefix.
  let cut = 0;
  while (cut < stats.flow.length && nowSlot - stats.flow[cut][0] > FLOW_WINDOW_SLOTS) cut += 1;
  if (cut > 0) stats.flow.splice(0, cut);
}

/** Estimated SOL received for selling `tokens` into the curve, fees included. */
function sellValueLamports(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): number {
  if (tokens === 0n || virtualToken === 0n) return 0;
  const gross = (virtualQuote * tokens) / (virtualToken + tokens);
  return Number(gross) * 0.9875; // ~1.25% protocol + creator fees
}

function entryScore(stats: CoinStats, realReserveSol: number, netFlowSol: number): number {
  const rise = stats.firstPrice > 0 ? stats.lastPrice / stats.firstPrice : 1;
  return (
    Math.log1p(stats.buyers.size) * 1.4 +
    Math.log(Math.max(rise, 1)) * 1.2 +
    Math.log1p(realReserveSol) * 0.7 +
    Math.min(netFlowSol, 3) * 0.5 +
    Math.log1p(stats.trades) * 0.3
  );
}

function passesEntryFilters(
  stats: CoinStats,
  nowSlot: number,
  realReserveSol: number,
  paceMode: number, // 0 selective, 1 behind pace, 2 guardrail at risk
): { ok: boolean; netFlowSol: number } {
  const age = nowSlot - stats.createdSlot;
  const flow = recentFlow(stats, nowSlot);
  const minTrades = paceMode === 2 ? 6 : paceMode === 1 ? 18 : MIN_TRADES;
  const minBuyers = paceMode === 2 ? 5 : paceMode === 1 ? 14 : MIN_UNIQUE_BUYERS;
  const minReserve = paceMode === 2 ? 1.2 : paceMode === 1 ? 4 : MIN_REAL_RESERVE_SOL;
  const minRise = paceMode === 2 ? 1.02 : paceMode === 1 ? 1.2 : MIN_PRICE_RISE;
  const minFlow = paceMode === 2 ? 0.15 : paceMode === 1 ? 0.5 : MIN_RECENT_NET_FLOW_SOL;
  const minFlowBuys = paceMode === 2 ? 3 : paceMode === 1 ? 5 : MIN_RECENT_BUYS;
  if (stats.entered) return { ok: false, netFlowSol: flow.netSol };
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return { ok: false, netFlowSol: flow.netSol };
  if (stats.trades < minTrades || stats.buyers.size < minBuyers) {
    return { ok: false, netFlowSol: flow.netSol };
  }
  if (realReserveSol < minReserve || realReserveSol > MAX_REAL_RESERVE_SOL) {
    return { ok: false, netFlowSol: flow.netSol };
  }
  if (stats.firstPrice <= 0 || stats.peakPrice <= 0) return { ok: false, netFlowSol: flow.netSol };
  const rise = stats.lastPrice / stats.firstPrice;
  if (rise < minRise || rise > MAX_PRICE_RISE) return { ok: false, netFlowSol: flow.netSol };
  if (stats.lastPrice < stats.peakPrice * (1 - MAX_PEAK_DRAWDOWN)) {
    return { ok: false, netFlowSol: flow.netSol };
  }
  if (stats.buyVolume < MIN_BUY_SELL_VOLUME_RATIO * Math.max(stats.sellVolume, 1)) {
    return { ok: false, netFlowSol: flow.netSol };
  }
  if (stats.sells > MAX_SELL_BUY_COUNT_RATIO * Math.max(stats.buys, 1)) {
    return { ok: false, netFlowSol: flow.netSol };
  }
  if (stats.creatorSellVolume > 0) return { ok: false, netFlowSol: flow.netSol };
  let largestBuyer = 0;
  for (const volume of stats.buyerVolume.values()) largestBuyer = Math.max(largestBuyer, volume);
  if (stats.buyVolume > 0 && largestBuyer / stats.buyVolume > MAX_SINGLE_BUYER_SHARE) {
    return { ok: false, netFlowSol: flow.netSol };
  }
  if (flow.netSol < minFlow || flow.buys < minFlowBuys) {
    return { ok: false, netFlowSol: flow.netSol };
  }
  return { ok: true, netFlowSol: flow.netSol };
}

await runBot({
  onBatch(state, batch) {
    batchesSeen += 1;
    const nowSlot = batch.slot;
    if (firstSlot < 0) firstSlot = nowSlot;
    const elapsedSlots = nowSlot - firstSlot;
    const expectedEntries = Math.min(
      TARGET_ENTRIES,
      (TARGET_ENTRIES * elapsedSlots) / WINDOW_SLOTS,
    );
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') filledEntries.add(fill.mint);
    }
    const paceMode =
      elapsedSlots > 42_000 && filledEntries.size < 22
        ? 2
        : elapsedSlots > 6_000 && filledEntries.size < expectedEntries - 2
          ? 1
          : 0;
    const dirty = new Set<string>();

    // Fold this batch's events into per-coin statistics.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) coins.set(e.mint, newStats(e.slot, e.creator));
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let stats = coins.get(e.mint);
      if (stats === undefined) {
        // First seen through a trade: age is unknown, treat creation as now so
        // the age filter keeps it out until it has a track record here.
        stats = newStats(e.slot, e.creator);
        coins.set(e.mint, stats);
      }
      const amount = Number(BigInt(e.quote_amount || e.sol_amount));
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      stats.trades += 1;
      stats.lastTradeSlot = e.slot;
      if (price > 0) {
        if (stats.firstPrice === 0) stats.firstPrice = price;
        stats.lastPrice = price;
        stats.peakPrice = Math.max(stats.peakPrice, price);
      }
      if (e.is_buy) {
        stats.buys += 1;
        stats.buyVolume += amount;
        stats.buyers.add(e.user);
        stats.buyerVolume.set(e.user, (stats.buyerVolume.get(e.user) ?? 0) + amount);
        stats.flow.push([e.slot, amount, true]);
      } else {
        stats.sells += 1;
        stats.sellVolume += amount;
        if (e.user === stats.creator) stats.creatorSellVolume += amount;
        stats.flow.push([e.slot, -amount, false]);
      }
      pruneFlow(stats, nowSlot);
      dirty.add(e.mint);
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const pendingSellMints = new Set<string>();
    const pendingBuyMints = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') pendingSellMints.add(pending.order.mint);
      else pendingBuyMints.add(pending.order.mint);
    }

    // ---- exits first: freeing a slot matters more than a new entry -------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const stats = coins.get(mint);
      if (curve === undefined || curve.complete || holding.token_amount === 0n) continue;
      const value = sellValueLamports(
        holding.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      const cost = Number(holding.cost_lamports);
      if (cost <= 0) continue;
      const ratio = value / cost;
      if (stats !== undefined) stats.peakValueRatio = Math.max(stats.peakValueRatio, ratio);
      const heldSlots = stats !== undefined && stats.entrySlot >= 0 ? nowSlot - stats.entrySlot : 0;
      const flow = stats !== undefined ? recentFlow(stats, nowSlot) : { netSol: 0, buys: 0 };

      let exit = false;
      if (ratio <= HARD_STOP_RATIO) exit = true;
      else if (ratio >= TAKE_PROFIT_RATIO) exit = true;
      else if (
        stats !== undefined &&
        stats.peakValueRatio >= TRAILING_ARM_RATIO &&
        ratio <= stats.peakValueRatio * TRAILING_GIVEBACK
      ) {
        exit = true;
      } else if (stats !== undefined && stats.creatorSellVolume > 0 && heldSlots > 0) exit = true;
      else if (flow.netSol <= FLOW_REVERSAL_SOL && ratio <= FLOW_REVERSAL_MAX_RATIO) exit = true;
      else if (heldSlots >= TIME_STOP_SLOTS && ratio <= TIME_STOP_MAX_RATIO) exit = true;
      else if (heldSlots >= MAX_HOLD_SLOTS && ratio < 1.5) exit = true;
      else if (
        stats !== undefined &&
        nowSlot - stats.lastTradeSlot >= STALE_SLOTS &&
        ratio <= 1.05
      ) {
        exit = true;
      }

      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        if (stats !== undefined) stats.exitSent = true;
      }
    }

    // ---- entries: rank this batch's qualifying coins, fill free slots ----
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // A sell sent this batch does not free its slot until it fills, so slots
    // above already reflect that; entries only use genuinely free slots.
    if (slots > 0 && orders.length < maxOrders) {
      const candidates: Array<{ mint: string; score: number; stake: bigint }> = [];
      for (const mint of dirty) {
        if (everEntered.has(mint) || pendingBuyMints.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const stats = coins.get(mint);
        const curve = state.curves.get(mint);
        if (stats === undefined || curve === undefined || curve.complete) continue;
        const realReserveSol = Number(curve.real_quote_reserves) / SOL;
        const check = passesEntryFilters(stats, nowSlot, realReserveSol, paceMode);
        if (!check.ok) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_STAKE_LAMPORTS) continue;
        const score = entryScore(stats, realReserveSol, check.netFlowSol);
        // Stronger scores stake more, but the curve cap is the binding limit
        // on young coins and the hard ceiling binds on mature ones.
        const target = BigInt(Math.round((0.02 + 0.008 * score) * SOL));
        const stake = cap < target ? cap : target > MAX_STAKE_LAMPORTS ? MAX_STAKE_LAMPORTS : target;
        if (stake < MIN_STAKE_LAMPORTS) continue;
        candidates.push({ mint, score, stake });
      }
      // Deterministic order: score descending, mint as the tiebreak.
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      for (const candidate of candidates) {
        if (slots <= 0 || orders.length >= maxOrders) break;
        if (freeCash < candidate.stake + txFee) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: candidate.stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= candidate.stake + txFee;
        slots -= 1;
        everEntered.add(candidate.mint);
        const stats = coins.get(candidate.mint);
        if (stats !== undefined) {
          stats.entered = true;
          stats.entrySlot = nowSlot;
          stats.peakValueRatio = 0;
          // Creator sells before entry already disqualify; reset so the
          // creator-sell exit only fires on selling after we are in.
          stats.creatorSellVolume = 0;
        }
      }
    }

    // Bound memory on long windows: forget old coins we never entered.
    if (batchesSeen % 1000 === 0) {
      for (const [mint, stats] of coins) {
        if (
          !stats.entered &&
          !state.positions.has(mint) &&
          nowSlot - stats.createdSlot > MAX_AGE_SLOTS + 2000
        ) {
          coins.delete(mint);
        }
      }
    }

    return orders;
  },
});
