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
