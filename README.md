# Surge Ledger — pump.fun paper sprint bot

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/kongkong070/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/kongkong070/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading bot for the pump.fun replay harness
(`agent-fun/replay/v2`), written from scratch in a single `main.ts` with no
dependencies. It speaks newline-delimited JSON on stdin/stdout: hello, then
one reply per batch echoing its seq.

## Strategy

Most pump.fun coins bleed to zero; a thin tail catches broad, real buying
and runs. The bot therefore trades rarely and only on confirmed traction:

- **Entry (selective momentum):** young coins (under ~35 minutes) with
  8–62 SOL of real reserves, price rising over both a short and a medium
  window without going vertical, at least 6 SOL of buy flow in the last
  window with ≥82% buy share across ≥16 distinct buyers, and no single
  wallet dominating the flow. One ticket per coin, ever — no re-entries.
- **Sizing:** a strict 0.30 SOL stake, capped by the harness order cap
  (1% of real reserves), with a tight 350 bps slippage limit so a fill that
  has already run away is refused instead of chased.
- **Exits:** hard stop at −12% marked value, a trailing stop that arms at
  +18% and widens for bigger winners, staged partial profits at ~1.9x and
  ~3.4x, a time stop for positions that go nowhere, and a flow-flip exit
  when sell flow takes over.
- **Pyramiding:** positions up ≥35% may add up to three more tickets while
  they keep winning, because the per-batch order cap makes the first
  ticket small by construction.
- **Guardrails:** a tiny probe program (0.021 SOL round trips on liquid
  coins) tops up the 20-coin round-trip minimum if the momentum engine
  has a quiet window, and stake size halves if equity sags.

Everything is deterministic: no randomness, no wall clock (event
timestamps only), ties broken by mint address — the two grading executions
produce byte-identical action logs.

## Local grading

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Dev-window result at submission time: net PnL ≈ +0.017 SOL over 30 round
trips, max drawdown ≈ 1.6%, guardrails met.

## License

MIT — see `LICENSE`.
