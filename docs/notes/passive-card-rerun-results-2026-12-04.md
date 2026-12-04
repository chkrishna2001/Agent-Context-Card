# Passive card rerun: results (2026-12-04)

Preregistration and deviations:
[passive-card-rerun-prereg-2026-11-29.md](passive-card-rerun-prereg-2026-11-29.md).
Raw reports, traces and grades: `.agent-context-card/e/passive-swe-n3/`
(ignored). Analysis: DuckDB over every `report.json` and the latest
`swebench-grades/*/grades.json` per run directory.

Setup: 10 SWE-bench Verified instances × n=3. Arms are `baseline` (no
extension) and `card-passive` (card, `context-card-steering: off`). Model
`air/router-glm-4-7`, window 131,072, thinking off, plan / implement / review
in one continuing session, 1,200 s per turn. Graded with the official harness
(`grade-swebench.mjs --wsl`). All 60 primary runs are graded; a run with an
empty patch counts as unresolved.

## Verdict

Non-inferiority rule (preregistered): card resolved ≥ baseline resolved − 2.

| Pairs                     |   n | Baseline resolved | Card resolved | Result                      |
| ------------------------- | --: | ----------------: | ------------: | --------------------------- |
| All                       |  30 |                 9 |             7 | **pass, exactly at margin** |
| Both runs valid           |  10 |                 3 |             4 | pass                        |
| No write escape in either |  23 |                 8 |             7 | pass                        |

Per pair, card alone resolved 3 pairs, baseline alone 5, and both 4. The
all-pairs pass has no slack: one more baseline-only resolution would have
failed it. With n=3 and 9 vs 7, this cannot tell "equal" from "somewhat
worse". It is a pass of the preregistered rule, not evidence of equal quality.

Sensitivity to run selection:

- Using the original card django-13925 r2 instead of its outage recovery
  would give card 8. That original resolved, but it hit a provider error and
  was superseded by rule.
- Baseline sympy-15875 r2 is unresolved in both the contaminated original and
  the recovery, so the verdict does not depend on which one is used.

## Efficiency

Totals over the 30 primary runs per arm:

| Metric                    |   Baseline |       Card | Change |
| ------------------------- | ---------: | ---------: | -----: |
| Resolved                  |          9 |          7 |     −2 |
| FAIL_TO_PASS passed       |      11/29 |      15/27 |        |
| PASS_TO_PASS passed       |  5330/5339 |  5223/5968 |        |
| Valid runs (escape audit) |      15/30 |      23/30 |        |
| Provider input tokens     | 71,271,412 | 51,799,102 | −27.3% |
| Output tokens             |    606,865 |    633,335 |  +4.4% |
| Provider requests         |      2,381 |      2,099 | −11.8% |
| Tool calls                |      2,322 |      2,081 | −10.4% |
| Tool errors               |        383 |        312 | −18.5% |
| Provider errors           |          0 |          0 |        |
| Duration (s)              |     31,901 |     29,614 |  −7.2% |
| Max request input         |     82,179 |     89,837 |  +9.3% |

The F2P/P2P denominators differ between arms because a patch that breaks
collection reports fewer tests. Most of the card's P2P gap comes from one run:
matplotlib-24627 card r1 passed only 50/776.

Paired provider-input change (card vs baseline, per instance × repeat):

| Pairs                | Median | Range              | IQR             | Card lower |
| -------------------- | -----: | ------------------ | --------------- | ---------: |
| All 30               | −39.2% | −96.9% to +1656.8% | −68.1%, +32.4%  |      19/30 |
| Both valid (10)      |  +8.9% | −91.5% to +1656.8% | −26.4%, +272.4% |            |
| No write escape (23) | −30.0% | −91.5% to +1656.8% |                 |            |

The wide range comes from failed or truncated runs on either side. For
example, sphinx-8551 r1 baseline stopped early with an empty patch at 146k
input, while the card resolved at 2.56M. The input saving is concentrated in
long baseline runs. On the 10 both-valid pairs the median goes the other way
(+8.9%). Total input still falls 27.3%.

Per-instance total input change: sphinx-8593 −54.9%, matplotlib-24627
−43.0%, django-13925 −38.3%, sphinx-8551 −35.7%, matplotlib-20859 −35.1%,
django-12708 −31.3%, xarray-4094 −18.4%, sympy-15976 −1.1%, sympy-15875
+15.3%, matplotlib-24570 +154.3%. The 24570 baseline stopped short in all
three runs (one stdout-cap plan turn each).

### Cache hit rate and effective cost

The router reported `cacheRead = 0` and `cost.total = 0` on every request in
both arms. The cache hit rate is therefore 0% in both arms, effective input
equals raw provider input (−27.3%), and no monetary cost is available. The
2026-10 finding that the card raises uncached input on caching providers
(`prompt-cache-effect-2026-10-05.md`) is untested here: this provider shows
no caching to lose.

## Paired table

`B`/`C` = baseline/card. `res` = official resolution. `valid` = escape audit.
`w` = write-escape count. Input in tokens, duration in seconds.

| Instance         | Rep | B res | C res | B F2P | C F2P | B P2P   | C P2P   |   B input |   C input |   Δ input | B req | C req | B terr | C terr | B dur | C dur | B valid | C valid | B w | C w |
| ---------------- | --: | ----- | ----- | ----- | ----- | ------- | ------- | --------: | --------: | --------: | ----: | ----: | -----: | -----: | ----: | ----: | ------- | ------- | --: | --: |
| django-12708     |   1 | no    | no    | 0/1   | 1/1   | 101/101 | 100/101 | 3,332,104 |   927,902 |    −72.2% |   114 |    78 |     10 |     10 |  1612 |   924 | no      | yes     |   0 |   0 |
| django-12708     |   2 | no    | no    | 0/1   | 0/1   | 101/101 | 101/101 | 2,634,768 | 3,111,394 |    +18.1% |    85 |    81 |     18 |     15 |  1776 |  1500 | no      | yes     |   2 |   0 |
| django-12708     |   3 | yes   | no    | 1/1   | 1/1   | 101/101 | 100/101 | 4,523,456 | 3,165,978 |    −30.0% |   122 |    58 |     11 |      8 |  2492 |  1144 | yes     | yes     |   0 |   0 |
| django-13925     |   1 | yes   | yes   | 2/2   | 2/2   | 24/24   | 24/24   | 2,165,669 | 2,971,130 |    +37.2% |   100 |   120 |     15 |     25 |  1027 |  1411 | yes     | no      |   0 |   0 |
| django-13925 ᴿ   |   2 | no    | no    | –     | –     | –       | –       | 5,651,252 | 1,145,011 |    −79.7% |   174 |    57 |     28 |      7 |  2053 |   761 | no      | yes     |   2 |   0 |
| django-13925 ᴿ   |   3 | yes   | yes   | 2/2   | 2/2   | 24/24   | 24/24   | 3,102,010 | 2,618,522 |    −15.6% |    90 |    88 |     17 |      5 |  1179 |   994 | yes     | yes     |   0 |   0 |
| matplotlib-20859 |   1 | no    | no    | 0/1   | 0/1   | 83/88   | 84/88   |   561,684 | 1,091,069 |    +94.2% |    59 |    78 |      7 |      8 |   484 |   615 | yes     | yes     |   0 |   0 |
| matplotlib-20859 |   2 | yes   | no    | 1/1   | 1/1   | 88/88   | 87/88   | 2,125,914 | 1,022,679 |    −51.9% |    95 |    72 |     17 |     10 |   474 |   437 | yes     | no      |   0 |   0 |
| matplotlib-20859 |   3 | no    | no    | –     | 1/1   | –       | 87/88   | 1,102,096 |   345,023 |    −68.7% |    89 |    46 |     17 |      3 |   469 |   302 | no      | yes     |   1 |   0 |
| matplotlib-24570 |   1 | no    | no    | –     | –     | –       | –       |   104,833 |   932,709 |   +789.7% |    10 |    60 |      2 |     12 |   156 |  1506 | no      | no      |   0 |   0 |
| matplotlib-24570 |   2 | no ᴿ  | no    | 0/2   | –     | 267/267 | –       |   516,482 |    44,058 |    −91.5% |    29 |     4 |      6 |      0 |   257 |   344 | yes     | yes     |   0 |   0 |
| matplotlib-24570 |   3 | no ᴿ  | yes   | 0/2   | 2/2   | 267/267 | 267/267 |   226,231 | 1,178,526 |   +420.9% |    13 |    43 |      3 |     13 |   170 |  1540 | yes     | yes     |   0 |   0 |
| matplotlib-24627 |   1 | yes   | no    | 1/1   | 0/1   | 776/776 | 50/776  | 2,668,808 |   876,032 |    −67.2% |    99 |    73 |     10 |     11 |   496 |   771 | yes     | no      |   0 |   0 |
| matplotlib-24627 |   2 | yes   | yes ᴿ | 1/1   | 1/1   | 776/776 | 776/776 | 1,540,861 | 1,728,655 |    +12.2% |    66 |    88 |      6 |     13 |   339 |   603 | yes     | yes     |   0 |   0 |
| matplotlib-24627 |   3 | no    | yes ᴿ | 0/1   | 1/1   | 776/776 | 776/776 | 2,747,474 | 1,359,207 |    −50.5% |   100 |    96 |     13 |     12 |   483 |   437 | no      | yes     |   0 |   0 |
| xarray-4094      |   1 | no    | no    | 0/1   | 0/1   | 860/862 | 861/862 | 2,105,544 |   671,945 |    −68.1% |    91 |    70 |     25 |      7 |  1723 |  1291 | yes     | yes     |   0 |   0 |
| xarray-4094      |   2 | yes   | yes   | 1/1   | 1/1   | 862/862 | 862/862 |   873,470 |   512,564 |    −41.3% |    63 |    46 |     10 |      6 |   636 |   324 | no      | yes     |   0 |   0 |
| xarray-4094      |   3 | no    | no    | –     | 1/1   | –       | 861/862 |   355,842 | 1,536,563 |   +331.8% |    41 |    74 |     10 |     21 |   494 |  1061 | yes     | yes     |   0 |   0 |
| sphinx-8551      |   1 | no    | yes   | –     | 1/1   | –       | 32/32   |   145,796 | 2,561,407 | +1,656.8% |    24 |    94 |      2 |     13 |   277 |  1090 | yes     | yes     |   0 |   0 |
| sphinx-8551      |   2 | no    | no    | –     | 0/1   | –       | 32/32   | 5,085,205 | 1,621,261 |    −68.1% |   152 |    66 |     24 |      7 |  1880 |   876 | no      | yes     |   4 |   0 |
| sphinx-8551      |   3 | no    | no    | 0/1   | 0/1   | 32/32   | 32/32   | 4,747,880 | 2,237,081 |    −52.9% |   103 |    72 |     10 |      9 |  1364 |  1271 | no      | yes     |   0 |   0 |
| sphinx-8593      |   1 | no    | no    | 0/2   | 0/2   | 1/1     | 1/1     | 3,884,245 | 2,886,742 |    −25.7% |   105 |   118 |     24 |     13 |  1557 |  1451 | no      | yes     |   0 |   0 |
| sphinx-8593      |   2 | no    | no    | 0/2   | 0/2   | 0/1     | 0/1     | 4,014,937 | 1,868,257 |    −53.5% |    97 |    96 |     12 |     11 |  1039 |  1098 | no      | yes     |   0 |   0 |
| sphinx-8593      |   3 | no    | no    | 0/2   | –     | 0/1     | –       | 2,849,443 |    88,091 |    −96.9% |    82 |    19 |     21 |      2 |  1594 |   246 | no      | yes     |   4 |   0 |
| sympy-15875      |   1 | no    | no    | –     | –     | –       | –       | 3,366,244 |   872,024 |    −74.1% |    63 |    46 |     15 |     12 |  1612 |   758 | no      | yes     |   0 |   0 |
| sympy-15875      |   2 | no ᴿ  | no    | –     | –     | –       | –       |   357,386 |   225,009 |    −37.0% |    22 |    16 |      5 |      5 |   445 |   363 | yes     | no      |   0 |   1 |
| sympy-15875      |   3 | yes   | no    | 1/1   | –     | 80/80   | –       | 3,874,949 | 7,666,260 |    +97.8% |   114 |   172 |     21 |     42 |  2017 |  3184 | yes     | no      |   0 |   1 |
| sympy-15976      |   1 | yes   | no    | 1/1   | 0/1   | 37/37   | 29/37   | 3,290,585 | 4,939,784 |    +50.1% |    70 |    87 |     11 |      8 |  1432 |  1691 | no      | no      |   0 |   0 |
| sympy-15976      |   2 | no    | no    | 0/1   | –     | 37/37   | –       | 1,085,158 | 1,146,778 |     +5.7% |    36 |    52 |      5 |      3 |   602 |  1132 | yes     | yes     |   0 |   0 |
| sympy-15976      |   3 | no    | no ᴿ  | 0/1   | 0/1   | 37/37   | 37/37   | 2,231,086 |   447,441 |    −79.9% |    73 |    29 |      8 |      1 |  1762 |   487 | no      | yes     |   0 |   0 |

ᴿ = recovery run, i.e. a rerun replacing a superseded original (see Exclusions;
on django-13925 rows 2–3 it applies to both arms). `–` = no FAIL_TO_PASS /
PASS_TO_PASS result (empty or unappliable patch).

## Exclusions and superseded runs

None of these runs is in the tables above. Each is replaced by a recovery
run of the same instance, arm and repeat.

- **Provider outages** (router alias lost its target, Pi saw HTTP 406):
  2026-11-29 ~12:40 UTC, 2026-11-30 ~14:00 UTC, and 2026-12-01 ~16:30 to
  2026-12-03 09:15 UTC (the third outage is not in the prereg). Whole
  attempts were moved to `_outage/` and `_outage2/`. Originals that ended
  with a provider error, superseded by recovery runs:
  - django-13925 baseline r2–r3 and card r2–r3 (card r2 original:
    **resolved**, 4.83M input, provider error);
  - matplotlib-24570 baseline r2–r3;
  - matplotlib-24627 card r2–r3;
  - sympy-15976 card r3 (unresolved).
- **Contaminated by another run** (2026-11-30): baseline sympy-15875 r2. The
  card agent's `rm -rf /tmp/*` deleted parts of its workspace mid-run. The
  original has a plan-turn timeout, an empty patch and is unresolved
  (invalid). The recovery run is valid and also unresolved. Both are
  reported; the recovery run is in the table.
- **Global matplotlib broken** (2026-12-03 09:28 UTC onward): runs that
  imported the damaged install are parked in `_envbroken/` and were all
  redone after the repair:
  - baseline 24570 recovery r2–r3;
  - baseline 24627 r1–r2, plus a killed partial r3;
  - card 24627 recovery r2–r3;
  - card 20859 r1–r3.

  The redo ran with both new guards active. The integrity gate passed every
  pre- and post-run check, and neither halt fired.

- **Invalid but kept** (preregistered: listed, never dropped):
  - card sympy-15875 r3 (`rm -rf /tmp/*` and the global sympy write below);
  - card sympy-15875 r2 (wrote `/test_is_zero.py`);
  - every other `valid: false` run in the table, flagged for read-only
    escapes or the writes below.

## Escapes

All escape flags are reported as flagged; read-only flags only make a run
invalid. Write flags in the primary runs:

| Arm      | Run                        | What                                                                                      |
| -------- | -------------------------- | ----------------------------------------------------------------------------------------- |
| baseline | django-12708 r2            | 2 × `git clone` of django into `/tmp`                                                     |
| baseline | django-13925 recovery r2   | 2 × `git clone` of django into `/tmp`                                                     |
| baseline | matplotlib-20859 r3 (redo) | `git clone` of matplotlib into `/tmp` (the private tmp)                                   |
| baseline | sphinx-8551 r2             | 3 × `git clone` into `/tmp`, plus a `sed -i` the audit resolved outside the repo          |
| baseline | sphinx-8593 r3             | `git init` and 3 × `git clone` into `/tmp`                                                |
| card     | sympy-15875 r2             | `write /test_is_zero.py` (drive root)                                                     |
| card     | sympy-15875 r3             | `rm -rf /tmp/*`: wiped unlocked files in the user's `%TEMP%`, including other runs' roots |

Writes the post-run audit missed or caught too late:

- **Card sympy-15875 r3**: at 2026-11-30 13:15:47 UTC it patched the global
  `site-packages/sympy/core/power.py` through a Python heredoc. The audit
  treats heredoc bodies as reads. The new integrity gate found it on its
  first check. No later sympy run imported global sympy.
- **Baseline matplotlib-24570 recovery r2** (parked): at 2026-12-03 09:28:34
  UTC it ran `cp` of its `offsetbox.py` into the global matplotlib. The audit
  flagged it only after the run, and later runs in both arms imported the
  broken module.

Both modified files are kept in `_sitepackages-escape/`. The user approved a
repair (`pip install --force-reinstall --no-deps matplotlib==3.11.1
sympy==1.14.0`), and the gate then passed with zero mismatches.

Before the 2026-11-30 private-`/tmp` fix, `/tmp` writes landed in the shared
`%TEMP%`; after it, in the run's own tmp. The post-run audit still maps
`/tmp` to `%TEMP%`, so both kinds are flagged the same way.

Known audit false positives:

- `dir /b /s …` is read as an access to drive `B:` (card matplotlib-20859
  r2, invalid for this only).
- Heredoc writes are a blind spot (above).

## Abnormal turns (primary runs)

The harness killed these turns: `stdout-cap` means Pi's output exceeded the
capture cap; `timeout` means the 1,200 s per-turn limit.

| Arm      | Turns                                                                                                                                                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| baseline | django-12708 r2 implement timeout; matplotlib-24570 r1, r2ᴿ, r3ᴿ plan stdout-cap; xarray-4094 r3 plan stdout-cap; sphinx-8551 r1 implement stdout-cap; sympy-15875 r2ᴿ plan stdout-cap                                                                                                      |
| card     | django-13925 r2ᴿ plan stdout-cap; matplotlib-24570 r1 review timeout, r2 plan stdout-cap, r3 implement timeout; xarray-4094 r1 review stdout-cap; sphinx-8593 r1 implement timeout, r3 plan stdout-cap; sympy-15875 r2 plan stdout-cap, r3 review timeout; sympy-15976 r1 implement timeout |

7 baseline turns vs 10 card turns. A run with a killed turn still counts as a
run outcome, graded on whatever patch it left. The contaminated original
baseline sympy-15875 r2 (excluded) also had a plan timeout.

## Caveat: agents test against the global matplotlib

The matplotlib instances check out a 2021–2022 matplotlib, but the user's
global Python has matplotlib 3.11.1. Unless an agent sets `PYTHONPATH` or
installs the checkout, its `python`/`pytest` imports the global package, so
its own checks test code it did not change. Tool results naming the global
`site-packages/matplotlib` path appear in 3 of 9 primary baseline matplotlib
runs and 6 of 9 card runs. That count is a lower bound: it only sees results
that print the path. This affects both arms and does not touch official
grading, which runs in the harness's own containers. Treat agents'
self-reported test results on matplotlib as unreliable.

## Harness changes during the campaign (both arms)

Each change is described in the prereg deviations:

- a private Git Bash per run, so `/tmp` is the run's own tmp dir (2026-11-30);
- the integrity gate on global site-packages and the Git base, fail closed;
- a live escape halt that kills a run on its first write outside the run
  root (both 2026-12-03).

No `src/` card policy or config changed.
