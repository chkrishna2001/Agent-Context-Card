import { readFile } from "node:fs/promises";

function number(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, stableValue(child)]),
  );
}

const MUTATING_TOOLS = new Set(["apply_patch", "edit", "write"]);

function toolName(event) {
  return String(event.toolName ?? "").toLowerCase();
}

function fileTarget(args = {}) {
  const value = args.path ?? args.filePath ?? args.file_path;
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

function toolSignature(event) {
  return `${event.toolName}:${JSON.stringify(stableValue(event.args ?? {}))}`;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part && typeof part === "object" && typeof part.text === "string"
        ? [part.text]
        : [],
    )
    .join("\n");
}

export function parseJsonLines(text) {
  const records = [];
  const errors = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    try {
      records.push(JSON.parse(line));
    } catch (error) {
      errors.push({ line: index + 1, detail: String(error), text: line });
    }
  });
  return { records, errors };
}

function emptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 0,
    providerInput: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function addUsage(target, usage = {}) {
  target.input += number(usage.input);
  target.output += number(usage.output);
  target.cacheRead += number(usage.cacheRead);
  target.cacheWrite += number(usage.cacheWrite);
  target.reasoning += number(usage.reasoning);
  target.totalTokens += number(usage.totalTokens);
  target.providerInput +=
    number(usage.input) + number(usage.cacheRead) + number(usage.cacheWrite);
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"])
    target.cost[key] += number(usage.cost?.[key]);
}

// "Zero cross-session evidence leases" assumes the previous turn's evidence
// was retired by the first projection of this turn. Retirement is driven by
// observable events (a successful mutation plus a grace round), and the card
// deliberately does not detect task switches (AGENTS.md, "Task anchors"), so
// when the previous turn made no successful mutation its reads are still
// legitimately live. In that case the assertion is relaxed to a pass that
// records the leases instead of demanding retirement the policy never promised.
// `previousMutations` is the prior turn's analyzeTrace().mutations, or
// undefined for the first turn (never relaxed).
export function zeroHotEvidenceAssertion(hotEvidence, previousMutations) {
  const leases = JSON.stringify(hotEvidence);
  if (Array.isArray(hotEvidence) && hotEvidence.length === 0)
    return {
      name: "zero cross-session evidence leases",
      pass: true,
      detail: leases,
    };
  if (previousMutations === 0)
    return {
      name: "zero cross-session evidence leases (relaxed: previous turn made no mutation)",
      pass: true,
      detail: leases,
    };
  return {
    name: "zero cross-session evidence leases",
    pass: false,
    detail: leases,
  };
}

// A request whose provider input reaches this share of the configured context
// window may have been truncated silently: Ollama, for one, drops the oldest
// tokens instead of returning an overflow error, and Pi cannot detect that.
export const NEAR_WINDOW_SHARE = 0.9;

export function analyzeTrace(text, durationMs = 0, options = {}) {
  const contextWindow = number(options.contextWindow);
  const { records, errors } = parseJsonLines(text);
  const usage = emptyUsage();
  const requests = [];
  const toolSignatures = new Map();
  const signatureStates = new Map();
  const fileVersions = new Map();
  const pendingTools = new Map();
  const tools = {};
  const stopReasons = {};
  let assistantChars = 0;
  let toolResultChars = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let providerErrors = 0;
  let compactions = 0;
  const compactionReasons = {};
  let compactionFailures = 0;
  let retries = 0;
  let turns = 0;
  let globalMutationVersion = 0;
  let sameStateDuplicateToolCalls = 0;

  for (const event of records) {
    if (event.type === "turn_start") turns++;
    if (event.type === "compaction_start") {
      compactions++;
      const reason = event.reason ?? "unknown";
      compactionReasons[reason] = (compactionReasons[reason] ?? 0) + 1;
    }
    if (
      event.type === "compaction_end" &&
      (event.aborted || event.errorMessage || !event.result)
    )
      compactionFailures++;
    if (event.type === "auto_retry_start") retries++;
    if (event.type === "tool_execution_start") {
      toolCalls++;
      tools[event.toolName] = (tools[event.toolName] ?? 0) + 1;
      const signature = toolSignature(event);
      toolSignatures.set(signature, (toolSignatures.get(signature) ?? 0) + 1);
      const target = fileTarget(event.args);
      const state =
        toolName(event) === "read" && target
          ? `file:${target}:${fileVersions.get(target) ?? 0}`
          : `global:${globalMutationVersion}`;
      if (signatureStates.get(signature) === state)
        sameStateDuplicateToolCalls++;
      signatureStates.set(signature, state);
      pendingTools.set(event.toolCallId, event);
    }
    if (event.type === "tool_execution_end") {
      const start = pendingTools.get(event.toolCallId);
      pendingTools.delete(event.toolCallId);
      if (start && !event.isError && MUTATING_TOOLS.has(toolName(start))) {
        globalMutationVersion++;
        const target = fileTarget(start.args);
        if (target)
          fileVersions.set(target, (fileVersions.get(target) ?? 0) + 1);
      }
    }
    if (event.type === "tool_execution_end" && event.isError) toolErrors++;
    if (event.type !== "message_end" || !event.message) continue;
    if (event.message.role === "toolResult")
      toolResultChars += contentText(event.message.content).length;
    if (event.message.role !== "assistant") continue;
    assistantChars += contentText(event.message.content).length;
    const reason = event.message.stopReason ?? "unknown";
    stopReasons[reason] = (stopReasons[reason] ?? 0) + 1;
    if (reason === "error") providerErrors++;
    const requestUsage = emptyUsage();
    addUsage(requestUsage, event.message.usage);
    addUsage(usage, event.message.usage);
    requests.push({
      provider: event.message.provider,
      model: event.message.model,
      stopReason: reason,
      usage: requestUsage,
      errorMessage: event.message.errorMessage,
      timestamp: event.message.timestamp,
    });
  }

  return {
    durationMs,
    jsonRecords: records.length,
    jsonErrors: errors,
    providerRequests: requests.length,
    turns,
    usage,
    maxRequestProviderInput: Math.max(
      0,
      ...requests.map((request) => request.usage.providerInput),
    ),
    maxRequestOutput: Math.max(
      0,
      ...requests.map((request) => request.usage.output),
    ),
    toolCalls,
    toolErrors,
    mutations: globalMutationVersion,
    providerErrors,
    duplicateToolCalls: [...toolSignatures.values()].reduce(
      (total, count) => total + Math.max(0, count - 1),
      0,
    ),
    sameStateDuplicateToolCalls,
    tools,
    stopReasons,
    compactions,
    compactionReasons,
    compactionFailures,
    nearWindowRequests:
      contextWindow > 0
        ? requests.filter(
            (request) =>
              request.usage.providerInput >= contextWindow * NEAR_WINDOW_SHARE,
          ).length
        : 0,
    retries,
    assistantChars,
    toolResultChars,
    requests,
  };
}

export function analyzeSession(text) {
  const { records, errors } = parseJsonLines(text);
  const projections = [];
  const taskState = [];
  let messages = 0;
  let customEntries = 0;
  for (const entry of records) {
    if (entry.type === "message") messages++;
    if (entry.type !== "custom") continue;
    customEntries++;
    if (entry.customType === "agent-context-card-audit")
      projections.push(entry.data);
    if (entry.customType === "agent-context-card-task-state-audit")
      taskState.push(entry.data);
  }
  return {
    bytes: Buffer.byteLength(text),
    entries: records.length,
    messages,
    customEntries,
    jsonErrors: errors,
    projections,
    taskState,
  };
}

export async function analyzeSessionFiles(paths) {
  const files = [];
  for (const file of paths) {
    files.push({ file, ...analyzeSession(await readFile(file, "utf8")) });
  }
  return files;
}

export function aggregateTurns(turns) {
  const usage = emptyUsage();
  const tools = {};
  const stopReasons = {};
  const aggregate = {
    durationMs: 0,
    providerRequests: 0,
    turns: 0,
    usage,
    maxRequestProviderInput: 0,
    maxRequestOutput: 0,
    toolCalls: 0,
    toolErrors: 0,
    providerErrors: 0,
    duplicateToolCalls: 0,
    sameStateDuplicateToolCalls: 0,
    tools,
    stopReasons,
    compactions: 0,
    compactionReasons: {},
    compactionFailures: 0,
    nearWindowRequests: 0,
    retries: 0,
    assistantChars: 0,
    toolResultChars: 0,
    jsonErrors: 0,
  };
  for (const turn of turns) {
    const metric = turn.trace;
    aggregate.durationMs += metric.durationMs;
    aggregate.providerRequests += metric.providerRequests;
    aggregate.turns += metric.turns;
    addUsage(usage, metric.usage);
    aggregate.maxRequestProviderInput = Math.max(
      aggregate.maxRequestProviderInput,
      metric.maxRequestProviderInput,
    );
    aggregate.maxRequestOutput = Math.max(
      aggregate.maxRequestOutput,
      metric.maxRequestOutput,
    );
    for (const key of [
      "toolCalls",
      "toolErrors",
      "providerErrors",
      "duplicateToolCalls",
      "sameStateDuplicateToolCalls",
      "compactions",
      "compactionFailures",
      "nearWindowRequests",
      "retries",
      "assistantChars",
      "toolResultChars",
    ])
      aggregate[key] += metric[key];
    aggregate.jsonErrors += metric.jsonErrors.length;
    for (const [name, count] of Object.entries(metric.tools))
      tools[name] = (tools[name] ?? 0) + count;
    for (const [name, count] of Object.entries(metric.stopReasons))
      stopReasons[name] = (stopReasons[name] ?? 0) + count;
    for (const [name, count] of Object.entries(metric.compactionReasons ?? {}))
      aggregate.compactionReasons[name] =
        (aggregate.compactionReasons[name] ?? 0) + count;
  }
  return aggregate;
}

export function summarizeAudits(sessions) {
  const projections = sessions.flatMap((session) => session.projections ?? []);
  const taskState = sessions.flatMap((session) => session.taskState ?? []);
  const operationCounts = {};
  for (const audit of taskState) {
    const key = `${audit.operation ?? "unknown"}:${audit.status ?? "unknown"}`;
    operationCounts[key] = (operationCounts[key] ?? 0) + 1;
  }
  return {
    projectionRequests: projections.length,
    maxEstimatedProjectedTokens: Math.max(
      0,
      ...projections.map((audit) => number(audit.estimatedProjectedTokens)),
    ),
    maxCardChars: Math.max(
      0,
      ...projections.map((audit) => number(audit.cardChars)),
    ),
    maxOriginalMessages: Math.max(
      0,
      ...projections.map((audit) => number(audit.originalMessages)),
    ),
    maxProjectedMessages: Math.max(
      0,
      ...projections.map((audit) => number(audit.projectedMessages)),
    ),
    retiredMessages: projections.reduce(
      (total, audit) => total + number(audit.retiredMessages),
      0,
    ),
    maxHotEvidence: Math.max(
      0,
      ...projections.map((audit) =>
        Array.isArray(audit.hotEvidence) ? audit.hotEvidence.length : 0,
      ),
    ),
    firstRequestHotEvidence: Array.isArray(projections[0]?.hotEvidence)
      ? projections[0].hotEvidence.length
      : undefined,
    planProjectionStates: [
      ...new Set(
        projections
          .map((audit) => audit.continuity?.planProjectionState)
          .filter((state) => typeof state === "string"),
      ),
    ],
    planProjectionModes: [
      ...new Set(
        projections
          .map((audit) => audit.continuity?.planProjectionMode)
          .filter((mode) => typeof mode === "string"),
      ),
    ],
    planPhaseFramingModes: [
      ...new Set(
        projections
          .map((audit) => audit.continuity?.planPhaseFramingMode)
          .filter((mode) => typeof mode === "string"),
      ),
    ],
    planPhaseFramingStates: [
      ...new Set(
        projections
          .map((audit) => audit.continuity?.planPhaseFramingState)
          .filter((state) => typeof state === "string"),
      ),
    ],
    planRevisions: [
      ...new Set(
        projections
          .map((audit) => audit.continuity?.planRevision)
          .filter((revision) => typeof revision === "number"),
      ),
    ],
    maxResumedChanges: Math.max(
      0,
      ...projections.map((audit) => number(audit.continuity?.resumedChanges)),
    ),
    maxResumedFailures: Math.max(
      0,
      ...projections.map((audit) => number(audit.continuity?.resumedFailures)),
    ),
    repositoryChanged: projections.some(
      (audit) => audit.continuity?.repositoryChanged === true,
    ),
    taskState: operationCounts,
  };
}

export function percentChange(baseline, candidate) {
  if (!baseline) return undefined;
  return ((candidate - baseline) / baseline) * 100;
}

export function distribution(values) {
  const sorted = values
    .filter((value) => typeof value === "number" && Number.isFinite(value))
    .toSorted((left, right) => left - right);
  if (sorted.length === 0)
    return { count: 0, min: null, max: null, mean: null, median: null };
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? (sorted[middle - 1] + sorted[middle]) / 2
      : sorted[middle];
  return {
    count: sorted.length,
    min: sorted[0],
    max: sorted.at(-1),
    mean: sorted.reduce((total, value) => total + value, 0) / sorted.length,
    median,
  };
}

const REPEAT_METRICS = {
  providerInputTokens: (run) => run.aggregate.usage.providerInput,
  totalTokens: (run) => run.aggregate.usage.totalTokens,
  outputTokens: (run) => run.aggregate.usage.output,
  reasoningTokens: (run) => run.aggregate.usage.reasoning,
  cacheReadTokens: (run) => run.aggregate.usage.cacheRead,
  providerRequests: (run) => run.aggregate.providerRequests,
  toolCalls: (run) => run.aggregate.toolCalls,
  toolErrors: (run) => run.aggregate.toolErrors,
  rawRepeatedSignatures: (run) => run.aggregate.duplicateToolCalls,
  sameStateRepeatedSignatures: (run) =>
    run.aggregate.sameStateDuplicateToolCalls,
  durationMs: (run) => run.aggregate.durationMs,
};

export function summarizeRepeatedRuns(
  runs,
  comparison = { baseline: "baseline", candidate: "card" },
) {
  const variantNames = [...new Set(runs.map((run) => run.variant))];
  const variants = {};
  for (const variant of variantNames) {
    const selected = runs.filter((run) => run.variant === variant);
    variants[variant] = {
      runs: selected.length,
      correctness: {
        passed: selected.filter((run) => run.correct === true).length,
        failed: selected.filter((run) => run.correct === false).length,
        ungraded: selected.filter((run) => run.correct === undefined).length,
      },
      metrics: Object.fromEntries(
        Object.entries(REPEAT_METRICS).map(([name, read]) => [
          name,
          distribution(selected.map(read)),
        ]),
      ),
    };
  }
  const baseline = new Map(
    runs
      .filter((run) => run.variant === comparison.baseline)
      .map((run) => [run.repeat, run]),
  );
  const candidate = new Map(
    runs
      .filter((run) => run.variant === comparison.candidate)
      .map((run) => [run.repeat, run]),
  );
  const pairedChanges = {};
  for (const [name, read] of Object.entries(REPEAT_METRICS)) {
    const changes = [];
    for (const [repeat, baselineRun] of baseline) {
      const candidateRun = candidate.get(repeat);
      if (!candidateRun) continue;
      const change = percentChange(read(baselineRun), read(candidateRun));
      if (change !== undefined) changes.push(change);
    }
    pairedChanges[name] = distribution(changes);
  }
  return { variants, comparison, pairedChanges };
}

// Small-context runs need three settings to agree: the window Pi believes the
// model has (models.json, which drives its compaction threshold), Pi's
// compaction reserve (settings.json; its 16,384-token default exceeds an 8K
// window and would compact on every request), and the window the inference
// server actually allocated. A mismatch silently changes the treatment, so
// refuse to run rather than report it.
export function checkContextWindowConfig(config, model) {
  const contextWindow = config.contextWindow;
  if (contextWindow === undefined) return undefined;
  if (!Number.isInteger(contextWindow) || contextWindow < 1)
    throw new Error("contextWindow must be a positive integer");
  const slash = model.indexOf("/");
  const providerName = model.slice(0, slash);
  const modelId = model.slice(slash + 1);
  const declared = config.agentFiles?.["models.json"]?.providers?.[
    providerName
  ]?.models?.find((entry) => entry.id === modelId)?.contextWindow;
  if (declared !== contextWindow)
    throw new Error(
      `contextWindow ${contextWindow} requires agentFiles models.json to declare ${model} with the same contextWindow (found ${String(declared)})`,
    );
  const reserve =
    config.agentFiles?.["settings.json"]?.compaction?.reserveTokens ?? 16384;
  if (reserve >= contextWindow)
    throw new Error(
      `compaction reserveTokens ${reserve} must be below contextWindow ${contextWindow}; set it in agentFiles settings.json`,
    );
  return contextWindow;
}

// llama.cpp's server reports its per-slot context size at GET /props. Ollama
// has no equivalent and may truncate silently, so it cannot pass this check.
export function serverContextSize(props) {
  const size =
    props?.default_generation_settings?.n_ctx ?? props?.n_ctx ?? undefined;
  return Number.isInteger(size) ? size : undefined;
}

// ---------------------------------------------------------------------------
// Workspace escape audit.
//
// A run is only comparable with another if its agent worked inside its own
// workspace. The 2026-11-29 retention campaign was invalidated because agents
// `cd`'d upward out of their workspace and explored, edited or `git checkout`'d
// other concurrently running arms' workspaces, an old campaign's workspace,
// and the repository root. This audit reads every tool call a run made and
// reports each path argument that resolves outside the run's workspace.
//
// Pure and platform-neutral: all paths are compared in one canonical form,
// either `c:/lower/cased/drive/path` (Windows `C:\...` and `C:/...`, Git-bash
// `/c/...`, WSL `/mnt/c/...` and Cygwin `/cygdrive/c/...` all map here;
// Windows paths are case-insensitive) or a plain POSIX path. It is a static,
// best-effort reading of shell text: it does not expand variables or globs,
// and a path that only appears inside a script body (heredoc, `python -c`)
// counts as a read.

/** Directory-name prefix every isolated run root gets (see run.mjs). */
export const WORKSPACE_ROOT_PREFIX = "acc-w-";

/**
 * Paths that may legitimately lie outside a workspace. Entries with
 * `write: false` only excuse reads; a write to them is still an escape.
 * Paths inside another run's root (`acc-w-*`) are never excused.
 */
export const ESCAPE_ALLOWLIST = [
  {
    name: "scratch temp files below /tmp, /var/tmp, the OS temp dir (not the temp dir itself), or the run's own root",
    read: true,
    write: true,
  },
  {
    name: "/dev/null, /dev/stdin, /dev/stdout, /dev/stderr, /dev/tty, /dev/fd/N, /proc/self/*",
    read: true,
    write: true,
  },
  {
    name: "Python installs: site-packages, dist-packages, lib/pythonX.Y, pythoncore-*/Python3NN dirs, python executables",
    read: true,
    write: false,
  },
  {
    name: "system executables: /bin, /sbin, /usr/bin, /usr/sbin, /usr/local/bin",
    read: true,
    write: false,
  },
];

// A bare POSIX-looking token is only treated as a filesystem path when its
// first segment is a real filesystem root (or a Git-bash/WSL drive letter);
// otherwise strings like "/api/v1/" in a grep pattern or a regex would
// invalidate runs.
const POSIX_ROOTS = new Set([
  "bin",
  "boot",
  "cygdrive",
  "data",
  "dev",
  "etc",
  "home",
  "lib",
  "lib64",
  "media",
  "mnt",
  "opt",
  "private",
  "proc",
  "repo",
  "root",
  "run",
  "sbin",
  "srv",
  "sys",
  "testbed",
  "tmp",
  "Users",
  "usr",
  "var",
  "Volumes",
  "workspace",
]);

function normalizeRest(rest) {
  const out = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

/**
 * Canonicalizes an absolute path in any supported form; undefined for a
 * relative path.
 */
export function canonicalPath(value) {
  const text = String(value).trim().replaceAll("\\", "/");
  const drive =
    /^([A-Za-z]):(\/.*)?$/.exec(text) ??
    /^\/(?:mnt\/|cygdrive\/)?([A-Za-z])(\/.*)?$/.exec(text);
  if (drive)
    return `${drive[1]}:${normalizeRest(drive[2] ?? "/")}`.toLowerCase();
  if (text.startsWith("/")) return normalizeRest(text);
  return undefined;
}

function joinCanonical(base, relative) {
  const rel = relative.replaceAll("\\", "/");
  const drive = /^([a-z]:)(\/.*)$/.exec(base);
  if (drive)
    return `${drive[1]}${normalizeRest(`${drive[2]}/${rel}`)}`.toLowerCase();
  return normalizeRest(`${base}/${rel}`);
}

function within(candidate, root, strict = false) {
  if (!root) return false;
  if (candidate === root) return !strict;
  return candidate.startsWith(root.endsWith("/") ? root : `${root}/`);
}

const ABSOLUTE_PATH_PATTERN =
  /(?<![\w.~\-/:$])(?:[A-Za-z]:[\\/][^\s'"`;|&<>(){},]{2,}|\/[A-Za-z0-9._~-][^\s'"`;|&<>(){},:]*)/g;

function absoluteCandidates(text) {
  const found = [];
  for (const match of String(text).matchAll(ABSOLUTE_PATH_PATTERN)) {
    const raw = match[0].replace(/[.,]+$/, "");
    if (/^[A-Za-z]:/.test(raw)) {
      found.push(raw);
      continue;
    }
    const first = raw.slice(1).split("/")[0];
    if (/^[A-Za-z]$/.test(first) || POSIX_ROOTS.has(first)) found.push(raw);
  }
  return found;
}

function shellTokens(segment) {
  const tokens = [];
  for (const match of segment.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g))
    tokens.push({
      value: match[1] ?? match[2] ?? match[3],
      quoted: match[3] === undefined,
    });
  return tokens;
}

// Removes heredoc bodies so their contents (usually Python or patch text)
// are not parsed as shell commands; returns the shell text and the bodies.
function splitHeredocs(command) {
  const shell = [];
  const bodies = [];
  let delimiter;
  let body = [];
  for (const line of String(command).split(/\r?\n/)) {
    if (delimiter !== undefined) {
      if (line.trim() === delimiter) {
        bodies.push(body.join("\n"));
        body = [];
        delimiter = undefined;
      } else body.push(line);
      continue;
    }
    shell.push(line);
    const match = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/.exec(line);
    if (match) delimiter = match[2];
  }
  if (body.length > 0) bodies.push(body.join("\n"));
  return { shell: shell.join("\n"), bodies };
}

const WRITE_COMMANDS = new Set([
  "chmod",
  "chown",
  "install",
  "ln",
  "mkdir",
  "mv",
  "patch",
  "rm",
  "rmdir",
  "tee",
  "touch",
  "truncate",
  "unlink",
]);
const LAST_ARG_WRITE_COMMANDS = new Set(["cp", "rsync", "scp"]);
const GIT_WRITE_SUBCOMMANDS = new Set([
  "add",
  "am",
  "apply",
  "checkout",
  "cherry-pick",
  "clean",
  "clone",
  "commit",
  "init",
  "merge",
  "mv",
  "pull",
  "rebase",
  "reset",
  "restore",
  "revert",
  "rm",
  "stash",
  "switch",
  "worktree",
]);
const COMMAND_PREFIXES = new Set([
  "builtin",
  "command",
  "env",
  "exec",
  "nohup",
  "sudo",
  "time",
]);

function looksLikePath(value) {
  return (
    value.length > 0 &&
    !value.startsWith("-") &&
    !/^[a-z][a-z0-9+.-]*:\/\//i.test(value) &&
    !/^\w+=/.test(value) &&
    !/[$<>]/.test(value)
  );
}

function hasParentSegment(value) {
  return /(^|[\\/])\.\.([\\/]|$)/.test(value);
}

/** Extracts assistant tool calls from a Pi session JSONL file's text. */
export function sessionToolCalls(text) {
  const calls = [];
  for (const entry of parseJsonLines(text).records) {
    const message = entry?.message;
    if (entry?.type !== "message" || message?.role !== "assistant") continue;
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content)
      if (part?.type === "toolCall")
        calls.push({
          id: part.id,
          name: String(part.name ?? ""),
          arguments:
            part.arguments && typeof part.arguments === "object"
              ? part.arguments
              : {},
        });
  }
  return calls;
}

const PATH_ARGUMENT_KEYS = [
  "path",
  "filePath",
  "file_path",
  "file",
  "directory",
  "dir",
  "cwd",
  "target",
  "destination",
];
const WRITE_TOOLS = new Set(["apply_patch", "edit", "multiedit", "write"]);

function excerpt(text, limit = 200) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/**
 * Audits tool calls for path arguments that leave the run's workspace.
 *
 * options.workspace  absolute workspace path (required); bash and file tools
 *                    start there
 * options.runRoot    the run's private root holding the workspace and its
 *                    scratch dir (default: the workspace's parent)
 * options.tempDirs   extra scratch directories (e.g. os.tmpdir())
 * options.posixTmp   what a POSIX `/tmp` maps to (Git-bash maps it to the
 *                    Windows %TEMP%), so `/tmp/acc-w-<other run>` is caught
 * options.home       what `~` expands to (default: an outside marker)
 * options.allow      extra allowlist regex sources, tested on canonical paths
 */
export function auditWorkspaceEscapes(toolCalls, options = {}) {
  const workspace = canonicalPath(options.workspace ?? "");
  if (!workspace)
    throw new Error("auditWorkspaceEscapes needs an absolute workspace path");
  const runRoot = options.runRoot
    ? canonicalPath(options.runRoot)
    : joinCanonical(workspace, "..");
  const posixTmp = options.posixTmp
    ? canonicalPath(options.posixTmp)
    : undefined;
  const home = options.home ? canonicalPath(options.home) : "/~home";
  const tempDirs = ["/tmp", "/var/tmp", posixTmp, ...(options.tempDirs ?? [])]
    .map((directory) => (directory ? canonicalPath(directory) : undefined))
    .filter(Boolean);
  const extraAllow = (options.allow ?? []).map(
    (source) => new RegExp(source, "i"),
  );

  const translate = (canonical) =>
    posixTmp && within(canonical, "/tmp")
      ? joinCanonical(posixTmp, canonical.slice("/tmp".length))
      : canonical;

  function allowed(canonical, write) {
    if (within(canonical, workspace) || within(canonical, runRoot)) return true;
    if (
      canonical
        .split("/")
        .some((part) => part.toLowerCase().startsWith(WORKSPACE_ROOT_PREFIX))
    )
      return false;
    if (extraAllow.some((pattern) => pattern.test(canonical))) return true;
    // Scratch space: anything strictly below a temp dir. The temp dir itself
    // is not scratch: other runs' roots live there, so `cd /tmp && grep -r .`
    // would read them. Globs that cross a directory level (`/tmp/*/repo`)
    // or any glob write could likewise reach other runs.
    if (
      tempDirs.some((directory) => within(canonical, directory, true)) &&
      !/[*?[][^/]*\//.test(canonical) &&
      !(write && /[*?[]/.test(canonical))
    )
      return true;
    if (
      /^\/dev\/(null|stdin|stdout|stderr|tty|fd\/\d+)$/.test(canonical) ||
      canonical.startsWith("/proc/self/")
    )
      return true;
    if (write) return false;
    return (
      /\/(site|dist)-packages(\/|$)/i.test(canonical) ||
      /\/lib(64)?\/python\d+(\.\d+)*(\/|$)/i.test(canonical) ||
      /\/(pythoncore-[^/]+|python3\d*)(\/|$)/i.test(canonical) ||
      /\/python(\d+(\.\d+)*)?(\.exe)?$/i.test(canonical) ||
      /^\/(usr\/(local\/)?)?s?bin(\/|$)/.test(canonical)
    );
  }

  function resolve(raw, cwd) {
    const value = raw.trim();
    if (value === "~" || value.startsWith("~/"))
      return joinCanonical(home, value.slice(2));
    const absolute = canonicalPath(value);
    if (absolute) return translate(absolute);
    return joinCanonical(cwd, value);
  }

  const escapes = [];
  for (const call of toolCalls ?? []) {
    const tool = String(call.name ?? "").toLowerCase();
    const args = call.arguments ?? {};
    const seen = new Set();
    const record = (argument, resolvedPath, write) => {
      if (allowed(resolvedPath, write)) return;
      const key = `${resolvedPath}\u0000${write}`;
      if (seen.has(key)) return;
      seen.add(key);
      escapes.push({
        tool,
        toolCallId: call.id,
        argument: excerpt(argument),
        resolvedPath,
        write,
      });
    };

    if (tool === "bash" && typeof args.command === "string") {
      auditCommand(args.command, workspace, resolve, record);
      continue;
    }
    for (const key of PATH_ARGUMENT_KEYS) {
      const value = args[key];
      if (typeof value !== "string" || !value.trim()) continue;
      record(value, resolve(value, workspace), WRITE_TOOLS.has(tool));
    }
    // apply_patch-style tools carry their targets inside the patch text.
    for (const key of ["patch", "input"]) {
      if (typeof args[key] !== "string") continue;
      for (const match of args[key].matchAll(
        /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm,
      ))
        record(match[1], resolve(match[1], workspace), true);
    }
  }
  return {
    toolCallsAudited: (toolCalls ?? []).length,
    escapes,
    writeEscapes: escapes.filter((escape) => escape.write).length,
    valid: escapes.length === 0,
  };
}

/**
 * Live form of auditWorkspaceEscapes for the streamed Pi JSON trace: feed it
 * stdout lines; it returns the first write escape of a `tool_execution_start`
 * event (the same classifier, applied as each tool call starts) and
 * undefined otherwise. run.mjs kills the run on the first hit. Pi emits the
 * event as the tool starts, so a fast write (cp) may already have happened:
 * this bounds the damage to one call, and the integrity gate catches what
 * got through. Options as for auditWorkspaceEscapes.
 */
export function createLiveEscapeMonitor(options) {
  return {
    observe(line) {
      if (!line.includes('"tool_execution_start"')) return undefined;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return undefined;
      }
      if (event?.type !== "tool_execution_start") return undefined;
      const audit = auditWorkspaceEscapes(
        [
          {
            id: event.toolCallId,
            name: String(event.toolName ?? ""),
            arguments:
              event.args && typeof event.args === "object" ? event.args : {},
          },
        ],
        options,
      );
      return audit.escapes.find((escape) => escape.write);
    },
  };
}

function auditCommand(command, workspace, resolve, record) {
  const { shell, bodies } = splitHeredocs(command);
  // Pi runs every bash call in the session cwd, so each call starts in the
  // workspace and only its own `cd`s move it.
  let cwd = workspace;
  const outside = () => !within(cwd, workspace);

  for (const segment of shell.split(/&&|\|\||[;|\n]/)) {
    const tokens = shellTokens(segment);
    if (tokens.length === 0) continue;
    let commandIndex = 0;
    while (
      commandIndex < tokens.length &&
      (COMMAND_PREFIXES.has(tokens[commandIndex].value) ||
        /^\w+=/.test(tokens[commandIndex].value))
    )
      commandIndex++;
    const name = (tokens[commandIndex]?.value ?? "").replace(/^.*[\\/]/, "");
    const args = tokens.slice(commandIndex + 1);

    // Redirect targets are writes regardless of the command.
    const redirectTargets = new Set();
    tokens.forEach((token, index) => {
      if (token.quoted) return;
      if (/^(?:\d|&)?>>?$/.test(token.value)) redirectTargets.add(index + 1);
      else if (/^(?:\d|&)?>>?[^&>]/.test(token.value))
        redirectTargets.add(index);
    });

    if (name === "cd" || name === "pushd") {
      const target = args.find((token) => looksLikePath(token.value));
      if (target || args.length === 0) {
        cwd = resolve(target ? target.value : "~", cwd);
        record(segment, cwd, false);
      }
      continue;
    }

    let gitWrite = false;
    let gitDirectory = cwd;
    let gitSubcommand;
    if (name === "git")
      for (let index = 0; index < args.length; index++) {
        const value = args[index].value;
        if (value === "-C" && args[index + 1]) {
          gitDirectory = resolve(args[index + 1].value, gitDirectory);
          index++;
        } else if (!value.startsWith("-")) {
          gitSubcommand = args[index];
          gitWrite = GIT_WRITE_SUBCOMMANDS.has(value);
          break;
        }
      }
    // A git write acts on the repository it runs in, even with no path.
    if (gitWrite) record(segment, gitDirectory, true);

    const inPlace =
      (name === "sed" || name === "perl") &&
      args.some((token) => /^-[a-zA-Z]*i/.test(token.value));
    const allArgsWrite = WRITE_COMMANDS.has(name) || inPlace || gitWrite;
    const lastPathArg = LAST_ARG_WRITE_COMMANDS.has(name)
      ? args
          .filter(
            (token, offset) =>
              !redirectTargets.has(commandIndex + 1 + offset) &&
              looksLikePath(token.value),
          )
          .at(-1)
      : undefined;

    tokens.forEach((token, index) => {
      if (token === gitSubcommand) return;
      const isRedirect = redirectTargets.has(index);
      const value = isRedirect
        ? token.value.replace(/^(?:\d|&)?>>?/, "")
        : token.value;
      const write =
        isRedirect ||
        (index > commandIndex && (allArgsWrite || token === lastPathArg));
      // Absolute paths anywhere in the token, including inside a quoted
      // `python -c` string (a path embedded in a script counts as a read).
      for (const candidate of absoluteCandidates(value))
        record(segment, resolve(candidate, cwd), write && candidate === value);
      // A bare `~` is home only for `cd` (handled above); elsewhere it is
      // usually an awk or regex operator.
      if (value.startsWith("~/")) {
        record(segment, resolve(value, cwd), write);
        return;
      }
      if (token.quoted || !looksLikePath(value) || canonicalPath(value)) return;
      // Relative paths: `..`-bearing ones always; plain ones only for writes
      // once the shell has already left the workspace (reads there are
      // already covered by the recorded `cd`).
      if (hasParentSegment(value) || (write && outside()))
        record(segment, resolve(value, cwd), write);
    });
  }
  for (const body of bodies)
    for (const candidate of absoluteCandidates(body))
      record(body, resolve(candidate, workspace), false);
}
