# ARUNIKA STOCKS RIDER

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/dikatajugaapah-crypto/arunika-stocks-rider/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/dikatajugaapah-crypto/arunika-stocks-rider/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Entry for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400) on make.fun — a bot that trades NVDAX, QQQX, SPYX and TSLAX on 1-minute on-chain prices with $1,000 of paper money.

## Strategy

4-asset mean-reversion ladder, long only, no leverage:

- **Scalp the volatile two.** NVDAX and TSLAX are bought in two tranches each (15% of equity) on dips against a slow anchor: NVDAX at 45/80 bps below EMA-120, TSLAX at 25/45 bps.
- **Each tranche exits on its own:** +140 bps target, −150 bps stop, 480-bar max hold, or a trailing stop once +80 bps up (out on a 50 bps pullback from its peak).
- **Only buy a dip when the trend behind it is alive:** EMA-120 rising over the last 60 bars, or the last 60 bars fell at least 40 bps (a fresh capitulation). Buying dips into a grinding fade loses; this gate cuts it.
- **No new entries in the final 120 bars** — a late position has no time to recover and is flattened at the last close.
- **QQQX/SPYX are not scalped** (they move only 86–184 bps a day): one 25% drift buy each on a 20 bps dip vs EMA-120, held to the flatten.

## Why this shape

1-minute moves on these pools are 1–9 bps while a round trip costs ~42 bps (10 fee + 5 slippage + impact, each way), so scalping the noise loses. The money is in slow intraday swings: the dev window's real moves are dips of 45–100 bps against EMA-120 that recover 50–200 bps. All six kit baselines lose on the dev window (momentum −$36.40, ema-cross −$64.77, adx-momentum −$54.51, rsi-bollinger −$31.87); buy-and-hold makes +$1.96 on 4 trades.

## Dev-window result (grade-local, exact fill model)

| Metric | Value |
|---|---|
| Net PnL | **+$14.77** |
| Trades | **33** (guardrail: ≥ 20) |
| Max drawdown | **0.92%** (guardrail: ≤ 25%) |
| Fees | $5.81 |

Deterministic: every decision is a pure function of the bars seen. No network, no wall clock, no randomness, no files outside the repo. Runs as `node main.ts` (Node 22, TypeScript type-stripping, standard library only).
