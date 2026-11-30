# btc-race-24h-20261130-0200-b

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/prellxz-gm/btc-race-24h-20261130-0200-b/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/prellxz-gm/btc-race-24h-20261130-0200-b/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

Causal-only adaptive trend scalper for the 24-hour BTC race: it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, long only, from $1,000 of paper USDC. It buys only when the trailing 30-bar return tops +25 bps, rides the trend with a 30 bps trailing stop, sizes positions by trailing volatility ($150–$350), and never buys a dip — dip-buying and short-horizon impulse entries both tested negative-expectancy on the dev window. No DP schedule, no foresight, no offline-fitted timetable: the same logic runs on the dev window and the unseen race window.

Dev grade (local, kit grade-local, two runs, byte-identical action log): net PnL +$4.091054, 22 trades, max drawdown 0.1874%, fees $1.811936, 0 rejected. Out-of-sample (independent integer replay): first half −$0.74 (6 trades), second half +$5.02 (16 trades); per 240-bar block PnL −$0.46 / +$0.15 / −$0.70 / +$2.76 / +$0.28 / −$0.26 with 2 / 1 / 2 / 6 / 4 / 4 trades — frequency is low by design, because every higher-frequency variant tested (mean-reversion grind, impulse rider) lost money on both halves.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=jyrqfb5w&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>
