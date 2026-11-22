# Project state

Last updated 2026-11-22 by small-window harness instrumentation.

## Purpose & shape

Passive Pi extension (`npm:agent-context-card`, v0.6.0) that projects provider-bound
context: keeps exact live evidence, retires replaceable tool output, and carries a
small derived card of execution facts. TypeScript, Bun, zero runtime deps. Core in
`src/core`, Pi adapter in `src/pi`, A/B harness in `scripts/evaluation/`. Validate with
`bun test`, `bun x tsc --noEmit`, `bun x eslint .`, `bun x prettier --check .`.
Full narrative: `AGENTS.md`, `docs/design-and-evaluation.md`.

## Done

- Deterministic projection: evidence leases, discovery/duplicate retirement, execution facts, recent-turn window.
- One session = one task anchor; `/card-new`, `/card-reset`.
- A/B harness with wire-verified provider settings, SWE-bench pilot tooling, evidence ledger.
- Harness small-window support: `contextWindow` + `agentFiles` (models.json/settings.json written into an isolated Pi agent dir), preflight that refuses mismatched window/reserve, optional llama.cpp `serverContextCheck` (`GET /props` n_ctx), compactions by reason, failed compactions, near-window requests.
- Measured: lower raw input, tool calls and errors across several models (see AGENTS.md).
- Measured: effective cost higher than baseline on caching providers when turns run back to back (`docs/notes/prompt-cache-effect-2026-10-05.md`).

## In progress

Head-to-head retention-policy comparison: lifecycle rules (card) vs age/size pruning
(OpenClaw-style) vs no pruning, on the ten-turn gate.

## Remaining

1. Head-to-head comparison (above).
2. Cold-turn re-pricing: re-price existing reports treating every turn-first request as a cache miss for both arms (idle gaps longer than the cache TTL).
3. Optional small-window gate on Kaggle (llama.cpp, not Ollama).
4. Short write-up of findings.

## Last session

Reopened the project after the 2026-10-13 wind-up (README still says concluded; revisit
after the comparison). Added small-window harness instrumentation with tests;
`bun test` 181/181 pass, tsc and eslint clean.

## Next task

Build the age/size pruning arm and a three-arm config; done when a unit test shows the
arm prunes as specified and the config passes the runner's preflight.

## Decisions & gotchas

- Raw-input savings become +45% to +63% effective cost on caching providers in back-to-back ten-turn gates (+530% on Haiku); cause is per-turn header churn and Pi's single Anthropic breakpoint on the volatile status block. Harness turns have no idle gap, which favors the baseline's warm cache.
- Break-even for a retirement of R tokens from P at cached ratio c: (1-c)(P-R)/(cR) later requests.
- Prior art: OpenClaw prunes old tool results by age/size (cache-ttl mode waits for a cold cache); Hermes prunes tool results then summarizes. What is distinct here: lifecycle-driven retention and a deterministic execution-fact card. Untested against those policies so far.
- Ollama can truncate an oversized prompt silently and Pi cannot detect it; use llama.cpp server for small-window runs. Pi's default compaction reserve (16,384) exceeds an 8K window.
- Model-facing memory tools caused attention loops (70 vs 8 tool calls); keep the adapter tool-free.
- Stubbed old turns (request + reply) made models skip tool calls; reverted (`docs/notes/stubbed-old-turns-2026-10-06.md`).
- Stale planning constraints ("do not modify files") dominated GPT-5 Nano implementation turns; scope-note did not fix it.
- `npm deprecate` was not run (vault `npmtoken` returned 403).
