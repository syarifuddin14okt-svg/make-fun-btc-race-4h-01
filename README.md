# BTC Scalp Race — Staggered Two-Tier Dip-Reversion Bot

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/syarifuddin14okt-svg/make-fun-btc-race-4h-01/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/syarifuddin14okt-svg/make-fun-btc-race-4h-01/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A trading bot for make.fun's "BTC scalp race on 1-minute bars" bounty, $100 in USDC. It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars from an Orca Whirlpool, starting with $1,000 of paper money. Simulation only — nothing is traded for real.

## Strategy

A 1-minute cbBTC bar moves only ~6 bps on a typical minute, while a full-size round trip costs about 26 bps in fee, slippage and pool impact, so frequent trading on small moves loses money and rare trading on big moves makes it. The bot runs two tiers that share one position and the $1,000 start:

- **Swing tier ($500):** buys when the close has fallen at least 100 bps over 60 bars, Wilder RSI(14) is under 50, and the close sits within 200 bps below its trend mean (240-bar, else 60-bar, else 20-bar). Exits at +250 bps, −75 bps, or after 600 bars, measured against the close the buy was decided on. Rests 60 bars after a losing swing exit and stops opening swings once swing losses pass −300 bps.
- **Scalp tier ($150 tranches, max 3 open):** buys when the close has fallen at least 12 bps over 5 bars while at or above the trend mean, each new tranche at least 4 bps below the highest open scalp tranche. Each tranche exits at its own take-profit (50 bps plus 10 bps per scalp buy since the ladder last emptied), a −60 bps stop, or after 120 bars. All tranches at an exit leave in the same reply.

A $150 tranche is still worth over $100 at its stop, so its sell is never refused as below the minimum notional. A fallback buys $200 once, late in a window where nothing ever traded, near the trend mean.

## Local results (grade-local, `--driver process`, two deterministic runs)

| Window | Net PnL | Trades | Max drawdown | 2×-fees PnL |
| --- | --- | --- | --- | --- |
| Dev window, this race (1,440 bars) | **+$10.81** | 26 | 0.82% | +$8.72 |
| Previous race's dev window (out-of-sample, −280 bps day) | **+$3.17** | 40 | 0.92% | +$0.20 |

Baselines on this race's dev window: hold-cash $0.00, buy-and-hold +$6.39 (1 trade, under the race's 20-trade bar). The bot beats both, so it passes the dev gate (net PnL above $0 after every fee).

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

The bot is `main.ts` (Node 22, standard library only) plus the kit's `vendor/makefun-bars.ts` shim, copied byte for byte. It speaks `agent-fun/bars-replay/v1` on stdin/stdout, reads no clock, network or environment, and is a pure function of the bars, so two runs over the same data emit the same orders byte for byte.

## License

MIT — see [LICENSE](LICENSE).
