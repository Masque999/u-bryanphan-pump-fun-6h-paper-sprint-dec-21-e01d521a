[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Masque999/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Masque999/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

# Pump.fun 6H Paper Sprint bot


Paper-money trading bot for the make.fun pump.fun replay competition. No
network, no real orders: it only answers the harness's replay batches.

## Strategy

Most fresh pump.fun curves die, so the bot only buys early momentum that
many distinct wallets are already paying for, and it leaves quickly:

- **Entry**: a young curve (under ~6 minutes) with at least 30 trades from
  20+ unique buyers, real reserves of 6–45 SOL, price up 1.3–2.2x from its
  first trade and within 6% of its peak, buy volume at least 3.5x sell
  volume, no single buyer above 35% of buy volume, the creator not selling,
  and at least 0.9 SOL of net buying in the last ~100 slots. Buy slippage is
  capped tight (150 bps) so a price that ran during the 2-slot latency is
  rejected instead of chased. If entry pace falls behind the 20-coin
  guardrail for a 6-hour window, the filters relax in two steps.
- **Sizing**: small stakes (0.012–0.06 SOL) scaled by a signal score and
  capped by the curve's own order-size cap.
- **Exit**: hard stop at -8% of cost, trailing stop once +20% green
  (sell on an 8% giveback from peak value), take-profit at +60%,
  creator-sell and flow-reversal exits, and time/staleness stops so the
  five position slots keep turning over.

## Layout

- `main.ts` — the bot (entrypoint, run by the grader with Node 22+).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored as-is.
