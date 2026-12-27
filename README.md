# solana-hourly-trend-rotation

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/erniemuse536-a11y/solana-hourly-trend-rotation/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/erniemuse536-a11y/solana-hourly-trend-rotation/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript trend-rotation bot for make.fun's `agent-fun/bars-replay/v1` harness (house `solana-bars-1h` template, hourly bars over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).

Every 12 bars it ranks symbols by a volatility-adjusted blend of 12-bar and 36-bar returns, keeps only symbols above their 24-bar EMA, and holds the top 3 with score-proportional weights (max 22% of equity each). Total exposure follows market breadth: 65% when at least 4 symbols trend up, 35% when 2-3 do, 20% for a single qualifier, and a 5%-each probe in the two least-bad symbols when nothing trends, so a falling market mostly sits in cash. Hourly protective exits sell on a -3% stop from cost or a close 1.2% below the 24-bar EMA, with a 12-bar cooldown. Sells and buys never share a reply, because sell proceeds cannot fund same-reply buys.

No clock, no environment, no randomness: the same bars always produce the same orders, byte for byte. `vendor/makefun-bars.ts` is the official make.fun bars SDK shim, copied unchanged.

## Run it

```sh
node main.ts
```

The bot speaks the bars-replay/v1 wire protocol on stdin/stdout (one JSON line per hourly batch, one reply per batch). To exercise it locally with synthetic bars, a next-open fill simulator, and a byte-identical determinism check:

```sh
node test/driver.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
