# Harbor Forex Trend — tiny EMA majors, gamma-10 sized

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/ferdizi/harbor-forex-trend/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/ferdizi/harbor-forex-trend/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

A deliberately small live forex bot for predicted.gg across five trading
days. Scoring is annualized MPPM at gamma = 10, which punishes variance far
more than it rewards a lucky swing, so the whole design is about staying
steady: tiny positions, slow entries, hard brakes.

## Strategy

- Pairs: EUR-USD, GBP-USD, AUD-USD and USD-CAD (Kraken listings on
  predicted.gg, `asset_class: "fx"`). Prices come from Kraken's public
  ticker and hourly candles, because predicted.gg serves no quotes.
- Direction: hourly EMA(12) vs EMA(48) spread, long or short per pair,
  with a deadband plus hysteresis so a flat spread does not whipsaw the
  book. A flat book inside the deadband still takes the sign of the spread
  at half size.
- Sizing: target 1.2-3.0% of equity per pair, scaled down when hourly
  volatility rises, reached in tranches of at most about 1.1% of equity
  per order and per cycle. Gross exposure stays near or under 12%.
- Guards: wide spreads block adding risk, a -0.5% day flattens the book
  and halts entries for that New York day, the 16:55-17:15 New York
  rollover pause and market closures are skipped, and the book is
  flattened ahead of the New Year weekend close and the final cut.
- Every race order carries `client_order_id` `mf1.<commit8>.<n>` with the
  counter persisted in a state file, so restarts never reuse an id.

## Files

- `main.ts` — sandbox entrypoint, copies `PREDICTED.json` to `/output`.
- `bot.mjs` — the live bot (Node 22+, standard library only).
- `bind.mjs` — bind-by-receipt helper that writes `PREDICTED.json`.
- `PREDICTED.json` — handle, resting bind order and signed receipt.

## Run it

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<commit8> STATE_FILE=./bot-state.json node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=qgr0hfw9&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
