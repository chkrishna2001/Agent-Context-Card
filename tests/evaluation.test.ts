import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  aggregateTurns,
  analyzeSession,
  analyzeTrace,
  checkContextWindowConfig,
  parseJsonLines,
  serverContextSize,
  percentChange,
  summarizeAudits,
  summarizeRepeatedRuns,
  zeroHotEvidenceAssertion,
} from "../scripts/evaluation/metrics.mjs";
import {
  sanitizePatch,
  summarizeOfficialReport,
} from "../scripts/evaluation/swebench.mjs";

const lines = (values: unknown[]) =>
  values.map((value) => JSON.stringify(value)).join("\n");

describe("evaluation metrics", () => {
  test("keeps the checked-in evidence ledger internally consistent", () => {
    const ledger = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dir,
          "..",
          "evaluation",
          "results",
          "evidence-ledger.json",
        ),
        "utf8",
      ),
    );
    expect(ledger.schemaVersion).toBe(1);
    expect(ledger.providerSettingAudit.nanoLow).toMatchObject({
      evidenceGrade: "wire-verified",
      reportProviderRequests: 97,
      routerRequestsAudited: 97,
      matchingRequests: 97,
      field: "reasoning_effort",
      expectedValue: "low",
    });
    expect(ledger.providerSettingAudit.nanoLowN3).toMatchObject({
      evidenceGrade: "wire-verified",
      boundaryMaxInferenceLogId: 829,
      finalMaxInferenceLogId: 1093,
      reportProviderRequests: 264,
      routerRequestsAudited: 264,
      matchingRequests: 264,
      absentOrNullRequests: 0,
      mismatchedRequests: 0,
      field: "reasoning_effort",
      expectedValue: "low",
    });
    expect(ledger.providerSettingAudit.nanoLowPhaseFramingN3).toMatchObject({
      evidenceGrade: "wire-and-projection-verified",
      boundaryMaxInferenceLogId: 1093,
      finalMatchingNanoInferenceLogId: 1364,
      reportProviderRequests: 252,
      routerRequestsAudited: 252,
      matchingRequests: 252,
      absentOrNullRequests: 0,
      mismatchedRequests: 0,
      treatedCardTurns: 18,
      matchingFramingAudits: 18,
    });
    expect(ledger.providerSettingAudit.olderNano).toMatchObject({
      evidenceGrade: "wire-verified-absent",
      routerRequestsAudited: 622,
      absentOrNullRequests: 622,
    });
    expect(ledger.providerSettingAudit.mycoder).toMatchObject({
      evidenceGrade: "wire-verified-not-applicable",
      piReasoning: false,
      routerRequestsAudited: 107,
      absentOrNullRequests: 107,
    });
    expect(ledger.providerSettingAudit.gemma).toMatchObject({
      evidenceGrade: "session-and-usage-only",
      reportedReasoningTokens: 0,
      wireRequestAvailable: false,
    });
    expect(new Set(ledger.results.map((result: any) => result.id)).size).toBe(
      ledger.results.length,
    );
    // The ledger's own methodologyCaveat names exactly which id prefixes
    // used the removed sessionMode "fresh" cross-session bridge and are
    // "pending re-run, not current evidence" - claimable must match that
    // scope for every entry, not just the ones a prior edit happened to
    // flip, so this is checked structurally rather than against a fixed list.
    const staleIdPrefixes = [
      "ten-turn-mixed",
      "gpt-5-nano-plan-phase",
      "swebench-sympy",
    ];
    const isStaleId = (id: string) =>
      staleIdPrefixes.some((prefix) => id.startsWith(prefix));
    for (const result of ledger.results) {
      expect(result.claimable).toBe(!isStaleId(result.id));
      if (!result.claimable) expect(typeof result.staleness).toBe("string");
      for (const [metric, reported] of Object.entries(result.changePercent)) {
        const baseline = result.baseline[metric];
        const card = result.card[metric];
        if (baseline === null || card === null || baseline === 0) {
          expect(reported).toBeNull();
          continue;
        }
        const calculated = ((card - baseline) / baseline) * 100;
        expect(reported).toBe(Number(calculated.toFixed(1)));
      }
    }
    const median = (values: number[]) => {
      const sorted = values.toSorted((left, right) => left - right);
      return sorted[Math.floor(sorted.length / 2)];
    };
    for (const result of ledger.repeatedResults) {
      expect(result.claimable).toBe(!isStaleId(result.id));
      if (!result.claimable) expect(typeof result.staleness).toBe("string");
      expect(result.pairs).toHaveLength(3);
      for (const [metric, reported] of Object.entries(
        result.pairedChangePercent,
      )) {
        const changes = result.pairs.map((pair: any) =>
          Number(
            (
              ((pair.card[metric] - pair.baseline[metric]) /
                pair.baseline[metric]) *
              100
            ).toFixed(1),
          ),
        );
        expect(reported).toEqual({
          median: median(changes),
          min: Math.min(...changes),
          max: Math.max(...changes),
        });
      }
    }
    expect(
      ledger.excludedDiagnostics.every(
        (result: any) => result.claimable === false && result.reason,
      ),
    ).toBe(true);
  });

  test("defines the phase-aware plan experiment as two comparable card policies", () => {
    const config = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dir,
          "..",
          "evaluation",
          "configs",
          "pi-plan-phase-experiment.json",
        ),
        "utf8",
      ),
    );
    expect(config.comparison).toEqual({
      baseline: "full-plan",
      candidate: "phase-aware",
    });
    expect(config.variants).toHaveLength(2);
    expect(config.variants.every((variant: any) => variant.extension)).toBe(
      true,
    );
    expect(
      config.variants.map(
        (variant: any) =>
          variant.extensionFlags["context-card-plan-projection"],
      ),
    ).toEqual(["full", "phase-aware"]);
    expect(config.turns.map((turn: any) => turn.name)).toContain(
      "document-increment",
    );
  });

  test("defines the mixed live gate as ten isolated sessions", () => {
    const config = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dir,
          "..",
          "evaluation",
          "configs",
          "pi-ten-turn-mixed.json",
        ),
        "utf8",
      ),
    );
    expect(config.turns).toHaveLength(10);
    expect(new Set(config.turns.map((turn: any) => turn.name)).size).toBe(10);
    expect(
      config.turns.filter((turn: any) => turn.expect.snapshotPlanContains),
    ).toHaveLength(2);
    expect(
      config.turns.filter(
        (turn: any) => turn.expect.planPhaseFramingState === "post-planning",
      ),
    ).toHaveLength(0);
    const framing = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dir,
          "..",
          "evaluation",
          "configs",
          "pi-ten-turn-plan-framing.json",
        ),
        "utf8",
      ),
    );
    expect(
      framing.turns.filter(
        (turn: any) => turn.expect.planPhaseFramingState === "post-planning",
      ),
    ).toHaveLength(6);
    expect(framing.variants[1]).toMatchObject({
      expectPlanPhaseFramingMode: "scope-note",
      extensionFlags: { "context-card-plan-framing": "scope-note" },
    });
    expect(config.variants.map((variant: any) => variant.name)).toEqual([
      "baseline",
      "card",
    ]);
  });

  test("collects provider, cache, cost, tool, retry, and compaction metrics", () => {
    const trace = analyzeTrace(
      lines([
        { type: "session", id: "session-1" },
        { type: "turn_start" },
        {
          type: "tool_execution_start",
          toolCallId: "1",
          toolName: "read",
          args: { path: "counter.mjs" },
        },
        {
          type: "tool_execution_start",
          toolCallId: "2",
          toolName: "read",
          args: { path: "counter.mjs" },
        },
        {
          type: "tool_execution_end",
          toolCallId: "2",
          toolName: "read",
          isError: true,
        },
        { type: "auto_retry_start" },
        { type: "compaction_start" },
        {
          type: "message_end",
          message: {
            role: "assistant",
            provider: "test",
            model: "model",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
            usage: {
              input: 100,
              output: 5,
              cacheRead: 20,
              cacheWrite: 10,
              reasoning: 2,
              totalTokens: 135,
              cost: {
                input: 0.1,
                output: 0.2,
                cacheRead: 0.01,
                cacheWrite: 0.02,
                total: 0.33,
              },
            },
          },
        },
      ]),
      250,
    );
    expect(trace.providerRequests).toBe(1);
    expect(trace.usage.providerInput).toBe(130);
    expect(trace.usage.reasoning).toBe(2);
    expect(trace.usage.cost.total).toBeCloseTo(0.33);
    expect(trace.toolCalls).toBe(2);
    expect(trace.toolErrors).toBe(1);
    expect(trace.duplicateToolCalls).toBe(1);
    expect(trace.sameStateDuplicateToolCalls).toBe(1);
    expect(trace.retries).toBe(1);
    expect(trace.compactions).toBe(1);
  });

  test("separates raw repeats from calls repeated without a relevant edit", () => {
    const trace = analyzeTrace(
      lines([
        {
          type: "tool_execution_start",
          toolCallId: "read-1",
          toolName: "read",
          args: { path: "counter.mjs" },
        },
        {
          type: "tool_execution_start",
          toolCallId: "edit-1",
          toolName: "edit",
          args: { path: "counter.mjs", edits: [] },
        },
        {
          type: "tool_execution_end",
          toolCallId: "edit-1",
          toolName: "edit",
          isError: false,
        },
        {
          type: "tool_execution_start",
          toolCallId: "read-2",
          toolName: "read",
          args: { path: "counter.mjs" },
        },
        {
          type: "tool_execution_start",
          toolCallId: "test-1",
          toolName: "bash",
          args: { command: "npm test" },
        },
        {
          type: "tool_execution_start",
          toolCallId: "edit-2",
          toolName: "edit",
          args: { path: "counter.mjs", edits: [] },
        },
        {
          type: "tool_execution_end",
          toolCallId: "edit-2",
          toolName: "edit",
          isError: false,
        },
        {
          type: "tool_execution_start",
          toolCallId: "test-2",
          toolName: "bash",
          args: { command: "npm test" },
        },
        {
          type: "tool_execution_start",
          toolCallId: "bad-1",
          toolName: "read",
          args: { path: "wrong/counter.mjs" },
        },
        {
          type: "tool_execution_start",
          toolCallId: "edit-3",
          toolName: "edit",
          args: { path: "counter.mjs", edits: [] },
        },
        {
          type: "tool_execution_end",
          toolCallId: "edit-3",
          toolName: "edit",
          isError: false,
        },
        {
          type: "tool_execution_start",
          toolCallId: "bad-2",
          toolName: "read",
          args: { path: "wrong/counter.mjs" },
        },
      ]),
    );
    expect(trace.duplicateToolCalls).toBe(5);
    expect(trace.sameStateDuplicateToolCalls).toBe(1);
  });

  test("extracts projection and task-state audits without model content", () => {
    const session = analyzeSession(
      lines([
        { type: "session", version: 3 },
        {
          type: "custom",
          customType: "agent-context-card-audit",
          data: {
            hotEvidence: [],
            continuity: {
              taskId: "ACCEVAL-101",
              planRevision: 1,
              planProjectionMode: "phase-aware",
              planProjectionState: "retired",
              planPhaseFramingMode: "scope-note",
              planPhaseFramingState: "post-planning",
            },
          },
        },
        {
          type: "custom",
          customType: "agent-context-card-task-state-audit",
          data: { operation: "load", status: "success" },
        },
      ]),
    );
    expect(session.projections).toHaveLength(1);
    expect(session.taskState).toEqual([
      { operation: "load", status: "success" },
    ]);
    expect(summarizeAudits([session])).toMatchObject({
      projectionRequests: 1,
      firstRequestHotEvidence: 0,
      planRevisions: [1],
      planProjectionModes: ["phase-aware"],
      planProjectionStates: ["retired"],
      planPhaseFramingModes: ["scope-note"],
      planPhaseFramingStates: ["post-planning"],
      taskState: { "load:success": 1 },
    });
  });

  test("aggregates turns and reports directional percentage change", () => {
    const first = analyzeTrace(
      lines([
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: "x",
            usage: {
              input: 100,
              output: 10,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 110,
              cost: { total: 1 },
            },
          },
        },
      ]),
    );
    const aggregate = aggregateTurns([{ trace: first }, { trace: first }]);
    expect(aggregate.providerRequests).toBe(2);
    expect(aggregate.usage.providerInput).toBe(200);
    expect(percentChange(200, 100)).toBe(-50);
  });

  test("summarizes repeated runs with paired distributions", () => {
    const run = (variant: string, repeat: number, input: number) => ({
      variant,
      repeat,
      correct: true,
      aggregate: {
        usage: { providerInput: input, totalTokens: input + 10, output: 10 },
        providerRequests: 2,
        toolCalls: 1,
        toolErrors: 0,
        duplicateToolCalls: 0,
        sameStateDuplicateToolCalls: 0,
        durationMs: input,
      },
    });
    const summary = summarizeRepeatedRuns([
      run("baseline", 1, 100),
      run("baseline", 2, 200),
      run("card", 1, 50),
      run("card", 2, 100),
    ]);
    expect(summary.variants.baseline.metrics.providerInputTokens).toMatchObject(
      {
        count: 2,
        min: 100,
        max: 200,
        median: 150,
      },
    );
    expect(summary.pairedChanges.providerInputTokens).toMatchObject({
      count: 2,
      median: -50,
    });
    const policySummary = summarizeRepeatedRuns(
      [run("full-plan", 1, 100), run("phase-aware", 1, 75)],
      { baseline: "full-plan", candidate: "phase-aware" },
    );
    expect(policySummary.comparison).toEqual({
      baseline: "full-plan",
      candidate: "phase-aware",
    });
    expect(policySummary.pairedChanges.providerInputTokens.median).toBe(-25);
  });

  test("reports malformed JSON lines instead of dropping them silently", () => {
    const parsed = parseJsonLines('{"type":"ok"}\nnot-json');
    expect(parsed.records).toHaveLength(1);
    expect(parsed.errors[0].line).toBe(2);
  });

  test("counts provider failures separately from tool failures", () => {
    const trace = analyzeTrace(
      lines([
        {
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: "429 session usage limit",
            usage: {},
          },
        },
      ]),
    );
    expect(trace.providerErrors).toBe(1);
    expect(trace.toolErrors).toBe(0);
    expect(aggregateTurns([{ trace }]).providerErrors).toBe(1);
  });

  test("splits compactions by reason and counts failures and near-window requests", () => {
    const request = (input: number) => ({
      type: "message_end",
      message: { role: "assistant", stopReason: "stop", usage: { input } },
    });
    const trace = analyzeTrace(
      lines([
        { type: "compaction_start", reason: "threshold" },
        { type: "compaction_end", reason: "threshold", result: {} },
        { type: "compaction_start", reason: "overflow" },
        {
          type: "compaction_end",
          reason: "overflow",
          aborted: false,
          errorMessage: "Context overflow recovery failed",
        },
        request(7_000),
        request(7_400),
        request(8_192),
      ]),
      0,
      { contextWindow: 8_192 },
    );
    expect(trace.compactions).toBe(2);
    expect(trace.compactionReasons).toEqual({ threshold: 1, overflow: 1 });
    expect(trace.compactionFailures).toBe(1);
    expect(trace.nearWindowRequests).toBe(2);
    const aggregate = aggregateTurns([{ trace }, { trace }]);
    expect(aggregate.compactionReasons).toEqual({ threshold: 2, overflow: 2 });
    expect(aggregate.compactionFailures).toBe(2);
    expect(aggregate.nearWindowRequests).toBe(4);
    expect(analyzeTrace(lines([request(8_192)])).nearWindowRequests).toBe(0);
  });
});

describe("retention policy comparison config", () => {
  const read = (name: string) =>
    JSON.parse(
      readFileSync(
        path.join(import.meta.dir, "..", "evaluation", "configs", name),
        "utf8",
      ),
    );

  test("runs the mixed gate's turns under four policies at one declared window", () => {
    const config = read("pi-ten-turn-retention-policies.json");
    const mixed = read("pi-ten-turn-mixed.json");
    expect(config.turns).toEqual(mixed.turns);
    expect(config.validation).toEqual(mixed.validation);
    expect(config.fileAssertions).toEqual(mixed.fileAssertions);
    expect(config.variants.map((variant: any) => variant.name)).toEqual([
      "baseline",
      "openclaw",
      "age-only",
      "card",
    ]);
    expect(checkContextWindowConfig(config, config.model)).toBe(16_384);
    expect(JSON.stringify(config.agentFiles)).not.toMatch(/apiKey":"(?!\$)/);
  });
});

describe("SWE-bench retention policy configs", () => {
  const root = path.join(import.meta.dir, "..");
  const json = (file: string) =>
    JSON.parse(readFileSync(path.join(root, file), "utf8"));

  test("keep each instance's turns and run four arms on one declared model", () => {
    const manifest = json("evaluation/benchmarks/retention/manifest.json");
    expect(manifest).toHaveLength(5);
    for (const entry of manifest) {
      const config = json(entry.configPath);
      const source = json(`evaluation/benchmarks/generated/${entry.id}.json`);
      expect(config.turns).toEqual(source.turns);
      expect(config.workspace).toEqual(source.workspace);
      expect(config.benchmark).toEqual(source.benchmark);
      expect(config.variants.map((variant: any) => variant.name)).toEqual([
        "baseline",
        "openclaw",
        "age-only",
        "card",
      ]);
      expect(checkContextWindowConfig(config, config.model)).toBe(131_072);
      expect(config.agentFiles["models.json"].providers.air.apiKey).toBe(
        "$AIR_API_KEY",
      );
    }
  });
});

describe("small context window config", () => {
  const model = "local/qwen";
  const config = (contextWindow: number, reserveTokens?: number) => ({
    contextWindow: 8_192,
    agentFiles: {
      "models.json": {
        providers: { local: { models: [{ id: "qwen", contextWindow }] } },
      },
      ...(reserveTokens === undefined
        ? {}
        : { "settings.json": { compaction: { reserveTokens } } }),
    },
  });

  test("accepts a window declared identically to Pi with a smaller reserve", () => {
    expect(checkContextWindowConfig(config(8_192, 2_048), model)).toBe(8_192);
    expect(checkContextWindowConfig({}, model)).toBeUndefined();
  });

  test("rejects a window Pi would not see", () => {
    expect(() =>
      checkContextWindowConfig(config(32_768, 2_048), model),
    ).toThrow("same contextWindow");
  });

  test("rejects Pi's default reserve, which exceeds an 8K window", () => {
    expect(() => checkContextWindowConfig(config(8_192), model)).toThrow(
      "reserveTokens 16384",
    );
  });

  test("reads llama.cpp's per-slot context size", () => {
    expect(
      serverContextSize({ default_generation_settings: { n_ctx: 8_192 } }),
    ).toBe(8_192);
    expect(serverContextSize({ n_ctx: 4_096 })).toBe(4_096);
    expect(serverContextSize({})).toBeUndefined();
  });
});

describe("SWE-bench evaluation", () => {
  test("removes private task state and all carriage returns", () => {
    const patch = [
      "diff --git a/.agent-context-card/tasks/x.json b/.agent-context-card/tasks/x.json\r\n",
      "+private\r\n",
      "diff --git a/src.py b/src.py\r\n",
      "@@ -1 +1 @@\r\n",
      "-old\r\n",
      "+new\r\n",
    ].join("");
    const result = sanitizePatch(patch);
    expect(result).not.toContain(".agent-context-card");
    expect(result).not.toContain("\r");
    expect(result).toContain("diff --git a/src.py b/src.py");
  });

  test("parses official resolution and test counts", () => {
    const summary = summarizeOfficialReport(
      [
        {
          data: {
            "owner__repo-1": {
              patch_successfully_applied: true,
              resolved: true,
              tests_status: {
                FAIL_TO_PASS: { success: ["a"], failure: [] },
                PASS_TO_PASS: { success: ["b", "c"], failure: [] },
              },
            },
          },
        },
      ],
      "owner__repo-1",
    );
    expect(summary).toEqual({
      completed: true,
      patchApplied: true,
      resolved: true,
      failToPass: { success: 1, failure: 0 },
      passToPass: { success: 2, failure: 0 },
    });
  });
});

describe("zero hot evidence assertion", () => {
  const lease = [{ path: "counter.mjs", state: "active" }];

  test("passes when no leases remain, regardless of the previous turn", () => {
    expect(zeroHotEvidenceAssertion([], 3).pass).toBe(true);
    expect(zeroHotEvidenceAssertion([], undefined).pass).toBe(true);
  });

  test("fails on live leases when the previous turn mutated or is unknown", () => {
    expect(zeroHotEvidenceAssertion(lease, 2).pass).toBe(false);
    expect(zeroHotEvidenceAssertion(lease, undefined).pass).toBe(false);
    expect(zeroHotEvidenceAssertion(undefined, 2).pass).toBe(false);
  });

  test("relaxes to a recorded pass when the previous turn made no mutation", () => {
    const result = zeroHotEvidenceAssertion(lease, 0);
    expect(result.pass).toBe(true);
    expect(result.name).toContain("relaxed");
    expect(result.detail).toContain("counter.mjs");
  });

  test("analyzeTrace reports successful mutations only", () => {
    const trace = analyzeTrace(
      lines([
        {
          type: "tool_execution_start",
          toolCallId: "1",
          toolName: "edit",
          args: { path: "a" },
        },
        { type: "tool_execution_end", toolCallId: "1", isError: false },
        {
          type: "tool_execution_start",
          toolCallId: "2",
          toolName: "edit",
          args: { path: "a" },
        },
        { type: "tool_execution_end", toolCallId: "2", isError: true },
      ]),
    );
    expect(trace.mutations).toBe(1);
  });
});
