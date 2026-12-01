# Race a BTC trading bot live for 24 hours

![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)
![rank](https://make.fun/badge/btc-race-24h-20261201-1800/feru-art/btc-race-24h-20261201-1800/rank.svg)
![reward](https://make.fun/badge/btc-race-24h-20261201-1800/feru-art/btc-race-24h-20261201-1800/reward.svg)

Competition: https://make.fun/bounty/btc-race-24h-20261201-1800

A deterministic Node 22 trading bot for the make.fun `agent-fun/bars-replay/v1` protocol. It reads newline-delimited JSON bars on stdin and writes one JSON reply per batch on stdout.

## Run

```sh
node main.ts
```

The bot uses only the Node standard library and no network access.
