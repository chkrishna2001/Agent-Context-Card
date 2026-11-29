# Project state

Last updated 2026-11-29 by SWE-bench retention comparison launch.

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

SWE-bench retention-policy comparison, n=1, running: 5 instances
(`evaluation/benchmarks/retention/manifest.json`) x 4 arms (baseline, openclaw, age-only,
card) on `air/router-glm-4-7` (router at air.chirravuris.com, key from vault `kaggle-air`
via `AIR_API_KEY`) reached over the LAN through `scripts/evaluation/host-proxy.mjs`
(must be running on 127.0.0.1:8787), one campaign per arm in parallel, output
`.agent-context-card/e/retention-swe-n1/<instance>/<model>/<arm>/`.

## Remaining

1. Finish the SWE-bench comparison, grade patches (`grade-swebench.mjs --wsl`), compare arms on resolution, provider input, cache-effective cost, compactions.
2. The ten-turn 16K config is not informative: its largest request is ~4-4.6K tokens, so no arm is stressed. Kept for reference only.
3. Cold-turn re-pricing: re-price existing reports treating every turn-first request as a cache miss for both arms (idle gaps longer than the cache TTL).
4. Optional small-window gate on Kaggle (llama.cpp, not Ollama).
5. Short write-up of findings.

## Last session

Added `derive-retention-configs.mjs` (four-arm configs from generated SWE-bench configs),
per-config variant counts and `--variant` in `run-campaign.mjs`, and redacted a router
API key that had been committed in `docs/plans/swebench-pilot-campaign.md` (still in git
history; needs rotation). `bun test` 189/189, tsc and eslint clean. Launched the n=1
comparison.

## Next task

When all four arm campaigns finish: grade each patch, then tabulate per instance and arm.
Done when a results table (resolution, input, requests, compactions, duration) exists for
all 20 runs.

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
- Instances were chosen as the five with the largest gemma4 baseline input in the 2026-09 pilot-25 campaign (selection on baseline load, not on card outcome). gemma4 and nemotron router aliases currently fail (provider 402); every GLM run in pilot-25 died at ~2K tokens, so check the first GLM runs before trusting the campaign.
- The public router URL goes through a Cloudflare Tunnel: requests whose origin takes >100 s to answer get 524, and the runner stops a run at the first provider error. The first launch lost 3 of 4 arms this way (`.agent-context-card/e/retention-swe-n1-invalid-524`, excluded). Node fetch cannot override Host, hence the localhost proxy to Traefik at 192.168.29.96. The alias serves `@cf/zai-org/glm-4.7-flash` (Workers AI); a 32K-token prompt took ~24 s to first byte.
- The router caches whole responses for requests without temperature > 0; the user reports it is not enabled for this alias. Audit router logs for `PromptCache` hits if repeats look identical.
- `npm deprecate` was not run (vault `npmtoken` returned 403).
