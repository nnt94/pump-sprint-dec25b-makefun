# pump-sprint-dec25b-makefun

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/nnt94/pump-sprint-dec25b-makefun/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/nnt94/pump-sprint-dec25b-makefun/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry **"Breadth With a Tripwire"** for the make.fun bounty **Pump.fun 6H Paper Sprint (Dec 25): Free Entry, Top 10 Paid** — a deterministic paper-trading bot for the `pumpfun-replay/v2` harness, ranked by net PnL. Paper money only; no real funds are traded.

## Idea

Most fresh pump.fun curves die, curve fees are about 1.25% a side, and the per-order cap is 1% of a coin's real SOL reserve — so this bot only pays full size when **breadth** is real: at least 18 distinct buyers still net-buying (exponentially decayed flow, half-life 300 slots, at least 1.0 SOL with the 80-slot flow still positive), sell pressure under 28% of buy SOL, a 2.5–45 SOL real reserve, and a moderate 1.25–3.2x lift from first sight. Two tripwires guard the entry: no single wallet may be over half the buy SOL (one whale is not breadth), and the creator must not already have sold over 15% of buy SOL. Stake is 0.30–0.40 SOL by flow strength, always under the reserve cap. Because that signal is rare, a pace tracker adds 0.021 SOL probes through a wider net only when decided entries lag the pace the 20-coin round-trip guardrail needs — probes are insurance, not conviction. One attempt per mint ever, at most five open positions, at most two buys per batch, best score first with a mint tie-break.

Exits are mechanical: bank at 1.50x, sell half once at 2.20x and trail the rest, cut at 0.82x, trail armed at a 1.25x peak with 0.86 give-back, leave on distribution (short flow ≤ −0.30 SOL near entry), leave if the creator dumps ≥0.20 SOL after entry while the position is under 1.30x, and recycle slots with a 1200-slot max hold (800 for probes), a reserve floor, and a stale-coin exit. Orders are reconciled from the fill stream: a rejected or failed sell is retried under the same exit rules instead of stranding the position in one of five slots, and a rejected or failed buy hands its pace count back so probes can compensate on other mints. Free cash reserves same-batch sell transaction fees. Parameters were tuned by grading variants on the kit's dev window; the final window is unseen future data, so no dev score is a promise.

## Run

Requires Node 22.18 or later (runs TypeScript directly). The grader runs it as `node main.ts` and speaks the `agent-fun/replay/v2` protocol over stdin/stdout; `vendor/makefun-bot.ts` is the kit SDK shim, copied unchanged.

```sh
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
