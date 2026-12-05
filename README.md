[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/c/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Skyzo07/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/c/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Skyzo07/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/c/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

# Two Dollars, One Replay: Paper Bots, Thirty Minutes

A deterministic paper-trading bot for the [make.fun bounty](https://make.fun/c/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b). It trades 10 SOL of paper money on replayed pump.fun Solana bonding-curve data over the `agent-fun/replay/v2` protocol, speaking newline-delimited JSON on stdin/stdout.

## Strategy

A momentum bot with a short rolling tape per curve, small fixed stakes, and hard exits:

- **Entry:** a curve at least 500 slots old, with 2–60 SOL real reserves, at least 1 SOL net inflow over the last 30 slots, at least 3 buys from at least 5 distinct wallets, price up 5–150% over the window, near the window high, with accelerating inflow. At most 2 entries per curve, with a 150-slot cooldown after an exit.
- **Sizing:** 0.05 SOL per position, capped by the 1% of real reserves size cap and free cash; at most 5 open positions and 6 SOL total exposure.
- **Exits (checked before entries, whole position):** 20% stop loss, trailing stop armed at +5% and firing at 70% of the best value reached, and a 1500-slot time limit.
- **Guardrail pacer:** tracks filled orders and distinct coins against a 25-coin / 240-fill pace over the six-hour run; when the bar lags it opens one tiny 0.01 SOL probe round trip on a deep, liquid curve and sells it as soon as the buy lands.
- **Drawdown guard:** stops opening new positions while total value is below 75% of the run peak.

Fully deterministic: no clock, no environment reads, no randomness — two runs produce byte-identical replies.

## Layout

- `main.ts` — the entrypoint, run as `node /bot/main.ts` under Node 22.
- `vendor/makefun-bot.ts` — the kit's wire shim, copied byte for byte.

## License

MIT
