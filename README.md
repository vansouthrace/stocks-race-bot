# stocks-race-bot

A trend-following trading bot that races four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute on-chain prices with $1,000 of paper money.

[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/vansouthrace/stocks-race-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/vansouthrace/stocks-race-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Bounty: [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400)

## How the bot works

The four xStocks drift slowly while one-minute closes are mostly noise, and a
full round trip costs about 30 bps in fees and slippage — so fast scalping
bleeds out. This bot instead scales into an uptrend in small slices and then
mostly holds:

- **Entries:** one slice of 4% of equity per asset (at most six slices, about
  24% of equity per asset), at least 20 bars apart, only while EMA-12 sits
  above EMA-34 and the trailing 30-bar return is positive.
- **Exits:** the whole position is sold on a stop-loss (0.80% under average
  cost), a trailing stop (1.20% under the peak since entry), or a confirmed
  downtrend (EMA-12 under EMA-34 with the 60-bar return under -0.60%).
- **Discipline:** no new buys in the last 60 bars of the window, no buys
  during warm-up, at most 16 orders per reply, buys capped at 50% of equity
  per position, long only, cash never below zero.

`main.ts` speaks `agent-fun/bars-replay/v1` over stdin/stdout (NDJSON): one
`hello`, one reply per minute bar batch echoing its `seq`, carrying buy
(notional) and sell (quantity) orders. It is deterministic — no randomness, no
wall clock, no network, no files — so two runs on the same bars send the same
orders. Node 22, erasable TypeScript, standard library only.

## Local grade

From the kit directory, with the dev window shipped in the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

The bot is tuned on that dev window: it scales in only when the trend is
with it and cuts losers quickly, so it stays invested through the drift
without riding a falling window to the end.
