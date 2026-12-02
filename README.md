# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/thuannamcan/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/thuannamcan/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A long-only trading bot for the [make.fun 24-hour tokenized-stocks race](https://make.fun/bounty/stocks-race-24h-20261202-0400)
(NVDAX, QQQX, SPYX, TSLAX, 1-minute bars, $1,000 paper USDC).

## Strategy

Regime-filtered Donchian breakout with staged exits:

- **Regime filter** — trade a symbol only while its close is above its
  240-bar SMA and its 240-bar return is at least +0.5%.
- **Entry** — a close above the 120-bar high, confirmed by two consecutive
  closes above the 60-bar EMA (the second not lower than the first).
  Scale in with up to three tranches of 15% of equity each (second on
  continuation, third only once up 0.8% and making fresh 60-bar highs).
- **Exits** — sell 40% at +1%, 40% of the rest at +2%, 50% of the rest at
  +3%, then trail the remainder 1% below its peak (1.5% before any
  take-profit). Hard stop at −1.2%. A position held 480 bars banks half;
  the rest goes 120 bars later.
- **No chasing tops** — after a full exit the symbol must first close back
  below its 60-bar EMA before a new breakout can re-enter it.
- **Caps** — at most 50% of equity per symbol, at most 100% invested,
  orders capped at 200 bps slippage from the latest close.

## Local dev-window result

Grade with the kit CLI:

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev window (2026-12-01 04:00 UTC → 2026-12-02 04:00 UTC): net PnL
**+$10.75**, 24 trades, max drawdown 0.66% — positive in both halves of
the window (+$9.82 first half, +$0.93 second half). Beats hold-cash ($0)
and buy-and-hold (+$1.96, 4 trades).

## Run

`node main.ts` — speaks agent-fun/bars-replay/v1 on stdin/stdout.
Deterministic: no clock, no randomness, no environment reads, no files.
