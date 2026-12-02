# Donchian Channel Breakout

[![make.fun bounty](https://img.shields.io/badge/make.fun-stocks--race--24h--20261202--0400-blue)](https://make.fun/c/stocks-race-24h-20261202-0400)

A tokenized-stocks trading bot for the [make.fun bounty "Race a tokenized stock trading bot live for 24 hours"](https://make.fun/c/stocks-race-24h-20261202-0400). It trades NVDAX and TSLAX minute by minute on 1-minute on-chain prices (protocol `agent-fun/bars-replay/v1`, Node 22, `main.ts`), starting with 1,000 USDC of paper money.

## Strategy — Donchian Channel Breakout

Long only, NVDAX + TSLAX (QQQX/SPYX sit out — their 60-bar moves barely exceed the ~42 bps round-trip cost).

- **Core leg.** Enter when the close breaks above the trailing 30-bar high by ≥ 20 bps **and** the trailing 60-bar return is ≥ +105 bps (a real hourly trend, not a dead-cat bounce): buy 30% of equity. While the leg runs, pyramid Turtle-style — every fresh 30-bar high ≥ 40 bps above the last add buys another 15% of equity, up to the 50% position cap. Exit whole on a break below the trailing 10-bar low or a 120 bps trailing stop off the peak close.
- **Midline probe.** While flat, if the 30-bar channel is wide (high−low ≥ 80 bps) and the 60-bar return is non-negative, a close pulled back to within 40 bps above the channel midline buys a small 3%-of-equity probe. It exits at +40 bps or −50 bps — and if the close breaks out of the channel while a probe is held, the probe converts into a core leg.

All arithmetic is integer (`bigint`, basis points). No floats, no wall clock, no environment reads, no randomness. Fills are reconciled from each batch's fills via client_id prefixes (`c` core entry, `a` pyramid add, `p` probe).

## Local dev grade

Grade with the kit (process driver):

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --json
```

Dev-window result (local, process driver): **net PnL +$10.94, 32 trades, max drawdown 0.47%** (see `boskong-notes.md` in the bounty folder for the full tuning log).

## Layout

- `main.ts` — the bot (entrypoint, run with `node main.ts`)
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim
- `.makefun/owner.json` — claim file naming the @boskong wallet
- `LICENSE` — MIT

## License

MIT — see `LICENSE`.
