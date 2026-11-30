# Passive card rerun: preregistration (2026-11-29)

Written and committed before any provider call of this campaign.

## Question

Does the card with model-facing steering off (`--context-card-steering off`,
projection only) keep SWE-bench quality while lowering provider input, against
no extension, on `air/router-glm-4-7`?

## Instances (10)

Rule: the instances with the largest total gemma4 baseline `providerInput`
(sum over the three baseline repeats) in the 2026-09 pilot-25 campaign
(`.agent-context-card/e/pilot-25/*/ai-inference-router-gemma4-31b/report.json`).
Only baseline runs are read; card outcomes are not looked at. The top five
reproduce the earlier retention manifest exactly; this rerun adds ranks 6-10.

| Rank | Instance                       | Baseline providerInput (3 runs) |
| ---: | ------------------------------ | ------------------------------: |
|    1 | sympy\_\_sympy-15976           |                      21,518,092 |
|    2 | pydata\_\_xarray-4094          |                      21,012,072 |
|    3 | sphinx-doc\_\_sphinx-8593      |                      14,653,963 |
|    4 | sympy\_\_sympy-15875           |                      10,251,180 |
|    5 | django\_\_django-13925         |                       7,498,609 |
|    6 | sphinx-doc\_\_sphinx-8551      |                       5,834,459 |
|    7 | django\_\_django-12708         |                       3,448,819 |
|    8 | matplotlib\_\_matplotlib-24570 |                       3,322,513 |
|    9 | matplotlib\_\_matplotlib-24627 |                       3,297,414 |
|   10 | matplotlib\_\_matplotlib-20859 |                       3,019,624 |

Configs: `evaluation/benchmarks/passive/` (derived with
`derive-retention-configs.mjs --arms passive`). Turns (plan / implement /
review), workspace commit, benchmark metadata and the 1,200 s per-turn timeout
are copied unchanged from `evaluation/benchmarks/generated/`.

## Arms

- `baseline`: no extension.
- `card-passive`: the card extension with `context-card-steering: off`.

Both: model `air/router-glm-4-7` (Workers AI `@cf/zai-org/glm-4.7-flash`),
declared window 131,072, base URL `http://127.0.0.1:8787/v1` (LAN proxy),
thinking off, continuing session across the three turns. Each run gets a fresh
temp workspace outside the repo and an automatic escape audit.

## Design

n = 3 repeats per instance per arm: 60 runs. One campaign process per arm,
run in parallel. Grading: official SWE-bench harness
(`grade-swebench.mjs --wsl`), one evaluator at a time.

## Metrics

- Primary quality: official SWE-bench resolution, paired by instance and repeat.
- Non-inferiority: card-passive total resolved over the 30 paired runs is no
  more than 2 below baseline's total (card >= baseline - 2 passes).
- Primary efficiency: total provider input tokens per arm.
- Also reported: provider requests, tool calls, tool errors, duration, maximum
  request input, FAIL_TO_PASS / PASS_TO_PASS counts; paired median input change
  with range.

## Handling of bad runs

Runs with `valid: false` from the escape audit, runs stopped by a provider
error, and timeouts are listed with their reason in the results, never
silently dropped. The non-inferiority verdict is computed on all 30 pairs
(a run with no gradable patch counts as unresolved) and, separately, on pairs
where both runs are valid.

## Fixed during the run

No change to `src/` card policy or to the configs once the campaign starts.

## Deviations (added after launch)

### 2026-11-30: private Git Bash `/tmp` per run (harness safety fix)

At 2026-11-30 12:58:33 UTC the card-passive agent in sympy\_\_sympy-15875 r3
ran `rm -rf /tmp/*`. In Git Bash `/tmp` was the user's `%TEMP%`, which also
holds every run root, so unlocked files there were deleted, including parts
of the concurrent baseline sympy\_\_sympy-15875 r2 run (12:55-13:15 UTC).
Setting TEMP/TMP/TMPDIR for the Pi child did not help, because MSYS shares
one mount table per Git install across all of a login session's processes.
From the next resume on, each run gets a hard-linked private Git copy (Pi
`shellPath` in the isolated agent dir) whose `/tmp` is the run's own `tmp/`
(`createIsolatedShell` in `scripts/evaluation/workspace.mjs`, with a test).
This applies to both arms equally. It does not change card policy or the
escape audit; the audit still maps `/tmp` to `%TEMP%`, so `cd /tmp` keeps
being flagged as a read-only escape.

Handling: runs finished before the fix keep their results. Card sympy-15875
r3 stays in as an invalid card-arm outcome. Baseline sympy-15875 r2 is
infrastructure-contaminated (not flagged by the audit, which only sees its
own tool calls), so it is rerun as a recovery run, and both are reported.

### Provider outages

The router alias lost its provider target twice (2026-11-29 ~12:40 UTC and
2026-11-30 ~14:00 UTC; Pi saw HTTP 406). Runs that hit it were moved to
`_outage/` and `_outage2/` and rerun whole (or by `--repeat-start` for single
repeats). The original attempts are listed in the results note.
