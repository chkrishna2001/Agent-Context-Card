# Project state

Last updated 2026-12-04 by passive card SWE-bench n=3 rerun.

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
- `--context-card-steering off`: passive, projection-only card (no tool, nudges, forced tool_choice or blocks); default `on` keeps the steering. Variants select it with `extensionFlags`.
- Eval runs work in a fresh temp workspace outside the repo (`scripts/evaluation/workspace.mjs`); each run is audited for tool calls touching paths outside it and marked `valid: false` if so (`metrics.mjs`), counted in campaign summaries.
- Eval runs get a private Git Bash (own `/tmp`); an integrity gate (`scripts/evaluation/integrity.mjs`) checks global site-packages against pip RECORD hashes and the shared Git base before/after every run, refuses to start or halts on mismatch; a live escape check kills a run on its first write outside its root.
- Measured: lower raw input, tool calls and errors across several models (see AGENTS.md).
- Measured (2026-12-04, `docs/notes/passive-card-rerun-results-2026-12-04.md`): passive card vs baseline on GLM-4.7, 10 SWE-bench Verified instances x n=3. Resolved card 7/30, baseline 9/30: preregistered non-inferiority (card >= baseline - 2) passes exactly at the margin; provider input -27.3% total (paired median -39.2%, but +8.9% on the 10 both-valid pairs); router reported no caching.
- Measured: effective cost higher than baseline on caching providers when turns run back to back (`docs/notes/prompt-cache-effect-2026-10-05.md`).

## In progress

Nothing. The earlier retention-policy n=1 (`e/retention-swe-n1/`) is contaminated by workspace
escapes and not claimable; raw figures only (resolved baseline 3/5, card 1/5, age-only 1/5,
openclaw 1/5).

## Remaining

1. Tighten the quality claim: larger n or a second model family, since 7 vs 9 passes the margin with no slack.
2. Isolate Python per run (venv or `PYTHONPATH` at the checkout): agents test against global site-packages instead of the checked-out code.
3. Escape audit gaps: heredoc writes are unseen; `dir /b` misread as drive `B:`; post-run audit still maps `/tmp` to `%TEMP%`. Raise the stdout cap (52 MB thinking traces killed turns).
4. The ten-turn 16K config is not informative: its largest request is ~4-4.6K tokens, so no arm is stressed. Kept for reference only.
5. Cold-turn re-pricing: re-price existing reports treating every turn-first request as a cache miss for both arms (idle gaps longer than the cache TTL).
6. Optional small-window gate on Kaggle (llama.cpp, not Ollama).
7. Paper / write-up of findings (token savings solid; quality non-inferior at the margin on one model; cache cost a limitation).

## Last session

Passive card SWE-bench rerun (merged from `claude/passive-card-rerun-b2b5bc`): preregistration,
private per-run Git Bash, integrity gate and live escape kill, and results note. Two runs had
written into global site-packages (matplotlib `offsetbox.py`, sympy `core/power.py`); both
packages were reinstalled from PyPI on 2026-12-04 and 13 exposed runs redone. 222 tests pass,
tsc and eslint clean.

## Next task

Decide the paper's evidence plan: either a second model family on the same 10 instances x n=3
(done when both arms are graded and the non-inferiority table exists), or start the write-up.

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
- Workspace escapes (2026-11-29): run workspaces live under `.agent-context-card/e/` inside the repo, so agents `cd` upward and find siblings. Seen: baseline sphinx-8593 ran all its bash in age-only's concurrent workspace; openclaw sympy-15976 worked and edited in an old pilot-25 workspace (`git checkout` there), hence its empty patch; age-only xarray-4094 `git clone`d xarray into the repo root (`xarray/`, untracked). Audit every campaign for foreign paths before grading counts.
- Disk: `run.mjs` clones each run's workspace with `git clone --no-hardlinks` from `git-cache/`, so every run holds a full `.git` (~300 MB for astropy/django/sympy), and workspaces are kept unless `--remove-workspace`. Pre-2026-11-29 campaigns grew `.agent-context-card/` to ~230 GB (pilot-25 alone 163 GB); their `w/` dirs were deleted 2026-12-01, so those runs can no longer be re-graded from files (reports, traces, predictions and grades remain). New runs keep workspaces in `%TEMP%\acc-w-*`; pass `--remove-workspace` on large campaigns.
- `npm deprecate` was not run (vault `npmtoken` returned 403).
- Agents in both arms mostly import global site-packages (e.g. matplotlib 3.11.1) rather than the 2022 checkout, and have overwritten files there; the integrity gate now catches this. Card django-13925 r2 resolved but hit a provider error, so its unresolved recovery run counts; with it the card would be 8/30.
