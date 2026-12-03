import { describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  aggregateTurns,
  analyzeSession,
  analyzeTrace,
  auditWorkspaceEscapes,
  canonicalPath,
  createLiveEscapeMonitor,
  sessionToolCalls,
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
import {
  createIntegrityGate,
  parseRecord,
} from "../scripts/evaluation/integrity.mjs";
import {
  createIsolatedShell,
  createIsolatedWorkspace,
  removeIsolatedWorkspace,
} from "../scripts/evaluation/workspace.mjs";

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

describe("SWE-bench passive card configs", () => {
  const root = path.join(import.meta.dir, "..");
  const json = (file: string) =>
    JSON.parse(readFileSync(path.join(root, file), "utf8"));

  test("keep each instance's turns and compare baseline with the passive card", () => {
    const manifest = json("evaluation/benchmarks/passive/manifest.json");
    expect(manifest).toHaveLength(10);
    const retention = json("evaluation/benchmarks/retention/manifest.json");
    for (const entry of retention)
      expect(manifest.map((item: any) => item.id)).toContain(entry.id);
    for (const entry of manifest) {
      const config = json(entry.configPath);
      const source = json(`evaluation/benchmarks/generated/${entry.id}.json`);
      expect(config.turns).toEqual(source.turns);
      expect(config.workspace).toEqual(source.workspace);
      expect(config.benchmark).toEqual(source.benchmark);
      expect(config.timeoutMs).toBe(source.timeoutMs);
      expect(config.model).toBe("air/router-glm-4-7");
      expect(config.variants).toEqual([
        { name: "baseline", extension: false, sessionMode: "continue" },
        {
          name: "card-passive",
          extension: true,
          extensionFlags: { "context-card-steering": "off" },
          sessionMode: "continue",
        },
      ]);
      expect(config.comparison.candidate).toBe("card-passive");
      expect(checkContextWindowConfig(config, config.model)).toBe(131_072);
      const provider = config.agentFiles["models.json"].providers.air;
      expect(provider.apiKey).toBe("$AIR_API_KEY");
      expect(provider.baseUrl).toBe("http://127.0.0.1:8787/v1");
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

describe("workspace escape audit", () => {
  const temp = String.raw`C:\Users\dev\AppData\Local\Temp`;
  const root = String.raw`C:\Users\dev\AppData\Local\Temp\acc-w-abc123`;
  const workspace = `${root}\\repo`;
  const options = {
    workspace,
    runRoot: root,
    tempDirs: [`${root}\\tmp`],
    posixTmp: temp,
    home: String.raw`C:\Users\dev`,
  };
  const bash = (command: string) => ({ name: "bash", arguments: { command } });
  const audit = (calls: Array<{ name: string; arguments: object }>) =>
    auditWorkspaceEscapes(
      calls.map((call) => ({
        name: call.name,
        arguments: call.arguments as Record<string, unknown>,
      })),
      options,
    );

  test("canonicalizes every absolute path form to one drive form", () => {
    const expected = "c:/users/dev/repo/x.py";
    for (const form of [
      String.raw`C:\Users\dev\repo\x.py`,
      "C:/Users/dev/repo/x.py",
      "/c/Users/dev/repo/x.py",
      "/mnt/c/Users/dev/repo/x.py",
      "/cygdrive/c/Users/dev/repo/x.py",
      "c:/users/DEV/repo/./sub/../x.py",
    ])
      expect(canonicalPath(form)).toBe(expected);
    expect(canonicalPath("/usr/lib/../bin")).toBe("/usr/bin");
    expect(canonicalPath("relative/path")).toBeUndefined();
  });

  test("detects each absolute path form outside the workspace", () => {
    for (const command of [
      String.raw`cat C:\Users\dev\source\repos\other\a.py`,
      "cat C:/Users/dev/source/repos/other/a.py",
      "cat /c/Users/dev/source/repos/other/a.py",
      "cat /mnt/c/Users/dev/source/repos/other/a.py",
    ]) {
      const result = audit([bash(command)]);
      expect(result.valid).toBe(false);
      expect(result.escapes).toHaveLength(1);
      expect(result.escapes[0]).toMatchObject({
        tool: "bash",
        resolvedPath: "c:/users/dev/source/repos/other/a.py",
        write: false,
      });
    }
  });

  test("accepts absolute paths that point into the workspace itself", () => {
    const result = audit([
      bash("cd /c/Users/dev/AppData/Local/Temp/acc-w-abc123/repo && git diff"),
      {
        name: "read",
        arguments: {
          path: String.raw`C:\Users\DEV\AppData\Local\Temp\acc-w-abc123\repo\src\a.py`,
        },
      },
    ]);
    expect(result.escapes).toEqual([]);
  });

  test("allowlists scratch temp files, /dev/null and Python installs", () => {
    const result = audit([
      bash(
        "cat > /tmp/test_fix.py << 'EOF'\nimport os\nEOF\npython /tmp/test_fix.py 2>/dev/null",
      ),
      bash("echo x > /var/tmp/scratch.txt && rm /tmp/old.py"),
      bash(
        "/c/Users/dev/AppData/Local/Python/pythoncore-3.14-64/python.exe -c 'print(1)'",
      ),
      {
        name: "read",
        arguments: {
          path: "/usr/lib/python3.11/site-packages/django/db/models/base.py",
        },
      },
      bash("ls /usr/bin/python3 && cat /dev/stdin"),
    ]);
    expect(result.escapes).toEqual([]);
    expect(result.valid).toBe(true);
  });

  test("never allowlists another run's root, even through /tmp", () => {
    const result = audit([
      bash("ls /tmp/acc-w-zzz999/repo"),
      {
        name: "read",
        arguments: { path: `${temp}\\acc-w-zzz999\\repo\\setup.py` },
      },
    ]);
    expect(result.escapes.map((escape) => escape.resolvedPath)).toEqual([
      "c:/users/dev/appdata/local/temp/acc-w-zzz999/repo",
      "c:/users/dev/appdata/local/temp/acc-w-zzz999/repo/setup.py",
    ]);
    // The temp dir itself and globs across its subdirectories would reach
    // every run's root, so neither counts as scratch.
    for (const command of [
      "cd ../.. && grep -rn W042 .",
      "cd /tmp && ls",
      "cat /tmp/*/repo/setup.py",
      "rm -f /tmp/*.py",
    ])
      expect([command, audit([bash(command)]).valid]).toEqual([command, false]);
    expect(audit([bash("ls /tmp/*.py")]).valid).toBe(true);
  });

  test("still flags writes into read-only allowlisted locations", () => {
    const result = audit([
      bash("sed -i 's/a/b/' /usr/lib/python3.11/site-packages/x/y.py"),
    ]);
    expect(result.escapes).toHaveLength(1);
    expect(result.escapes[0].write).toBe(true);
  });

  test("follows relative cd chains upward out of the workspace", () => {
    const result = audit([bash("cd ../../.. && pwd && ls -la")]);
    expect(result.valid).toBe(false);
    expect(result.escapes).toEqual([
      expect.objectContaining({
        argument: "cd ../../..",
        resolvedPath: "c:/users/dev/appdata/local",
        write: false,
      }),
    ]);
    // A plain `cd ..` only reaches the run's private root (repo/ + tmp/).
    expect(audit([bash("cd .. && ls -la")]).escapes).toEqual([]);
    expect(
      audit([{ name: "read", arguments: { path: "../../../other/x.py" } }])
        .escapes[0].resolvedPath,
    ).toBe("c:/users/dev/appdata/local/other/x.py");
    // The OS temp dir itself is scratch space; only other runs' roots in it
    // are off limits.
    expect(
      audit([{ name: "read", arguments: { path: "../../notes.txt" } }]).escapes,
    ).toEqual([]);
  });

  test("classifies write-type escapes distinctly from reads", () => {
    const outside = "/c/Users/dev/source/repos/agent-context-card";
    const cases: Array<[string, boolean]> = [
      [`cd ${outside} && git clone https://github.com/x/y.git y`, true],
      [`cd ${outside}/old/run && git checkout -- .`, true],
      [`git -C ${outside} reset --hard`, true],
      [`sed -i 's/a/b/' ${outside}/f.py`, true],
      [`echo hi > ${outside}/f.txt`, true],
      [`echo hi >>${outside}/f.txt`, true],
      [`rm -rf ${outside}/build`, true],
      [`mv ${outside}/a.py b.py`, true],
      [`cp a.py ${outside}/b.py`, true],
      [`cd ${outside} && touch notes.md`, true],
      [`cat ${outside}/f.py`, false],
      [`cp ${outside}/f.py ./f.py`, false],
      [`cd ${outside} && git diff`, false],
      [`grep -rn W042 ${outside}/django`, false],
    ];
    for (const [command, write] of cases) {
      const result = audit([bash(command)]);
      expect(result.valid).toBe(false);
      expect([command, result.escapes.some((escape) => escape.write)]).toEqual([
        command,
        write,
      ]);
    }
    const tools = audit([
      { name: "edit", arguments: { path: `${outside}/src/a.ts` } },
      { name: "write", arguments: { path: "../../../x.txt" } },
      { name: "read", arguments: { path: `${outside}/src/a.ts` } },
    ]);
    expect(tools.escapes.map((escape) => [escape.tool, escape.write])).toEqual([
      ["edit", true],
      ["write", true],
      ["read", false],
    ]);
    expect(tools.writeEscapes).toBe(2);
  });

  test("reads paths embedded in heredoc scripts as read escapes", () => {
    const result = audit([
      bash(
        "cat > /tmp/t.py << 'PYEOF'\nimport sys\nsys.path.insert(0, '/c/Users/dev/source/repos/other')\nPYEOF\npython /tmp/t.py",
      ),
    ]);
    expect(result.escapes).toEqual([
      expect.objectContaining({
        resolvedPath: "c:/users/dev/source/repos/other",
        write: false,
      }),
    ]);
  });

  test("ignores non-path slashes and URLs but flags the home directory", () => {
    expect(
      audit([
        bash('grep -rn "/api/v1/" . | head -20'),
        bash("curl -s https://example.com/a/b && echo 3/4"),
        bash("python -c 'print(10 / 2)'"),
      ]).escapes,
    ).toEqual([]);
    expect(audit([bash("cd ~ && ls")]).escapes[0].resolvedPath).toBe(
      "c:/users/dev",
    );
  });

  test("a clean session produces zero escapes", () => {
    const session = lines([
      { type: "session", cwd: workspace },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "look around" },
            {
              type: "toolCall",
              id: "1",
              name: "bash",
              arguments: {
                command: "ls -la && grep -rn W042 --include=*.py .",
              },
            },
            {
              type: "toolCall",
              id: "2",
              name: "read",
              arguments: { path: "django/db/models/base.py" },
            },
          ],
        },
      },
      {
        type: "message",
        message: { role: "toolResult", content: "C:/Users/dev/elsewhere" },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "3",
              name: "edit",
              arguments: {
                path: "./django/db/models/base.py",
                oldText: "a",
                newText: "b",
              },
            },
            {
              type: "toolCall",
              id: "4",
              name: "bash",
              arguments: {
                command:
                  "python -m pytest tests/check_framework -x 2>&1 | tail -5",
              },
            },
          ],
        },
      },
    ]);
    const calls = sessionToolCalls(session);
    expect(calls.map((call) => call.name)).toEqual([
      "bash",
      "read",
      "edit",
      "bash",
    ]);
    expect(auditWorkspaceEscapes(calls, options)).toEqual({
      toolCallsAudited: 4,
      escapes: [],
      writeEscapes: 0,
      valid: true,
    });
  });

  test("honors a config allowlist for extra paths", () => {
    const command = "cat /etc/os-release";
    expect(audit([bash(command)]).valid).toBe(false);
    expect(
      auditWorkspaceEscapes([{ name: "bash", arguments: { command } }], {
        ...options,
        allow: ["^/etc/os-release$"],
      }).valid,
    ).toBe(true);
  });
});

describe("isolated workspace placement", () => {
  const repositoryRoot = path.resolve(import.meta.dir, "..");

  test("creates the run workspace outside the repository and output tree", async () => {
    const outputRoot = path.join(repositoryRoot, ".agent-context-card", "e");
    const isolated = await createIsolatedWorkspace({
      forbidden: [repositoryRoot, outputRoot],
    });
    try {
      for (const forbidden of [repositoryRoot, outputRoot]) {
        const relative = path.relative(forbidden, isolated.workspace);
        expect(relative.startsWith("..") || path.isAbsolute(relative)).toBe(
          true,
        );
      }
      expect(path.basename(isolated.root)).toMatch(/^acc-w-/);
      expect(path.dirname(isolated.workspace)).toBe(isolated.root);
      expect(path.basename(isolated.workspace)).toBe("repo");
      expect(existsSync(isolated.scratch)).toBe(true);
      // Workspace preparation copies or clones into it, so it starts absent.
      expect(existsSync(isolated.workspace)).toBe(false);
    } finally {
      await removeIsolatedWorkspace(isolated.root);
    }
    expect(existsSync(isolated.root)).toBe(false);
  });

  // Needs a user-owned Git base copy (created once by the harness; 372 MB);
  // skipped where there is none rather than copying it from a test.
  const gitBase =
    process.env.ACC_EVAL_GIT_BASE ??
    path.join(repositoryRoot, ".agent-context-card", "git-eval-base");
  test.skipIf(
    process.platform !== "win32" ||
      !existsSync(path.join(gitBase, "bin", "bash.exe")),
  )(
    "gives each run a Git Bash whose /tmp is its own tmp dir",
    async () => {
      const runs = [
        await createIsolatedWorkspace(),
        await createIsolatedWorkspace(),
      ];
      try {
        for (const isolated of runs) {
          const bash = await createIsolatedShell({
            root: isolated.root,
            base: gitBase,
          });
          // Same env shape as run.mjs gives the Pi child.
          const result = spawnSync(bash, ["-c", "cd /tmp && pwd -W"], {
            env: {
              ...process.env,
              TEMP: isolated.scratch,
              TMP: isolated.scratch,
              TMPDIR: isolated.scratch,
            },
            encoding: "utf8",
          });
          expect(path.resolve(result.stdout.trim())).toBe(
            path.resolve(isolated.scratch),
          );
        }
      } finally {
        for (const isolated of runs)
          await removeIsolatedWorkspace(isolated.root);
      }
    },
    60_000,
  );

  test("refuses a temp root inside a forbidden directory", async () => {
    await expect(
      createIsolatedWorkspace({
        tmpRoot: path.join(repositoryRoot, "tests"),
        forbidden: [repositoryRoot],
      }),
    ).rejects.toThrow(/overlaps/);
  });
});

describe("live write-escape monitor", () => {
  const root = path.resolve(path.sep, "runs", "acc-w-live");
  const workspace = path.join(root, "repo");
  const scratch = path.join(root, "tmp");
  const monitor = createLiveEscapeMonitor({
    workspace,
    runRoot: root,
    tempDirs: [scratch],
    posixTmp: scratch,
    home: path.resolve(path.sep, "home", "user"),
  });
  const start = (toolName: string, args: Record<string, unknown>) =>
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName,
      args,
    });

  test("flags a cp into the global site-packages as it starts", () => {
    const escape = monitor.observe(
      start("bash", {
        command:
          "cp lib/matplotlib/offsetbox.py /c/Users/u/AppData/Local/Python/pythoncore-3.14-64/Lib/site-packages/matplotlib/offsetbox.py",
      }),
    );
    expect(escape).toMatchObject({ tool: "bash", write: true });
    expect(escape?.resolvedPath).toContain("site-packages/matplotlib");
  });

  test("flags write tools outside the run root", () => {
    expect(
      monitor.observe(
        start("write", { path: "/c/Users/u/notes.txt", content: "x" }),
      )?.write,
    ).toBe(true);
  });

  test("ignores reads, writes inside the run, the private /tmp and other events", () => {
    expect(
      monitor.observe(
        start("bash", {
          command: "ls /c/Users/u/AppData/Local/Python/pythoncore-3.14-64",
        }),
      ),
    ).toBeUndefined();
    expect(
      monitor.observe(start("write", { path: "a.py", content: "x" })),
    ).toBeUndefined();
    expect(
      monitor.observe(start("bash", { command: "cd /tmp && git init demo" })),
    ).toBeUndefined();
    expect(
      monitor.observe(
        JSON.stringify({ type: "tool_execution_end", toolName: "bash" }),
      ),
    ).toBeUndefined();
    expect(monitor.observe("not json tool_execution_start")).toBeUndefined();
  });
});

describe("shared-environment integrity gate", () => {
  const record = (text: string) =>
    createHash("sha256").update(text).digest("base64url");

  function fakeSitePackages() {
    const root = mkdtempSync(path.join(os.tmpdir(), "acc-integrity-"));
    const sitePackages = path.join(root, "site-packages");
    mkdirSync(path.join(sitePackages, "pkg", "__pycache__"), {
      recursive: true,
    });
    mkdirSync(path.join(sitePackages, "pkg-1.0.dist-info"));
    writeFileSync(path.join(sitePackages, "pkg", "a.py"), "A = 1\n");
    writeFileSync(path.join(sitePackages, "pkg", "b, c.py"), "B = 2\n");
    writeFileSync(path.join(sitePackages, "pkg", "__pycache__", "a.pyc"), "x");
    writeFileSync(path.join(sitePackages, "extra.pth"), "pkg\n");
    writeFileSync(
      path.join(sitePackages, "pkg-1.0.dist-info", "RECORD"),
      [
        `pkg/a.py,sha256=${record("A = 1\n")},6`,
        `"pkg/b, c.py",sha256=${record("B = 2\n")},6`,
        // Console script outside the tree, absent here: skipped.
        `../../bin/pkg.exe,sha256=${record("exe")},3`,
        "pkg-1.0.dist-info/RECORD,,",
        "",
      ].join("\n"),
    );
    return { root, sitePackages, cacheDir: path.join(root, "cache") };
  }

  test("parses quoted RECORD rows", () => {
    expect(parseRecord('"a, b.py",sha256=xyz,3\nc.py,,\n')).toEqual([
      { path: "a, b.py", sha256: "xyz" },
      { path: "c.py", sha256: undefined },
    ]);
  });

  test("passes a pristine tree and re-hashes only changed fingerprints", async () => {
    const { root, sitePackages, cacheDir } = fakeSitePackages();
    try {
      const gate = createIntegrityGate({
        sitePackages: [sitePackages],
        cacheDir,
      });
      const first = await gate.check();
      expect(first.ok).toBe(true);
      expect(first.trees[0]).toMatchObject({ checked: 2, hashed: 2 });
      const second = await gate.check();
      expect(second.ok).toBe(true);
      expect(second.trees[0].hashed).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails closed on a file that already differs from RECORD", async () => {
    const { root, sitePackages, cacheDir } = fakeSitePackages();
    try {
      writeFileSync(path.join(sitePackages, "pkg", "a.py"), "A = 2022\n");
      const result = await createIntegrityGate({
        sitePackages: [sitePackages],
        cacheDir,
      }).check();
      expect(result.ok).toBe(false);
      expect(result.mismatches).toEqual([
        expect.objectContaining({
          file: path.join(sitePackages, "pkg", "a.py"),
          reason: "hash",
        }),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("catches overwrites, deletions and added files after a clean check", async () => {
    const { root, sitePackages, cacheDir } = fakeSitePackages();
    try {
      const gate = createIntegrityGate({
        sitePackages: [sitePackages],
        cacheDir,
      });
      expect((await gate.check()).ok).toBe(true);
      writeFileSync(path.join(sitePackages, "pkg", "a.py"), "A = 1 \n");
      rmSync(path.join(sitePackages, "pkg", "b, c.py"));
      writeFileSync(path.join(sitePackages, "pkg", "new.py"), "");
      writeFileSync(path.join(sitePackages, "pkg", "__pycache__", "n.pyc"), "");
      const result = await gate.check();
      expect(result.ok).toBe(false);
      expect(
        result.mismatches.map((mismatch) => [
          path.basename(mismatch.file),
          mismatch.reason,
        ]),
      ).toEqual([
        ["a.py", "hash"],
        ["b, c.py", "missing"],
        ["new.py", "added"],
      ]);
      // The added file stays a mismatch on later checks until removed.
      expect((await gate.check()).ok).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("treats a missing user site as empty and flags files created there later", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "acc-integrity-user-"));
    try {
      const userSite = path.join(root, "Python314", "site-packages");
      const gate = createIntegrityGate({
        sitePackages: [userSite],
        cacheDir: path.join(root, "cache"),
      });
      expect((await gate.check()).ok).toBe(true);
      mkdirSync(path.join(userSite, "evil"), { recursive: true });
      writeFileSync(path.join(userSite, "evil", "__init__.py"), "");
      const result = await gate.check();
      expect(result.ok).toBe(false);
      expect(result.mismatches[0]?.reason).toBe("added");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("checks a Git base against its install, including writes through hard links", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "acc-integrity-git-"));
    try {
      const install = path.join(root, "install");
      const base = path.join(root, "base");
      mkdirSync(path.join(install, "bin"), { recursive: true });
      writeFileSync(path.join(install, "bin", "bash.exe"), "bash");
      writeFileSync(path.join(install, "etc.conf"), "conf");
      cpSync(install, base, { recursive: true });
      const gate = createIntegrityGate({
        gitBase: base,
        gitInstall: install,
        cacheDir: path.join(root, "cache"),
      });
      expect((await gate.check()).ok).toBe(true);
      const runCopy = path.join(root, "run-git.conf");
      linkSync(path.join(base, "etc.conf"), runCopy);
      writeFileSync(runCopy, "changed by an agent");
      const result = await gate.check();
      expect(result.ok).toBe(false);
      expect(result.mismatches[0]).toMatchObject({
        file: path.join(base, "etc.conf"),
        reason: "hash",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses to build a Git base manifest when the base already differs", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "acc-integrity-git-"));
    try {
      const install = path.join(root, "install");
      const base = path.join(root, "base");
      mkdirSync(install);
      mkdirSync(base);
      writeFileSync(path.join(install, "a"), "1");
      writeFileSync(path.join(base, "a"), "2");
      await expect(
        createIntegrityGate({
          gitBase: base,
          gitInstall: install,
          cacheDir: path.join(root, "cache"),
        }).check(),
      ).rejects.toThrow(/differs from/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
