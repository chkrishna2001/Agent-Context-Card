import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  access,
  cp,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  aggregateTurns,
  analyzeSession,
  auditWorkspaceEscapes,
  createLiveEscapeMonitor,
  sessionToolCalls,
  analyzeTrace,
  checkContextWindowConfig,
  serverContextSize,
  zeroHotEvidenceAssertion,
  percentChange,
  summarizeAudits,
  summarizeRepeatedRuns,
} from "./metrics.mjs";
import { createIntegrityGate, pythonSitePackages } from "./integrity.mjs";
import {
  createIsolatedShell,
  createIsolatedWorkspace,
  defaultGitInstall,
  ensureGitBase,
  removeIsolatedWorkspace,
} from "./workspace.mjs";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "..", "..");

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (!argument.startsWith("--")) continue;
    const key = argument.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      result[key] = next;
      index++;
    } else {
      result[key] = true;
    }
  }
  return result;
}

function safeName(value) {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

// A single pathological tool call (e.g. a model-issued shell command with a
// malformed heredoc that never terminates) can stream output for the whole
// turn timeout. Unconditionally accumulating that in a JS string eventually
// exceeds V8's max string length and crashes the harness itself rather than
// just failing the one turn. Cap the in-memory copy far below that; the full
// raw stream still reaches disk via stdoutStream/stderrStream regardless.
const MAX_BUFFERED_OUTPUT_BYTES = 50 * 1024 * 1024;

async function runProcess(command, args, options = {}) {
  const started = performance.now();
  return await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: options.shell ?? false,
      windowsHide: true,
    });
    child.stdin?.end();
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stdoutCapped = false;
    // options.onStdoutLine(line) returning a value kills the process; the
    // value is reported as `aborted` (used for live write-escape kills).
    let aborted;
    let pendingLine = "";
    let timedOut = false;
    let settled = false;
    let forcedResolutionTimer;
    const stdoutStream = options.stdoutFile
      ? createWriteStream(options.stdoutFile)
      : undefined;
    const stderrStream = options.stderrFile
      ? createWriteStream(options.stderrFile)
      : undefined;
    const killChild = () => {
      if (process.platform === "win32" && child.pid) {
        const killer = spawn(
          "taskkill",
          ["/pid", String(child.pid), "/T", "/F"],
          { windowsHide: true },
        );
        killer.stdin?.end();
      } else {
        child.kill("SIGKILL");
      }
    };
    child.stdout?.on("data", (chunk) => {
      stdoutStream?.write(chunk);
      if (stdoutCapped) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_BUFFERED_OUTPUT_BYTES) {
        stdoutCapped = true;
        stdout +=
          "\n[... stdout truncated: exceeded buffered output cap, process killed ...]\n";
        killChild();
        return;
      }
      const text = chunk.toString();
      stdout += text;
      if (options.onStdoutLine && aborted === undefined) {
        const parts = (pendingLine + text).split("\n");
        pendingLine = parts.pop() ?? "";
        for (const line of parts) {
          const reason = options.onStdoutLine(line);
          if (reason !== undefined) {
            aborted = reason;
            killChild();
            break;
          }
        }
      }
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
      stderrStream?.write(chunk);
    });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forcedResolutionTimer) clearTimeout(forcedResolutionTimer);
      stdoutStream?.end();
      stderrStream?.end();
      resolve(result);
    };
    const timer = setTimeout(
      () => {
        timedOut = true;
        killChild();
        forcedResolutionTimer = setTimeout(
          () =>
            finish({
              exitCode: -1,
              signal: "timeout",
              stdout,
              stderr,
              durationMs: performance.now() - started,
              timedOut,
              aborted,
            }),
          10_000,
        );
      },
      options.timeoutMs ?? 15 * 60 * 1_000,
    );
    child.on("error", (error) => {
      finish({
        exitCode: -1,
        stdout,
        stderr: `${stderr}\n${String(error)}`.trim(),
        durationMs: performance.now() - started,
        timedOut,
        aborted,
      });
    });
    child.on("close", (code, signal) => {
      finish({
        exitCode: stdoutCapped || aborted !== undefined ? -1 : (code ?? -1),
        signal: stdoutCapped
          ? "stdout-cap"
          : aborted !== undefined
            ? "write-escape"
            : signal,
        stdout,
        stderr,
        durationMs: performance.now() - started,
        timedOut,
        aborted,
      });
    });
  });
}

async function filesBelow(directory, suffix) {
  const found = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await filesBelow(full, suffix)));
    else if (!suffix || entry.name.endsWith(suffix)) found.push(full);
  }
  return found;
}

async function workspaceSnapshot(directory) {
  const files = await filesBelow(directory);
  const result = {};
  for (const file of files) {
    const relative = path.relative(directory, file).replaceAll("\\", "/");
    if (
      relative.startsWith(".git/") ||
      relative.startsWith(".agent-context-card/") ||
      relative.startsWith("node_modules/")
    )
      continue;
    const data = await readFile(file);
    result[relative] = {
      bytes: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    };
  }
  return result;
}

// A model running bash commands on Windows sometimes writes to a path that
// is a reserved device name there (nul, con, prn, aux, com1-9, lpt1-9) -
// e.g. `2>nul` is valid Windows CMD syntax to discard stderr, but under the
// bash-compatible shell this harness's tools run through, "nul" isn't
// special-cased as a null device, so it just creates a literal file called
// "nul". `git add --intent-to-add --all` then fails outright on that one
// invalid path - not skips it, fails the whole add - which previously threw
// away the entire patch, including any real, correct changes elsewhere in
// the workspace. Retry excluding whichever reserved names git rejected,
// rather than losing everything over one junk file.
const WINDOWS_RESERVED_NAMES = [
  "nul",
  "con",
  "prn",
  "aux",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
];

async function captureGitPatch(workspace) {
  const exclude = [];
  let intent;
  for (
    let attempt = 0;
    attempt < WINDOWS_RESERVED_NAMES.length + 1;
    attempt++
  ) {
    intent = await runProcess(
      "git",
      [
        "add",
        "--intent-to-add",
        "--all",
        "--",
        ".",
        ...exclude.map((name) => `:(exclude)${name}`),
        ...exclude.map((name) => `:(exclude)**/${name}`),
      ],
      {
        cwd: workspace,
        timeoutMs: 30_000,
      },
    );
    if (intent.exitCode === 0) break;
    const rejected = WINDOWS_RESERVED_NAMES.find(
      (name) =>
        !exclude.includes(name) &&
        intent.stderr.includes(`invalid path '${name}'`),
    );
    if (!rejected) break;
    exclude.push(rejected);
  }
  if (intent.exitCode !== 0)
    return {
      text: "",
      bytes: 0,
      sha256: undefined,
      error: intent.stderr || "git add --intent-to-add failed",
    };
  const diff = await runProcess(
    "git",
    [
      "diff",
      "--binary",
      "--no-ext-diff",
      "HEAD",
      "--",
      ".",
      ":(exclude).agent-context-card/**",
      ...exclude.map((name) => `:(exclude)${name}`),
      ...exclude.map((name) => `:(exclude)**/${name}`),
    ],
    {
      cwd: workspace,
      timeoutMs: 30_000,
    },
  );
  if (diff.exitCode !== 0)
    return {
      text: "",
      bytes: 0,
      sha256: undefined,
      error: diff.stderr || "git diff failed",
    };
  return {
    text: diff.stdout,
    bytes: Buffer.byteLength(diff.stdout),
    sha256: createHash("sha256").update(diff.stdout).digest("hex"),
  };
}

function compareSnapshots(before, after) {
  const beforeNames = new Set(Object.keys(before));
  const afterNames = new Set(Object.keys(after));
  return {
    added: [...afterNames].filter((name) => !beforeNames.has(name)).sort(),
    deleted: [...beforeNames].filter((name) => !afterNames.has(name)).sort(),
    changed: [...afterNames]
      .filter(
        (name) =>
          beforeNames.has(name) && before[name].sha256 !== after[name].sha256,
      )
      .sort(),
  };
}

async function prepareWorkspace(spec, destination) {
  if (spec.type === "copy") {
    const source = path.resolve(repositoryRoot, spec.source);
    await cp(source, destination, { recursive: true, errorOnExist: true });
    // Without a repo of its own here, any git command the model runs
    // (git diff, git status, git log) searches upward from an empty
    // directory and finds this project's own real .git - silently
    // operating on this repo's working tree instead of the fixture. Traced
    // live: a plain `git diff` during a "review" turn injected 51K
    // characters of this repo's own unrelated uncommitted changes into the
    // model's context, on both variants equally, none of it about the
    // fixture at all. Committer identity is passed via env rather than
    // relying on global git config being set on whatever machine runs this.
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "agent-context-card-eval",
      GIT_AUTHOR_EMAIL: "eval@agent-context-card.invalid",
      GIT_COMMITTER_NAME: "agent-context-card-eval",
      GIT_COMMITTER_EMAIL: "eval@agent-context-card.invalid",
    };
    const gitStepTimeoutMs = 30_000;
    for (const args of [
      ["init", "--quiet", "--initial-branch=main"],
      ["add", "-A"],
      ["commit", "--quiet", "--no-verify", "-m", "Initial fixture snapshot"],
    ]) {
      const result = await runProcess("git", args, {
        cwd: destination,
        env: gitEnv,
        timeoutMs: gitStepTimeoutMs,
      });
      if (result.exitCode !== 0)
        throw new Error(
          `git ${args[0]} failed while isolating copied workspace: ${result.stderr}`,
        );
    }
    return;
  }
  if (spec.type === "git") {
    let source = spec.source;
    if (spec.cache) {
      const cache = path.resolve(repositoryRoot, spec.cache);
      try {
        await access(cache);
      } catch {
        await mkdir(path.dirname(cache), { recursive: true });
        const mirror = await runProcess(
          "git",
          ["clone", "--mirror", spec.source, cache],
          { cwd: repositoryRoot, timeoutMs: spec.timeoutMs },
        );
        if (mirror.exitCode !== 0)
          throw new Error(`git mirror clone failed: ${mirror.stderr}`);
      }
      source = cache;
    }
    const clone = await runProcess(
      "git",
      ["clone", "--no-hardlinks", source, destination],
      { cwd: repositoryRoot, timeoutMs: spec.timeoutMs },
    );
    if (clone.exitCode !== 0)
      throw new Error(`git clone failed: ${clone.stderr}`);
    if (spec.commit) {
      const checkout = await runProcess(
        "git",
        ["checkout", "--detach", spec.commit],
        {
          cwd: destination,
        },
      );
      if (checkout.exitCode !== 0)
        throw new Error(`git checkout failed: ${checkout.stderr}`);
    }
    return;
  }
  throw new Error(`Unsupported workspace type: ${spec.type}`);
}

async function readTaskSnapshots(workspace) {
  const directory = path.join(workspace, ".agent-context-card", "tasks");
  const snapshots = [];
  for (const file of await filesBelow(directory, ".json")) {
    try {
      snapshots.push({ file, data: JSON.parse(await readFile(file, "utf8")) });
    } catch (error) {
      snapshots.push({ file, error: String(error) });
    }
  }
  return snapshots;
}

function continuityAssertions(
  expectation,
  sessions,
  snapshots,
  expectedPlanProjectionMode,
  expectedPlanPhaseFramingMode,
  previousMutations,
) {
  const assertions = [];
  if (!expectation) return assertions;
  const projections = sessions.flatMap((session) => session.projections);
  const taskState = sessions.flatMap((session) => session.taskState);
  const firstProjection = projections[0];
  const taskSnapshot = snapshots.find(
    (snapshot) => snapshot.data?.taskId === expectation.taskId,
  );
  const add = (name, pass, detail) => assertions.push({ name, pass, detail });

  if (expectedPlanProjectionMode)
    add(
      `plan projection mode ${expectedPlanProjectionMode}`,
      projections.length > 0 &&
        projections.every(
          (audit) =>
            audit?.continuity?.planProjectionMode ===
            expectedPlanProjectionMode,
        ),
      JSON.stringify(projections.map((audit) => audit?.continuity)),
    );
  if (expectedPlanPhaseFramingMode)
    add(
      `plan phase framing mode ${expectedPlanPhaseFramingMode}`,
      projections.length > 0 &&
        projections.every(
          (audit) =>
            audit?.continuity?.planPhaseFramingMode ===
            expectedPlanPhaseFramingMode,
        ),
      JSON.stringify(projections.map((audit) => audit?.continuity)),
    );
  if (expectation.taskId)
    add(
      "task ID projected",
      projections.some(
        (audit) => audit?.continuity?.taskId === expectation.taskId,
      ),
      expectation.taskId,
    );
  if (expectation.resume !== undefined)
    add(
      expectation.resume ? "snapshot resumed" : "snapshot not resumed",
      taskState.some(
        (audit) => audit.operation === "load" && audit.status === "success",
      ) === expectation.resume,
      JSON.stringify(taskState),
    );
  if (expectation.zeroHotEvidence)
    assertions.push(
      zeroHotEvidenceAssertion(firstProjection?.hotEvidence, previousMutations),
    );
  if (expectation.planRevision !== undefined)
    add(
      `plan revision ${expectation.planRevision}`,
      projections.some(
        (audit) => audit?.continuity?.planRevision === expectation.planRevision,
      ),
      JSON.stringify(projections.map((audit) => audit?.continuity)),
    );
  if (expectation.planPhaseFramingState)
    add(
      `plan phase framing ${expectation.planPhaseFramingState}`,
      projections.length > 0 &&
        projections.every(
          (audit) =>
            audit?.continuity?.planPhaseFramingState ===
            expectation.planPhaseFramingState,
        ),
      JSON.stringify(projections.map((audit) => audit?.continuity)),
    );
  if (expectation.noPlan)
    add(
      "no prior plan inherited",
      projections.every((audit) => !audit?.continuity?.planRevision),
      JSON.stringify(projections.map((audit) => audit?.continuity)),
    );
  if (expectation.snapshotPlanContains)
    add(
      "snapshot contains exact plan marker",
      taskSnapshot?.data?.plan?.content?.includes(
        expectation.snapshotPlanContains,
      ) === true ||
        taskSnapshot?.data?.candidate?.content?.includes(
          expectation.snapshotPlanContains,
        ) === true,
      taskSnapshot?.data?.plan?.content ??
        taskSnapshot?.data?.candidate?.content,
    );
  return assertions;
}

async function validateWorkspace(workspace, validations = [], assertions = []) {
  const commands = [];
  for (const validation of validations) {
    const result = await runProcess(validation.command, [], {
      cwd: workspace,
      shell: true,
      timeoutMs: validation.timeoutMs,
      env: process.env,
    });
    commands.push({
      ...validation,
      ...result,
      pass: result.exitCode === (validation.expectedExitCode ?? 0),
    });
  }
  const files = [];
  for (const assertion of assertions) {
    const target = path.join(workspace, assertion.path);
    let text;
    try {
      text = await readFile(target, "utf8");
    } catch {
      text = undefined;
    }
    const pass =
      (assertion.exists === undefined ||
        assertion.exists === (text !== undefined)) &&
      (!assertion.contains || text?.includes(assertion.contains)) &&
      (!assertion.notContains || !text?.includes(assertion.notContains));
    files.push({ ...assertion, pass, observedBytes: text?.length });
  }
  return {
    commands,
    files,
    pass:
      commands.every((item) => item.pass) && files.every((item) => item.pass),
  };
}

function formatDistribution(value, suffix = "") {
  if (!value || value.count === 0) return "n/a";
  const format = (number) => `${Number(number.toFixed(1))}${suffix}`;
  return `${format(value.median)} (${format(value.min)} to ${format(value.max)})`;
}

async function verifyServerContext(check, contextWindow) {
  if (!check) return undefined;
  if (contextWindow === undefined)
    throw new Error("serverContextCheck requires contextWindow");
  const url = `${check.url.replace(/\/$/, "")}/props`;
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(
      `Server context check failed: ${url} -> ${response.status}`,
    );
  const actual = serverContextSize(await response.json());
  if (actual !== contextWindow)
    throw new Error(
      `Server context ${String(actual)} at ${url} does not match contextWindow ${contextWindow}`,
    );
  return { url, nCtx: actual, checkedAt: new Date().toISOString() };
}

function validLabel(run) {
  if (run.valid === undefined) return "unaudited";
  if (run.valid) return "yes";
  if (run.haltReason === "global-env-modified")
    return "NO (global env changed)";
  if (run.haltReason === "write-escape") return "NO (live write escape)";
  return run.isolation?.writeEscapes ? "NO (write escape)" : "NO (escape)";
}

function markdownCell(text) {
  return `\`${String(text).replaceAll("|", "\\|").replaceAll("`", "'")}\``;
}

// Audits every tool call in the run's Pi session files for paths outside the
// isolated workspace (metrics.mjs auditWorkspaceEscapes).
function escapeAuditOptions(isolated, allow, posixTmp) {
  return {
    workspace: isolated.workspace,
    runRoot: isolated.root,
    tempDirs: [isolated.scratch],
    posixTmp,
    home: os.homedir(),
    allow: Array.isArray(allow) ? allow : [],
  };
}

async function auditRunIsolation(sessionDirectory, isolated, allow) {
  const calls = [];
  for (const file of await filesBelow(sessionDirectory, ".jsonl"))
    calls.push(...sessionToolCalls(await readFile(file, "utf8")));
  // Git-bash maps /tmp to the Windows user temp dir. Kept as it was when the
  // 2026-11-29 campaign started, even with the private shell (whose /tmp is
  // the run's tmp/), so the post-run audit stays comparable across runs.
  return auditWorkspaceEscapes(
    calls,
    escapeAuditOptions(
      isolated,
      allow,
      process.platform === "win32" ? isolated.tmpRoot : undefined,
    ),
  );
}

// run.mjs exits with this code when it refuses to start (integrity gate) or
// stops early (live write escape, integrity mismatch after a run);
// run-campaign.mjs stops the whole campaign on it.
const HALT_EXIT_CODE = 3;

function markdownReport(report) {
  const lines = [
    `# ${report.name}`,
    "",
    `Generated: ${report.generatedAt}`,
    "",
    "| Variant | Correct | Valid | Requests | Provider input | Output | Cache read | Cache write | Cost | Tools | Tool errors | Provider errors | Raw repeats | Same-state repeats | Duration |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const run of report.runs) {
    const metric = run.aggregate;
    lines.push(
      `| ${run.name} | ${run.correct === undefined ? "ungraded" : run.correct ? "yes" : "no"} | ${validLabel(run)} | ${metric.providerRequests} | ${metric.usage.providerInput} | ${metric.usage.output} | ${metric.usage.cacheRead} | ${metric.usage.cacheWrite} | $${metric.usage.cost.total.toFixed(6)} | ${metric.toolCalls} | ${metric.toolErrors} | ${metric.providerErrors} | ${metric.duplicateToolCalls} | ${metric.sameStateDuplicateToolCalls} | ${(metric.durationMs / 1000).toFixed(2)}s |`,
    );
  }
  lines.push(
    "",
    "## Workspace isolation",
    "",
    `Invalid runs: ${report.invalidRuns ?? "unaudited"}. A run is invalid when any tool call touched a non-allowlisted path outside its workspace, or when a halt guard fired.`,
    "",
    `Integrity gate: ${report.integrityGate ? "on" : "OFF"}.${
      report.halted
        ? ` HALTED after ${report.halted.run}: ${report.halted.reason}.`
        : ""
    }`,
  );
  for (const run of report.runs) {
    if (!run.escapes?.length) continue;
    lines.push(
      "",
      `### ${run.name}: ${run.escapes.length} escape(s), ${run.isolation?.writeEscapes ?? 0} write(s)`,
      "",
      `Workspace: \`${run.workspace}\``,
      "",
      "| Tool | Write | Resolved path | Argument |",
      "| --- | --- | --- | --- |",
    );
    for (const escape of run.escapes.slice(0, 50))
      lines.push(
        `| ${escape.tool} | ${escape.write ? "**WRITE**" : "read"} | \`${escape.resolvedPath}\` | ${markdownCell(escape.argument)} |`,
      );
    if (run.escapes.length > 50)
      lines.push(`| … | | ${run.escapes.length - 50} more in run.json | |`);
  }
  if (report.contextWindow !== undefined) {
    lines.push(
      "",
      "## Context window",
      "",
      `Configured window: ${report.contextWindow} tokens. Server check: ${report.serverContext ? `n_ctx ${report.serverContext.nCtx} at ${report.serverContext.url}` : "not performed"}.`,
      "",
      "| Variant | Max request input | Compactions | By reason | Failed compactions | Requests >= 90% of window |",
      "| --- | ---: | ---: | --- | ---: | ---: |",
    );
    for (const run of report.runs) {
      const metric = run.aggregate;
      const reasons =
        Object.entries(metric.compactionReasons ?? {})
          .map(([reason, count]) => `${reason} ${count}`)
          .join(", ") || "—";
      lines.push(
        `| ${run.name} | ${metric.maxRequestProviderInput} | ${metric.compactions} | ${reasons} | ${metric.compactionFailures} | ${metric.nearWindowRequests} |`,
      );
    }
  }
  lines.push("", "## Per-turn metrics", "");
  for (const run of report.runs) {
    lines.push(
      `### ${run.name}`,
      "",
      "| Turn | Requests | Provider input | Output | Tools | Tool errors | Provider errors | Duration | Card chars | Projected tokens | Hot evidence | Plan rev. | Plan mode | Plan state | Framing mode | Framing state |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- |",
    );
    for (const turn of run.turns)
      lines.push(
        `| ${turn.name} | ${turn.trace.providerRequests} | ${turn.trace.usage.providerInput} | ${turn.trace.usage.output} | ${turn.trace.toolCalls} | ${turn.trace.toolErrors} | ${turn.trace.providerErrors} | ${(turn.trace.durationMs / 1000).toFixed(2)}s | ${turn.audit.maxCardChars || "—"} | ${turn.audit.maxEstimatedProjectedTokens || "—"} | ${turn.audit.maxHotEvidence || 0} | ${turn.audit.planRevisions.join(", ") || "—"} | ${turn.audit.planProjectionModes.join(", ") || "—"} | ${turn.audit.planProjectionStates.join(", ") || "—"} | ${turn.audit.planPhaseFramingModes.join(", ") || "—"} | ${turn.audit.planPhaseFramingStates.join(", ") || "—"} |`,
      );
    lines.push("");
  }
  if (report.repeatSummary) {
    lines.push("", "## Repeated-run distributions", "");
    for (const [variant, summary] of Object.entries(
      report.repeatSummary.variants,
    ))
      lines.push(
        `- ${variant}: ${summary.correctness.passed}/${summary.runs} correct`,
      );
    lines.push(
      "",
      "Medians are followed by the observed minimum-to-maximum range.",
      "",
      `| Metric | ${report.repeatSummary.comparison.baseline} | ${report.repeatSummary.comparison.candidate} | Paired candidate change |`,
      "| --- | ---: | ---: | ---: |",
    );
    const labels = {
      providerInputTokens: "Provider input tokens",
      totalTokens: "Total tokens",
      outputTokens: "Output tokens",
      reasoningTokens: "Reasoning tokens",
      cacheReadTokens: "Cache-read tokens",
      providerRequests: "Provider requests",
      toolCalls: "Tool calls",
      toolErrors: "Tool errors",
      rawRepeatedSignatures: "Raw repeated signatures",
      sameStateRepeatedSignatures: "Same-state repeated signatures",
      durationMs: "Duration (ms)",
    };
    for (const [name, label] of Object.entries(labels))
      lines.push(
        `| ${label} | ${formatDistribution(report.repeatSummary.variants[report.repeatSummary.comparison.baseline]?.metrics[name])} | ${formatDistribution(report.repeatSummary.variants[report.repeatSummary.comparison.candidate]?.metrics[name])} | ${formatDistribution(report.repeatSummary.pairedChanges[name], "%")} |`,
      );
    lines.push("");
  }
  if (report.comparison) {
    lines.push("", "## Candidate change from reference", "");
    for (const [name, value] of Object.entries(report.comparison))
      lines.push(
        `- ${name}: ${value === undefined ? "n/a" : `${value.toFixed(1)}%`}`,
      );
  }
  lines.push("", "## Assertions", "");
  for (const run of report.runs) {
    lines.push(`### ${run.name}`, "");
    for (const turn of run.turns)
      for (const assertion of turn.assertions)
        lines.push(
          `- ${assertion.pass ? "PASS" : "FAIL"}: turn ${turn.index + 1} — ${assertion.name}`,
        );
    for (const command of run.validation.commands)
      lines.push(
        `- ${command.pass ? "PASS" : "FAIL"}: validation \`${command.command}\``,
      );
    for (const file of run.validation.files)
      lines.push(
        `- ${file.pass ? "PASS" : "FAIL"}: file assertion \`${file.path}\``,
      );
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.config)
    throw new Error(
      "Usage: node scripts/evaluation/run.mjs --config <file> [--model provider/model] [--thinking level] [--output <dir>] [--repeats n] [--variant name] [--repeat-start n] [--remove-workspace]",
    );
  const configPath = path.resolve(process.cwd(), args.config);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const model = args.model ?? config.model;
  if (!model) throw new Error("A model is required in config or --model");
  const thinking = args.thinking ?? config.thinking ?? "off";
  if (
    !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
      thinking,
    )
  )
    throw new Error(`Unsupported thinking level: ${String(thinking)}`);
  if (!Array.isArray(config.turns) || config.turns.length === 0)
    throw new Error("Config must contain at least one turn");
  const contextWindow = checkContextWindowConfig(config, model);
  const serverContext = await verifyServerContext(
    config.serverContextCheck,
    contextWindow,
  );

  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const shortName = safeName(config.name).slice(0, 16);
  const outputRoot = path.resolve(
    process.cwd(),
    args.output ??
      path.join(".agent-context-card", "e", `${stamp}-${shortName}`),
  );
  await mkdir(outputRoot, { recursive: true });

  // Integrity gate (integrity.mjs): the global Python site-packages and the
  // Git base must match their reference hashes before any run starts (fail
  // closed) and after every run. `--integrity-gate off` disables it and is
  // recorded in the report.
  const gitBase =
    process.env.ACC_EVAL_GIT_BASE ??
    path.join(repositoryRoot, ".agent-context-card", "git-eval-base");
  const privateShell = process.platform === "win32";
  const integrityEnabled = String(args["integrity-gate"] ?? "on") !== "off";
  let integrityGate;
  if (integrityEnabled) {
    if (privateShell) await ensureGitBase({ base: gitBase });
    integrityGate = createIntegrityGate({
      sitePackages: pythonSitePackages(process.env.ACC_EVAL_PYTHON ?? "python"),
      gitBase: privateShell ? gitBase : undefined,
      gitInstall: defaultGitInstall(),
      cacheDir: path.join(repositoryRoot, ".agent-context-card", "integrity"),
    });
    const initial = await integrityGate.check();
    console.log(
      `Integrity gate: ${initial.ok ? "ok" : "MISMATCH"} (${initial.trees.map((tree) => `${tree.root}: ${tree.checked} files, ${tree.hashed} hashed`).join("; ")}; ${(initial.durationMs / 1000).toFixed(1)}s)`,
    );
    if (!initial.ok) {
      await writeFile(
        path.join(outputRoot, "integrity-refused.json"),
        `${JSON.stringify({ checkedAt: new Date().toISOString(), ...initial }, null, 2)}\n`,
      );
      console.error(
        `REFUSING TO START: ${initial.mismatches.length} file(s) in shared trees differ from their reference hashes, e.g.\n${initial.mismatches
          .slice(0, 10)
          .map((mismatch) => `  ${mismatch.reason}: ${mismatch.file}`)
          .join(
            "\n",
          )}\nRepair them (see integrity-refused.json) before running.`,
      );
      process.exitCode = HALT_EXIT_CODE;
      return;
    }
  } else
    console.warn(
      "Integrity gate OFF: shared Python/Git trees are not checked for this invocation.",
    );
  let halted;
  const configuredVariants = config.variants ?? [
    { name: "baseline", extension: false, sessionMode: "fresh" },
    { name: "card", extension: true, sessionMode: "fresh" },
  ];
  const variants = args.variant
    ? configuredVariants.filter((variant) => variant.name === args.variant)
    : configuredVariants;
  if (variants.length === 0)
    throw new Error(`Unknown variant: ${String(args.variant)}`);
  const repeats = Number(args.repeats ?? config.repeats ?? 1);
  const repeatStart = Number(args["repeat-start"] ?? 1);
  if (!Number.isInteger(repeats) || repeats < 1)
    throw new Error("Repeats must be a positive integer");
  if (!Number.isInteger(repeatStart) || repeatStart < 1)
    throw new Error("Repeat start must be a positive integer");
  const piCli = path.resolve(
    repositoryRoot,
    config.piCli ?? "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
  );
  const extensionPath = path.resolve(
    repositoryRoot,
    config.extension ?? "index.ts",
  );
  const removeWorkspace = Boolean(
    args["remove-workspace"] ?? config.removeWorkspace,
  );
  const runs = [];

  runLoop: for (const [variantIndex, variant] of variants.entries()) {
    for (let offset = 0; offset < repeats; offset++) {
      const repeat = repeatStart + offset;
      const name =
        repeats > 1 || repeatStart > 1
          ? `${variant.name}-r${repeat}`
          : variant.name;
      const variantRoot = path.join(
        outputRoot,
        `r${variantIndex + 1}-${repeat}`,
      );
      // The agent's workspace lives in a fresh temp root outside the
      // repository and this output tree (see workspace.mjs); traces,
      // sessions, the agent dir and reports stay under variantRoot.
      const isolated = await createIsolatedWorkspace({
        forbidden: [repositoryRoot, outputRoot],
      });
      const workspace = isolated.workspace;
      const sessionDirectory = path.join(variantRoot, "s");
      const agentDirectory =
        config.isolateAgentDirectory || config.agentFiles
          ? path.join(variantRoot, "a")
          : undefined;
      const traceDirectory = path.join(variantRoot, "t");
      await mkdir(traceDirectory, { recursive: true });
      await mkdir(sessionDirectory, { recursive: true });
      if (agentDirectory) await mkdir(agentDirectory, { recursive: true });
      const agentFiles = { ...config.agentFiles };
      // Give Pi a private Git Bash whose /tmp is this run's tmp/ (see
      // createIsolatedShell). Needs the isolated agent dir for shellPath.
      const runHasPrivateShell = privateShell && Boolean(agentDirectory);
      if (runHasPrivateShell)
        agentFiles["settings.json"] = {
          ...agentFiles["settings.json"],
          shellPath: await createIsolatedShell({
            root: isolated.root,
            base: gitBase,
          }),
        };
      else if (process.platform === "win32")
        console.warn(
          "No isolated agent dir: Git Bash /tmp is the shared user %TEMP% for this run",
        );
      for (const [file, content] of Object.entries(agentFiles))
        await writeFile(
          path.join(agentDirectory, file),
          `${JSON.stringify(content, null, 2)}
`,
        );
      await prepareWorkspace(config.workspace, workspace);
      const before = await workspaceSnapshot(workspace);
      const turns = [];
      const sessionOffsets = new Map();
      let continuedSessionFile;
      // Live write-escape monitor: the post-run audit's classifier applied
      // to each tool call as it starts. Unlike the post-run audit, `/tmp`
      // maps to where it really is: the run's own tmp/ under a private shell.
      const liveMonitor = createLiveEscapeMonitor(
        escapeAuditOptions(
          isolated,
          config.escapeAllowlist,
          process.platform !== "win32"
            ? undefined
            : runHasPrivateShell
              ? isolated.scratch
              : isolated.tmpRoot,
        ),
      );
      let liveEscape;

      for (let index = 0; index < config.turns.length; index++) {
        const turn = config.turns[index];
        const stem = `${String(index + 1).padStart(2, "0")}-${safeName(turn.name ?? `turn-${index + 1}`)}`;
        const stdoutFile = path.join(traceDirectory, `${stem}.jsonl`);
        const stderrFile = path.join(traceDirectory, `${stem}.stderr.log`);
        const cliArgs = [
          piCli,
          "--mode",
          "json",
          "--print",
          "--session-dir",
          sessionDirectory,
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--approve",
          "--model",
          model,
          "--thinking",
          thinking,
        ];
        if (variant.sessionMode === "continue" && continuedSessionFile)
          cliArgs.push("--session", continuedSessionFile);
        if (config.offlineStartup !== false) cliArgs.push("--offline");
        if (config.noContextFiles) cliArgs.push("--no-context-files");
        // `extension: true` loads the card; `extensionPath` loads a comparison
        // arm instead, which gets no card continuity assertions.
        if (variant.extensionPath)
          cliArgs.push(
            "--extension",
            path.resolve(repositoryRoot, variant.extensionPath),
          );
        else if (variant.extension) cliArgs.push("--extension", extensionPath);
        if (variant.extensionFlags)
          for (const [flag, value] of Object.entries(variant.extensionFlags))
            cliArgs.push(`--${flag}`, String(value));
        if (Array.isArray(config.tools))
          cliArgs.push("--tools", config.tools.join(","));
        cliArgs.push(turn.prompt);
        const childEnvironment = {
          ...process.env,
          PI_TELEMETRY: "0",
          // Scratch files (Python tempfile, mktemp, Node os.tmpdir) go to
          // this run's private tmp dir rather than the shared OS temp.
          TEMP: isolated.scratch,
          TMP: isolated.scratch,
          TMPDIR: isolated.scratch,
          // SessionCardStore defaults to ~/.agent-context-card/cards - the
          // real, shared, global profile directory - unless redirected.
          // Without this, every eval run's card snapshots were landing
          // there instead of anywhere this harness looks, commingled
          // across runs, while readTaskSnapshots() below always read an
          // empty, never-populated workspace-local directory: snapshot-
          // dependent assertions (snapshotPlanContains) could never pass,
          // for any config, regardless of model or session mode.
          AGENT_CONTEXT_CARD_TEST_CARDS_DIR: path.join(
            workspace,
            ".agent-context-card",
            "tasks",
          ),
        };
        if (agentDirectory)
          childEnvironment.PI_CODING_AGENT_DIR = agentDirectory;
        const result = await runProcess(process.execPath, cliArgs, {
          cwd: workspace,
          timeoutMs: turn.timeoutMs ?? config.timeoutMs,
          env: childEnvironment,
          stdoutFile,
          stderrFile,
          onStdoutLine: (line) => liveMonitor.observe(line),
        });
        if (result.aborted) liveEscape = { turn: index, ...result.aborted };
        // stdoutStream already wrote the full raw output progressively;
        // only re-write it here in the normal case. When output was capped
        // mid-stream, result.stdout is the truncated in-memory copy - the
        // on-disk file (already complete up to the cap point) must not be
        // clobbered with it.
        if (result.signal !== "stdout-cap")
          await writeFile(stdoutFile, result.stdout);
        await writeFile(stderrFile, result.stderr);
        const sessionPaths = await filesBelow(sessionDirectory, ".jsonl");
        if (variant.sessionMode === "continue" && !continuedSessionFile)
          continuedSessionFile = sessionPaths[0];
        const sessions = [];
        for (const file of sessionPaths) {
          const data = await readFile(file);
          const offset = sessionOffsets.get(file) ?? 0;
          if (data.length <= offset) continue;
          sessions.push({
            file,
            ...analyzeSession(data.subarray(offset).toString("utf8")),
          });
          sessionOffsets.set(file, data.length);
        }
        const snapshots = await readTaskSnapshots(workspace);
        const turnResult = {
          index,
          name: turn.name ?? `turn-${index + 1}`,
          prompt: turn.prompt,
          process: {
            exitCode: result.exitCode,
            signal: result.signal,
            timedOut: result.timedOut,
            stderrBytes: Buffer.byteLength(result.stderr),
            liveEscape: result.aborted,
          },
          trace: analyzeTrace(result.stdout, result.durationMs, {
            contextWindow,
          }),
          audit: summarizeAudits(sessions),
          sessions,
          snapshots,
          assertions:
            variant.extension && !variant.extensionPath
              ? continuityAssertions(
                  turn.expect,
                  sessions,
                  snapshots,
                  variant.expectPlanProjectionMode,
                  variant.expectPlanPhaseFramingMode,
                  turns.at(-1)?.trace.mutations,
                )
              : [],
        };
        turns.push(turnResult);
        await writeFile(
          path.join(variantRoot, `${stem}.result.json`),
          `${JSON.stringify(turnResult, null, 2)}\n`,
        );
        if (
          result.exitCode !== 0 ||
          result.timedOut ||
          turnResult.trace.providerErrors > 0 ||
          turnResult.trace.jsonErrors.length > 0
        )
          break;
      }

      const validation = await validateWorkspace(
        workspace,
        config.validation,
        config.fileAssertions,
      );
      const modelPatch = await captureGitPatch(workspace);
      let predictionPath;
      if (config.benchmark?.instanceId) {
        predictionPath = path.join(variantRoot, "prediction.json");
        await writeFile(
          predictionPath,
          `${JSON.stringify(
            [
              {
                instance_id: config.benchmark.instanceId,
                model_name_or_path: safeName(`${config.name}-${name}-${model}`),
                model_patch: modelPatch.text,
              },
            ],
            null,
            2,
          )}\n`,
        );
      }
      const after = await workspaceSnapshot(workspace);
      const isolation = await auditRunIsolation(
        sessionDirectory,
        isolated,
        config.escapeAllowlist,
      );
      const integrity = integrityGate ? await integrityGate.check() : undefined;
      if (integrity) integrity.mismatches = integrity.mismatches.slice(0, 50);
      const haltReason = liveEscape
        ? "write-escape"
        : integrity && !integrity.ok
          ? "global-env-modified"
          : undefined;
      let workspaceRemoved = false;
      if (removeWorkspace) {
        await removeIsolatedWorkspace(isolated.root);
        workspaceRemoved = true;
      }
      const aggregate = aggregateTurns(turns);
      const assertionsPass = turns.every(
        (turn) =>
          turn.process.exitCode === 0 &&
          !turn.process.timedOut &&
          turn.trace.providerErrors === 0 &&
          turn.trace.jsonErrors.length === 0 &&
          turn.assertions.every((assertion) => assertion.pass),
      );
      const hasCorrectnessChecks =
        validation.commands.length > 0 || validation.files.length > 0;
      const runRecord = {
        name,
        variant: variant.name,
        repeat,
        extension: Boolean(variant.extension),
        extensionPath: variant.extensionPath,
        sessionMode: variant.sessionMode,
        model,
        workspace,
        workspaceRoot: isolated.root,
        workspaceRemoved,
        valid: isolation.valid && !haltReason,
        escapes: isolation.escapes,
        isolation,
        liveEscape,
        integrity,
        haltReason,
        turns,
        aggregate,
        validation,
        modelPatch,
        predictionPath,
        workspaceChanges: compareSnapshots(before, after),
        runOk: assertionsPass,
        correct: hasCorrectnessChecks
          ? validation.pass && assertionsPass
          : undefined,
      };
      runs.push(runRecord);
      await writeFile(
        path.join(variantRoot, "run.json"),
        `${JSON.stringify(runRecord, null, 2)}\n`,
      );
      if (haltReason) {
        halted = { reason: haltReason, run: name, liveEscape, integrity };
        console.error(
          `HALTED after ${name}: ${haltReason}${
            liveEscape
              ? ` (${liveEscape.tool} wrote ${liveEscape.resolvedPath})`
              : ` (${integrity.mismatches.length} shared file(s) changed, e.g. ${integrity.mismatches[0]?.file})`
          }`,
        );
        break runLoop;
      }
    }
  }

  const comparisonVariants = {
    baseline: config.comparison?.baseline ?? "baseline",
    candidate: config.comparison?.candidate ?? "card",
  };
  const baseline = runs.find(
    (run) => run.variant === comparisonVariants.baseline,
  );
  const candidate = runs.find(
    (run) => run.variant === comparisonVariants.candidate,
  );
  const repeatSummary =
    repeats > 1 ? summarizeRepeatedRuns(runs, comparisonVariants) : undefined;
  const comparison =
    repeats === 1 && baseline && candidate
      ? {
          providerInput: percentChange(
            baseline.aggregate.usage.providerInput,
            candidate.aggregate.usage.providerInput,
          ),
          output: percentChange(
            baseline.aggregate.usage.output,
            candidate.aggregate.usage.output,
          ),
          cost: percentChange(
            baseline.aggregate.usage.cost.total,
            candidate.aggregate.usage.cost.total,
          ),
          requests: percentChange(
            baseline.aggregate.providerRequests,
            candidate.aggregate.providerRequests,
          ),
          toolCalls: percentChange(
            baseline.aggregate.toolCalls,
            candidate.aggregate.toolCalls,
          ),
          rawRepeatedSignatures: percentChange(
            baseline.aggregate.duplicateToolCalls,
            candidate.aggregate.duplicateToolCalls,
          ),
          sameStateRepeatedSignatures: percentChange(
            baseline.aggregate.sameStateDuplicateToolCalls,
            candidate.aggregate.sameStateDuplicateToolCalls,
          ),
          duration: percentChange(
            baseline.aggregate.durationMs,
            candidate.aggregate.durationMs,
          ),
        }
      : undefined;
  const report = {
    schemaVersion: 1,
    name: config.name,
    generatedAt: new Date().toISOString(),
    configPath,
    model,
    thinking,
    contextWindow,
    serverContext,
    outputRoot,
    benchmark: config.benchmark,
    invalidRuns: runs.filter((run) => !run.valid).length,
    integrityGate: integrityEnabled,
    halted,
    runs,
    comparisonVariants,
    comparison,
    repeatSummary,
  };
  await writeFile(
    path.join(outputRoot, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await writeFile(path.join(outputRoot, "report.md"), markdownReport(report));
  process.stdout.write(`${path.join(outputRoot, "report.md")}\n`);
  if (halted) process.exitCode = HALT_EXIT_CODE;
  else if (runs.some((run) => !run.correct || !run.valid)) process.exitCode = 1;
}

await main();
