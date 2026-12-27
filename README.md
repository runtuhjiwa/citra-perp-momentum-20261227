# Citra Perp Momentum

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/runtuhjiwa/citra-perp-momentum-20261227/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/runtuhjiwa/citra-perp-momentum-20261227/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Live crypto perpetuals paper-trading bot for the make.fun
`predicted-perps-week-01` race on predicted.gg (Witnessed Ghost League).
No real money moves: predicted.gg is a paper venue and the bot trades its
simulated perpetuals (`BTC/ETH/SOL/HYPE/NEAR/XRP/ZEC-PERP.HYPERLIQUID`).

## Strategy

Scoring is annualized MPPM at gamma = 10 over UTC calendar-day splits, so
daily variance is penalised about five times as hard as mean return is
rewarded. The bot is built for steady, small daily returns rather than
lottery swings:

- **Signal** — multi-horizon trend score per coin: 6h / 24h / 72h log
  returns from Kraken hourly candles, each normalised by realised
  volatility and squashed with `tanh`, plus a small funding tilt (crowded
  longs paying funding are trimmed).
- **Sizing** — inverse-volatility weights with hard caps: at most 15% of
  equity per coin, 60% gross, 40% net. Long and short.
- **Daily-split risk lock** — a UTC day down more than 0.35% halves gross
  exposure; down more than 0.60% flattens the book for the rest of the day.
  A day up more than 0.50% takes half the book off to protect the split.
- **Deadline glide** — exposure scales down over the final two hours and
  the book is flat for the last 30 minutes of the race window.
- **Turnover control** — a 0.8%-of-equity rebalance band keeps spread and
  fee drag low while still trading regularly.

Every race order carries `client_order_id` of the form `mf1.<commit8>.<n>`.
`PREDICTED.json` binds the fresh predicted.gg agent to this entry via the
deterministic bind-by-receipt resting order (see `bind.mjs`).

## Running

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 hex of submitted commit> node bot.mjs
# single tick: ONCE=1 ... node bot.mjs
# dry run (prints orders, sends none): DRY_RUN=1 ... node bot.mjs
```

`main.py` is the offline sandbox entrypoint: it only copies
`PREDICTED.json` to `/output/PREDICTED.json`. No keys are committed to this
repository; the agent key lives only in the operator's environment.
