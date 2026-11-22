# Project state

Last updated 2026-11-22 by retention-policy comparison setup.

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
- Comparison arms: `scripts/evaluation/arms/openclaw-pruning.ts` reimplements OpenClaw's documented client-side tool-result pruning (`openclaw` mode) plus a pure keep-last-3-assistant-turns rule (`age-only`); variants select it with `extensionPath`. Config `evaluation/configs/pi-ten-turn-retention-policies.json`: baseline / openclaw / age-only / card on kimi at a declared 16K window.
- Measured: lower raw input, tool calls and errors across several models (see AGENTS.md).
- Measured: effective cost higher than baseline on caching providers when turns run back to back (`docs/notes/prompt-cache-effect-2026-10-05.md`).

## In progress

Head-to-head retention-policy comparison: set up and unit-tested, not yet run.

## Remaining

1. Run the head-to-head comparison (n=3) and analyze correctness, cost, compactions per arm.
2. Cold-turn re-pricing: re-price existing reports treating every turn-first request as a cache miss for both arms (idle gaps longer than the cache TTL).
3. Optional small-window gate on Kaggle (llama.cpp, not Ollama).
4. Short write-up of findings.

## Last session

Committed small-window instrumentation (`ba82908`), then built the OpenClaw-style
comparison arm, per-variant `extensionPath` in the runner, and the four-arm config.
`bun test` 188/188, tsc and eslint clean; Pi loads the arm (`--help` lists its flag).
No live run yet.

## Next task

Smoke-run one turn per arm, then the full n=3 comparison:
`OLLAMA_CLOUD_API_KEY=... node scripts/evaluation/run.mjs --config evaluation/configs/pi-ten-turn-retention-policies.json --repeats 3`.
Done when the report has all four arms graded and the context-window table filled.

## Decisions & gotchas

- Raw-input savings become +45% to +63% effective cost on caching providers in back-to-back ten-turn gates (+530% on Haiku); cause is per-turn header churn and Pi's single Anthropic breakpoint on the volatile status block. Harness turns have no idle gap, which favors the baseline's warm cache.
- Break-even for a retirement of R tokens from P at cached ratio c: (1-c)(P-R)/(cR) later requests.
- Prior art: OpenClaw prunes old tool results by age/size (cache-ttl mode waits for a cold cache); Hermes prunes tool results then summarizes. What is distinct here: lifecycle-driven retention and a deterministic execution-fact card. Untested against those policies so far.
- OpenClaw's real thresholds (skip below ~30% usage; hard-clear only at >=50% with >=50,000 prunable chars) mean faithful OpenClaw barely prunes on small fixtures or small windows; `age-only` isolates the rule itself. The arm omits OpenClaw's cache-TTL gate (back-to-back harness turns would never open it) and estimates tokens at 4 chars each.
- The 16K window is declared to Pi (drives compaction); kimi's server window stays 262K, so this is a budgeted window, not a hard one. The isolated agent dir has no global SYSTEM.md, unlike earlier kimi gates. Report repeat summaries compare one pair (default baseline vs card); rerun aggregation per pair for the other arms.
- Ollama can truncate an oversized prompt silently and Pi cannot detect it; use llama.cpp server for small-window runs. Pi's default compaction reserve (16,384) exceeds an 8K window.
- Model-facing memory tools caused attention loops (70 vs 8 tool calls); keep the adapter tool-free.
- Stubbed old turns (request + reply) made models skip tool calls; reverted (`docs/notes/stubbed-old-turns-2026-10-06.md`).
- Stale planning constraints ("do not modify files") dominated GPT-5 Nano implementation turns; scope-note did not fix it.
- `npm deprecate` was not run (vault `npmtoken` returned 403).
