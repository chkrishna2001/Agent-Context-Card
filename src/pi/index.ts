import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createTaskAnchor, taskGoalFromInput } from "../core/anchor";
import { commandSignature } from "../core/command-signature";
import {
  extractPhaseLimitedDirectives,
  isPlanningRequest,
  mergeExecutionJournals,
  promotePlan,
  sameRepositoryState,
  taskIdFromInput,
  unresolvedPriorExecution,
} from "../core/continuity";
import { buildExecutionJournal, isMutationToolName } from "../core/execution";
import {
  type Interval,
  isFullyCovered,
  mergeInterval,
} from "../core/intervals";
import {
  formatCardStatus,
  formatContextCard,
  planPhaseFramingState,
  planProjectionState,
} from "../core/format";
import { checkCardInvariants } from "../core/invariants";
import { projectContext } from "../core/projection";
import { buildRuntimeCard } from "../core/runtime";
import {
  ANCHOR_ENTRY_TYPE,
  AUDIT_ENTRY_TYPE,
  CARD_MESSAGE_TYPE,
  CARD_NUDGE_MESSAGE_TYPE,
  CARD_STATE_ENTRY_TYPE,
  STATUS_MESSAGE_TYPE,
  emptyAnchor,
  emptyCardState,
  emptyExecutionJournal,
  PLAN_ENTRY_TYPE,
  RESUME_ENTRY_TYPE,
  TASK_STATE_AUDIT_ENTRY_TYPE,
  type CardState,
  type CardStateDetails,
  type EvidenceLease,
  type ExecutionJournal,
  type PinnedPlan,
  type PlanCandidate,
  type PlanPhaseFramingMode,
  type PlanProjectionMode,
  type PlanStateDetails,
  type ProjectionAudit,
  type RepositoryIdentity,
  type RepositoryProvenance,
  type ResumeStateDetails,
  type SteeringMode,
  type TaskAnchor,
  type TaskAnchorDetails,
  type TaskSnapshot,
  type TaskStateAudit,
} from "../core/types";
import {
  messageText,
  normalizeMessages,
  scopeMessagesToGoal,
} from "./normalize";
import {
  repositoryIdentity,
  repositoryProvenance,
  SessionCardStore,
} from "./session-card-store";
import { tryForceUpdateCardToolCall } from "./before_provider_request";

const CARD_ACTIVITY_NUDGE_THRESHOLD = 10;
const CARD_NUDGE_STREAK_CAP = 2;
// A read this large is worth distilling before it's just left sitting in
// context - large enough that "a costly read just happened" is a real,
// pointed reason to ask now rather than waiting for the generic activity
// counter to catch up.
const COSTLY_READ_CHARS = 4000;
// Steering the model away from a repeat - soft nudge, then forced
// tool_choice - depends on the provider actually honoring what we send it.
// Traced evidence from a live run: before_provider_request forced
// tool_choice to update_card twice in the same turn, and the model called
// update_card zero times either time - the provider silently didn't comply,
// and the same call then repeated 143 times before the turn timed out.
// Steering can only ever be a request; this threshold is enforced in our
// own code at the tool_call stage, before execution, independent of
// anything the provider does with a forced tool_choice. Set to 2 rather than
// allowing one free repeat: a real production trace (2026-09-21 CoreApps
// session) showed the same file read silently succeed a second (and for two
// paths, a third) time from a since-removed result cache (app.routes.ts,
// sthotra-reader.component.ts, index.html, app.config.ts, server.ts) before
// the generic
// pace signal below ever caught the pattern at 12 calls - every one of those
// repeats looked like an ordinary success, with nothing telling the model
// it already had this. Blocking (not caching) the very first repeat closes
// that gap instead of accepting a round of silent re-presentation first.
const HARD_BLOCK_REPEAT_THRESHOLD = 2;
// The hard block's own refusal text is not a steering channel - it's a
// tool-result the model reads as "that call failed," and evidence from two
// live sessions shows a model stuck in this loop just resubmits the exact
// same call in response, 8 and 20+ times respectively, forever, since
// nothing caps it. What broke the loop both times wasn't a stronger refusal;
// it was a genuine user-turn message asking what the model was trying to do,
// which forced it to articulate the goal and pick something else. Capped
// like the other nudge streaks so an unattended session doesn't manufacture
// user turns indefinitely if even that doesn't land.
const HARD_BLOCK_REFLECTION_STREAK_CAP = 2;

// Tool-agnostic pace signal: consecutive tool calls - of any name, with any
// arguments - since the last successful mutation (isMutationToolName) or the
// last update_card call, whichever is more recent. Deliberately computed
// from tool name alone, with no inspection of command text or arguments:
// traced evidence from a SWE-bench pilot run (sympy__sympy-15345, card
// variant, all 3 repeats) showed the agent looping 158-215 tool calls in one
// implement turn, almost entirely `python -c "..."` introspection one-liners
// probing a slightly different attribute each time (.printmethod, then
// .__class__, then ._print) - never byte-identical, so the exact-signature
// hard block (HARD_BLOCK_REPEAT_THRESHOLD above) only caught short
// sub-bursts, and the near-duplicate bash-pattern detector (bashPatternKey
// below) never engaged at all, since it only recognizes grep/rg/ag/find by
// deliberate design (see src/core/command-signature.ts). Neither generalizes
// to arbitrary exploration tools, and hand-writing a parser per tool is an
// unbounded, losing task - so this trigger asks nothing about what a call
// did, only how many calls have happened without one being a mutation or a
// recorded update_card. It would fire identically whether the model were
// exploring with grep, python -c, duckdb, curl, or anything else. Set a
// little above CARD_ACTIVITY_NUDGE_THRESHOLD (10): that counter only
// increments for a fixed allowlist of known tool names, so this coarser,
// name-agnostic signal would otherwise fire even sooner on a mix of tool
// names it doesn't recognize.
const PROGRESS_STREAK_NUDGE_THRESHOLD = 12;
// This is a heuristic signal about pace, not a certainty that any individual
// call was redundant, so unlike the hard-block mechanisms above it stays a
// soft, non-blocking nudge - the call still executes. Capped the same way
// CARD_NUDGE_STREAK_CAP caps the card-activity nudge, so an unattended
// session doesn't get nagged indefinitely if the model doesn't respond to
// it; kept as its own constant rather than reusing CARD_NUDGE_STREAK_CAP
// since this is an independently tunable concern (self-assessment of
// progress, not forcing a recorded finding).
const PROGRESS_STREAK_NUDGE_STREAK_CAP = 2;

const READ_TOOL_NAMES = new Set(["read", "view_file"]);

// Line range a read-like call would return, as a half-open [start, end)
// interval, or undefined if this call isn't a path+offset/limit read we can
// reason about. Offset defaults to line 1 (matches observed 1-indexed
// argument values); a missing limit means "to end of file", modeled as a
// very large end so it only shows as covered by an equally-unbounded prior
// read, never falsely satisfied by a small bounded one.
function readRange(
  toolName: string,
  input: Record<string, unknown>,
): { path: string; range: Interval } | undefined {
  if (!READ_TOOL_NAMES.has(toolName.toLocaleLowerCase())) return undefined;
  const path = typeof input.path === "string" ? input.path : undefined;
  if (!path) return undefined;
  const offset =
    typeof input.offset === "number" && Number.isFinite(input.offset)
      ? input.offset
      : 1;
  const limit =
    typeof input.limit === "number" &&
    Number.isFinite(input.limit) &&
    input.limit > 0
      ? input.limit
      : Number.MAX_SAFE_INTEGER - offset;
  return { path, range: [offset, offset + limit] };
}

const BASH_TOOL_NAMES = new Set(["bash", "shell", "execute_bash"]);

// Normalized `${verb}:${pattern}` key for a bash call this project knows how
// to fuzzy-match, or undefined if it isn't a search-style command
// `commandSignature` recognizes (see src/core/command-signature.ts for the
// allow-list and why it's kept narrow).
function bashPatternKey(
  toolName: string,
  input: Record<string, unknown>,
): string | undefined {
  if (!BASH_TOOL_NAMES.has(toolName.toLocaleLowerCase())) return undefined;
  const command = typeof input.command === "string" ? input.command : "";
  const parsed = commandSignature(command);
  return parsed ? `${parsed.verb}:${parsed.pattern}` : undefined;
}

function positiveInteger(value: unknown, fallback: number): number {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function branchMessages(entries: SessionEntry[]): AgentMessage[] {
  let start = 0;
  entries.forEach((entry, index) => {
    if (entry.type !== "custom" || entry.customType !== ANCHOR_ENTRY_TYPE)
      return;
    const details = entry.data as TaskAnchorDetails | undefined;
    if (!details?.reset) return;
    const precedingUser = entries
      .slice(0, index)
      .findLastIndex(
        (candidate) =>
          candidate.type === "message" && candidate.message.role === "user",
      );
    start = precedingUser >= 0 ? precedingUser : index + 1;
  });
  return entries
    .slice(start)
    .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
}

interface TurnPin {
  key: number;
  sourceLength: number;
  first: string;
  boundary: string;
  messages: AgentMessage[];
  card: string;
  status: string;
  timestamp: number;
  retiredMessages: number;
  retiredTurns: number;
  retired: ProjectionAudit["retired"];
}

// A turn is identified by how many user messages the scoped history holds;
// steer messages are custom entries, so they stay inside the turn.
function turnPinKey(messages: AgentMessage[]): number {
  return messages.filter((message) => message.role === "user").length;
}

// Pi structuredClones messages before every context event, so identity is
// lost between requests; compare serialized content instead.
function messageFingerprint(message: AgentMessage | undefined): string {
  return message ? JSON.stringify(message) : "";
}

export default function agentContextCard(pi: ExtensionAPI): void {
  let anchor: TaskAnchor = emptyAnchor();
  let currentTurn = 0;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  let latestRequest = "";
  let previousTurnSettled = false;
  let lastCard = "";
  let lastStatus = "";
  // What the first provider request of the current user turn sent. Later
  // requests in the same turn resend it unchanged plus the raw messages added
  // since, so every request extends the previous one and the provider's
  // prefix cache can read it back. Retirement and card changes wait for the
  // next user turn. The fresh projection still drives hotEvidence and audit.
  let turnPin: TurnPin | undefined;
  let lastAudit: ProjectionAudit | undefined;
  let taskId: string | undefined;
  let plan: PinnedPlan | undefined;
  let planCandidate: PlanCandidate | undefined;
  let resumedExecution: ExecutionJournal = emptyExecutionJournal();
  let resumedProvenance: RepositoryProvenance | undefined;
  let planningTurn = false;
  let turnMutated = false;
  // True once this turn's first before_provider_request has actually been
  // sent. The forced-tool_choice path below must never engage on that very
  // first request - it's the model's only chance to produce a free-text
  // reply for this turn, and forcing tool_choice there suppresses that
  // reply into thinking content / the forced call's own arguments instead
  // of showing it, so the model ends up redoing the same analysis from
  // scratch once steered back (confirmed against a live trace - see
  // docs/notes/token-waste-strategy-2026-08-14.md). Mirrors the same
  // "don't preempt a turn that hasn't produced anything yet" discipline the
  // turn_end nudge below already applies via previousTurnSettled, just at
  // the finer request grain forcing itself operates at, since a turn can
  // span several provider requests before it settles.
  let hasSentProviderRequestThisTurn = false;
  let cardState: CardState = emptyCardState();
  let cardActivitySinceUpdate = 0;
  let cardNudgeStreak = 0;
  let forceNudgeStreak = 0;
  // Consecutive tool calls since the last successful mutation or
  // update_card call - see PROGRESS_STREAK_NUDGE_THRESHOLD above. Kept
  // separate from cardActivitySinceUpdate on purpose: that counter exists to
  // force *recording* findings via update_card and only counts a fixed
  // allowlist of known tool names; this one exists to prompt
  // *self-assessment of progress* and counts every tool call regardless of
  // name. They currently key off similar "has real work happened" signals
  // but must stay independently tunable.
  let progressStreak = 0;
  let progressStreakNudgeStreak = 0;
  // True from the moment a forced update_card tool_choice is issued until
  // that call actually lands, so the tool's own handler can tell a real
  // response from a no-op one - forcing only compels the call, not its
  // content, so a thin response shouldn't reset the streaks as if it had
  // resolved anything.
  let awaitingForcedSubstance = false;
  // Set at tool_execution_start, consumed and deleted at tool_execution_end,
  // since that event carries no args of its own to recompute this from.
  const pendingReadRanges = new Map<
    string,
    { path: string; range: Interval } | undefined
  >();
  // This fires at the tool_call stage, before the call has even run, so it
  // has no notion of success/failure yet and doesn't need one: the same
  // exact signature arriving a second consecutive time is blocked outright,
  // whether it succeeded or failed the first time.
  let lastAttemptedCallSignature: string | undefined;
  let consecutiveAttemptCount = 0;
  // How many times we've escalated the hard-block refusal for the *current*
  // stuck signature with a real user-turn message rather than just the
  // tool-result refusal text. Resets whenever the attempted signature
  // changes, mirroring consecutiveAttemptCount.
  let hardBlockReflectionStreak = 0;
  // Union of line ranges successfully read from each path so far, keyed by
  // path. Traced evidence from a live run: a model oscillating between
  // overlapping windows of the same 996-line file made 27 reads, no two
  // with the same offset/limit, so consecutiveAttemptCount above never saw
  // a repeated signature and the hard block never engaged even once. A read
  // whose entire requested range is already inside this union is redundant
  // regardless of its exact arguments.
  const readCoverage = new Map<string, Interval[]>();
  // Consecutive redundant-by-containment read count per path. Deliberately
  // separate from consecutiveAttemptCount: containment isn't about the
  // immediately preceding call being identical, it's about this path's
  // cumulative known content already including everything the new call
  // would return, so an interleaved read of a *different* path must not
  // reset it - only a read of this same path that actually extends its
  // coverage should.
  const containedRepeatCounts = new Map<string, number>();
  // Mirrors hardBlockReflectionStreak, but per path for the same reason
  // containedRepeatCounts is per path rather than global.
  const containedReflectionStreaks = new Map<string, number>();
  // Consecutive count of bash calls that normalize to the same
  // `${verb}:${pattern}` key (see bashPatternKey), keyed per that
  // normalized key rather than globally - the same reasoning as
  // containedRepeatCounts: an interleaved bash call under a different key
  // must not reset this key's count, and two genuinely different search
  // patterns sharing a verb get independent keys and never interact.
  // Deliberately not merged with the exact-signature counters above: a
  // command's output isn't provably safe to treat as redundant just because
  // its pattern repeats (unlike a read's content), so this only ever feeds
  // the block-and-reflect path, never the success cache.
  const bashPatternCounts = new Map<string, number>();
  // Mirrors containedReflectionStreaks, same per-key reasoning.
  const bashPatternReflectionStreaks = new Map<string, number>();
  // Global by default; overridable so tests never touch the real user
  // profile directory.
  const sessionStore = new SessionCardStore(
    process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR,
  );

  const sessionIdOf = (ctx: ExtensionContext): string | undefined => {
    const sessionManager = ctx.sessionManager as
      { getSessionId?: () => string } | undefined;
    try {
      return sessionManager?.getSessionId?.();
    } catch {
      return undefined;
    }
  };

  const taskAudit = (
    operation: TaskStateAudit["operation"],
    status: TaskStateAudit["status"],
    detail?: string,
  ): void =>
    pi.appendEntry<TaskStateAudit>(TASK_STATE_AUDIT_ENTRY_TYPE, {
      operation,
      status,
      taskId,
      detail,
      timestamp: new Date().toISOString(),
    });

  const persistCardState = (): void => {
    pi.appendEntry<CardStateDetails>(CARD_STATE_ENTRY_TYPE, {
      state: cardState,
    });
  };

  const resetCardState = (): void => {
    cardState = emptyCardState();
    cardActivitySinceUpdate = 0;
    cardNudgeStreak = 0;
    forceNudgeStreak = 0;
    progressStreak = 0;
    progressStreakNudgeStreak = 0;
    awaitingForcedSubstance = false;
    lastAttemptedCallSignature = undefined;
    consecutiveAttemptCount = 0;
    hardBlockReflectionStreak = 0;
    readCoverage.clear();
    containedRepeatCounts.clear();
    containedReflectionStreaks.clear();
    bashPatternCounts.clear();
    bashPatternReflectionStreaks.clear();
    turnPin = undefined;
  };

  pi.registerFlag("context-card-recent-turns", {
    description: "Recent user turns retained verbatim (default: 2)",
    type: "string",
    default: "2",
  });
  pi.registerFlag("context-card-audit", {
    description:
      "Persist projection metrics outside model context: off or on (default: on)",
    type: "string",
    default: "on",
  });
  pi.registerFlag("context-card-plan-projection", {
    description:
      "Pinned-plan projection: full or phase-aware (experimental; default: full)",
    type: "string",
    default: "full",
  });
  pi.registerFlag("context-card-plan-framing", {
    description:
      "Planning-constraint framing: off or scope-note (experimental; default: off)",
    type: "string",
    default: "off",
  });

  const planPhaseFramingMode = (): PlanPhaseFramingMode =>
    pi.getFlag("context-card-plan-framing") === "scope-note"
      ? "scope-note"
      : "off";

  pi.registerFlag("context-card-steering", {
    description:
      "Model-facing steering (update_card tool, forced tool_choice, nudges, repeat-call blocks): on or off (projection only; default: on)",
    type: "string",
    default: "on",
  });

  const planProjectionMode = (): PlanProjectionMode =>
    pi.getFlag("context-card-plan-projection") === "phase-aware"
      ? "phase-aware"
      : "full";

  // Read at every decision point, never cached at load: Pi applies CLI flag
  // values only after every extension has loaded, so at load time getFlag
  // still returns the default. That is also why update_card is registered
  // unconditionally below and then removed from the active tool set at
  // session_start when steering is off, rather than never registered.
  const steeringMode = (): SteeringMode =>
    pi.getFlag("context-card-steering") === "off" ? "off" : "on";
  const steeringOff = (): boolean => steeringMode() === "off";

  const deactivateCardTool = (): void => {
    if (!steeringOff()) return;
    const active = pi.getActiveTools();
    if (active.includes("update_card"))
      pi.setActiveTools(active.filter((name) => name !== "update_card"));
  };

  const reconstruct = (ctx: ExtensionContext): void => {
    anchor = emptyAnchor();
    taskId = undefined;
    const branch = ctx.sessionManager.getBranch();
    plan = undefined;
    planCandidate = undefined;
    resumedExecution = emptyExecutionJournal();
    resumedProvenance = undefined;
    cardState = emptyCardState();
    cardActivitySinceUpdate = 0;
    cardNudgeStreak = 0;
    forceNudgeStreak = 0;
    progressStreak = 0;
    progressStreakNudgeStreak = 0;
    awaitingForcedSubstance = false;
    pendingReadRanges.clear();
    lastAttemptedCallSignature = undefined;
    consecutiveAttemptCount = 0;
    hardBlockReflectionStreak = 0;
    readCoverage.clear();
    containedRepeatCounts.clear();
    containedReflectionStreaks.clear();
    bashPatternCounts.clear();
    bashPatternReflectionStreaks.clear();
    for (const entry of branch) {
      if (entry.type !== "custom" || entry.customType !== ANCHOR_ENTRY_TYPE)
        continue;
      const details = entry.data as TaskAnchorDetails | undefined;
      if (details?.anchor) anchor = details.anchor;
      if (details?.taskId !== undefined) taskId = details.taskId;
    }
    for (const entry of branch) {
      if (entry.type !== "custom") continue;
      if (entry.customType === PLAN_ENTRY_TYPE) {
        const details = entry.data as PlanStateDetails | undefined;
        taskId = details?.taskId;
        plan = details?.plan;
        planCandidate = details?.candidate;
      }
      if (entry.customType === RESUME_ENTRY_TYPE) {
        const details = entry.data as ResumeStateDetails | undefined;
        if (!details?.snapshot) continue;
        taskId = details.snapshot.taskId;
        resumedExecution = details.snapshot.execution;
        resumedProvenance = details.snapshot.provenance;
      }
      if (entry.customType === CARD_STATE_ENTRY_TYPE) {
        const details = entry.data as CardStateDetails | undefined;
        if (details?.state) cardState = details.state;
      }
    }
    const messages = branchMessages(branch);
    currentTurn = messages.filter((message) => message.role === "user").length;
    latestRequest =
      messages
        .filter((message) => message.role === "user")
        .map((message) => taskGoalFromInput(messageText(message)))
        .filter(Boolean)
        .at(-1) ?? anchor.goal;
    const assistant = messages.findLast(
      (message) => message.role === "assistant",
    );
    previousTurnSettled =
      assistant?.role === "assistant" && assistant.stopReason === "stop";
  };

  const persistPlanState = (): void =>
    pi.appendEntry<PlanStateDetails>(PLAN_ENTRY_TYPE, {
      taskId,
      plan,
      candidate: planCandidate,
    });

  const saveSessionCard = async (ctx: ExtensionContext): Promise<void> => {
    if (!anchor.goal) return;
    const sessionId = sessionIdOf(ctx);
    if (!sessionId) return;
    const current = buildExecutionJournal(
      normalizeMessages(branchMessages(ctx.sessionManager.getBranch())),
    );
    const snapshot: TaskSnapshot = {
      schemaVersion: 1,
      sessionId,
      taskId,
      anchor,
      plan,
      candidate: planCandidate,
      execution: mergeExecutionJournals(resumedExecution, current),
      provenance: resumedProvenance
        ? repositoryProvenance(ctx.cwd)
        : { ...repositoryIdentity(ctx.cwd), worktree: "unused" },
      cardState: {
        pending: [...cardState.pending],
        findings: cardState.findings.map((finding) => ({
          topic: finding.topic,
          detail: finding.detail,
        })),
      },
      updatedAt: new Date().toISOString(),
    };
    try {
      await sessionStore.save(snapshot);
      taskAudit("save", "success");
    } catch (error) {
      taskAudit("save", "failed", String(error));
    }
  };

  const runtimeCard = (
    ctx: ExtensionContext,
    normalized: ReturnType<typeof normalizeMessages>,
    hotEvidence: EvidenceLease[] = [],
  ) => {
    const currentExecution = buildExecutionJournal(normalized);
    const priorExecution = unresolvedPriorExecution(
      resumedExecution,
      currentExecution,
    );
    const hasPriorExecution =
      priorExecution.changes.length > 0 || priorExecution.failures.length > 0;
    const repoIdentity: RepositoryIdentity = repositoryIdentity(ctx.cwd);
    const resumedProvenanceCheck = resumedProvenance
      ? { resumedProvenance, currentProvenance: repositoryProvenance(ctx.cwd) }
      : undefined;
    return buildRuntimeCard(
      ctx.cwd,
      anchor.goal,
      normalized,
      {
        taskId,
        plan,
        resumed:
          hasPriorExecution && resumedProvenanceCheck
            ? {
                execution: priorExecution,
                repositoryChanged: !sameRepositoryState(
                  resumedProvenanceCheck.resumedProvenance,
                  resumedProvenanceCheck.currentProvenance,
                ),
              }
            : undefined,
      },
      {
        pending: cardState.pending,
        findings: cardState.findings,
        filesRead: hotEvidence,
        repo: repoIdentity,
      },
    );
  };

  const persistAnchor = (text: string, reset: boolean): boolean => {
    const next = createTaskAnchor(text, currentTurn);
    if (!next.goal) return false;
    anchor = next;
    pi.appendEntry<TaskAnchorDetails>(ANCHOR_ENTRY_TYPE, {
      anchor,
      reset,
      taskId,
    });
    return true;
  };

  const resumeFromSessionCard = async (
    ctx: ExtensionContext,
  ): Promise<void> => {
    if (anchor.goal) return;
    const sessionId = sessionIdOf(ctx);
    if (!sessionId) return;
    const loaded = await sessionStore.load(sessionId);
    if (loaded.status === "success") {
      const snapshot = loaded.snapshot;
      anchor = snapshot.anchor;
      taskId = snapshot.taskId;
      plan = snapshot.plan;
      planCandidate = snapshot.candidate;
      resumedExecution = snapshot.execution;
      resumedProvenance = snapshot.provenance;
      cardState = snapshot.cardState ?? emptyCardState();
      pi.appendEntry<ResumeStateDetails>(RESUME_ENTRY_TYPE, { snapshot });
      pi.appendEntry<TaskAnchorDetails>(ANCHOR_ENTRY_TYPE, {
        anchor,
        reset: true,
        taskId,
      });
      persistPlanState();
      persistCardState();
      taskAudit(
        "load",
        "success",
        `sessionId=${sessionId}; reason=session-restart`,
      );
    } else if (loaded.status === "corrupt") {
      taskAudit(
        "load",
        "corrupt",
        `sessionId=${sessionId}; detail=${loaded.detail}`,
      );
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    deactivateCardTool();
    reconstruct(ctx);
    await resumeFromSessionCard(ctx);
    try {
      const removed = await sessionStore.collectGarbage();
      if (removed) taskAudit("gc", "success", `${removed} expired card(s)`);
    } catch (error) {
      taskAudit("gc", "failed", String(error));
    }
    const branch = ctx.sessionManager.getBranch();
    taskAudit(
      "session",
      "info",
      `sessionId=${sessionIdOf(ctx) ?? "unknown"}; branchEntries=${branch.length}; branchMessages=${branchMessages(branch).length}`,
    );
  });
  pi.on("session_tree", async (_event, ctx) => {
    reconstruct(ctx);
    const branch = ctx.sessionManager.getBranch();
    taskAudit(
      "session",
      "info",
      `tree sessionId=${sessionIdOf(ctx) ?? "unknown"}; branchEntries=${branch.length}; branchMessages=${branchMessages(branch).length}`,
    );
  });
  pi.on("input", async (event) => {
    const requestedId = taskIdFromInput(event.text);

    planningTurn = isPlanningRequest(event.text);
    turnMutated = false;
    // Turn boundary: whatever exploration streak built up in a turn that's
    // now concluding no longer indicates a stuck-in-a-loop turn - the model
    // reached a natural stopping point and produced a reply, so the next
    // turn starts the pace signal fresh, mirroring turnMutated's reset here.
    progressStreak = 0;
    progressStreakNudgeStreak = 0;
    hasSentProviderRequestThisTurn = false;
    if (planCandidate && !planningTurn) {
      plan = promotePlan(planCandidate, plan);
      planCandidate = undefined;
      persistPlanState();
    }

    if (!anchor.goal) {
      if (!taskId) {
        taskId = requestedId;
      }
      persistAnchor(event.text, true);
    }
    latestRequest = taskGoalFromInput(event.text);
    previousTurnSettled = false;
  });
  pi.on("before_agent_start", (event, ctx) => {
    // hasUI is false exactly when no dialog-capable UI exists for anyone to
    // answer through (print/json/headless runs) - true in tui and rpc modes,
    // where a real person genuinely might be on the other end. Only in the
    // former case is "there is no user" actually a fact rather than a
    // guess, so only append there - telling an interactive session there's
    // no one to ask would be wrong, not just unnecessary.
    taskAudit(
      "session",
      "info",
      `before_agent_start fired; ctx.hasUI=${ctx.hasUI}; ctx.mode=${ctx.mode}`,
    );
    if (ctx.hasUI || steeringOff()) return undefined;
    // "Act, don't just describe" is the right push for an implementation
    // turn, but it directly contradicts a planning turn's own instruction to
    // produce a plan and not touch files - a model caught between the two
    // has nothing but investigation tools left to call, and no clear signal
    // that concluding with a plain text plan (its only remaining valid
    // action) counts as "acting" rather than "only describing it in text".
    // That contradiction was observed driving exactly this: a plan turn that
    // fully identified the correct fix across several update_card findings,
    // then kept re-running the same verification check dozens of times
    // instead of ever concluding.
    const actionGuidance = planningTurn
      ? "This turn asks only for a plan - concluding with a text-only plan once your investigation is complete is the correct final action here, not a case of 'only describing it in text' or 'asking whether to proceed'. Do not call a file-modifying tool in this turn."
      : "Once you've identified a fix, make it directly with the appropriate tool call rather than only describing it in text or asking whether to proceed.";
    return {
      systemPrompt: `${event.systemPrompt}\n\nThis session is running unattended: no user is available to answer questions or confirm actions before you take them. ${actionGuidance}`,
    };
  });
  pi.on("tool_call", (event) => {
    // Passive mode never blocks a call or injects a reflection message.
    if (steeringOff()) return undefined;
    const name = event.toolName.toLocaleLowerCase();
    if (
      name === "update_card" ||
      name === "card" ||
      name === "card_new" ||
      name === "card_reset"
    )
      return undefined;
    const signature = `${event.toolName}:${JSON.stringify(event.input)}`;
    const isRepeatAttempt = signature === lastAttemptedCallSignature;
    consecutiveAttemptCount = isRepeatAttempt ? consecutiveAttemptCount + 1 : 1;
    lastAttemptedCallSignature = signature;
    if (!isRepeatAttempt) hardBlockReflectionStreak = 0;

    const read = readRange(event.toolName, event.input);
    if (read) {
      // Whether this path's read is stale is not this adapter's call to
      // make - src/core/projection.ts's hotEvidence already computes it
      // correctly, mutation-gated with the same grace boundary the rest of
      // the retirement system uses, over the actual conversation instead of
      // this adapter's own local bookkeeping. A lease that's absent or
      // "consumed" means a mutation of this path has landed since; treat
      // locally-recorded coverage as void rather than maintaining a second,
      // independent notion of staleness that has to be kept in sync by
      // hand (see the comment on nextCount below for what happened the one
      // time this adapter tried to track mutation-staleness itself).
      const lease = (lastAudit?.hotEvidence ?? []).find(
        (candidate) => candidate.path === read.path,
      );
      const staleFromMutation = !lease || lease.state === "consumed";
      if (staleFromMutation) {
        readCoverage.delete(read.path);
        containedRepeatCounts.delete(read.path);
        containedReflectionStreaks.delete(read.path);
      }
      const covered = readCoverage.get(read.path) ?? [];
      if (covered.length > 0 && isFullyCovered(covered, read.range)) {
        const nextCount = (containedRepeatCounts.get(read.path) ?? 0) + 1;
        containedRepeatCounts.set(read.path, nextCount);
        // This counter only increments once a read is already fully
        // covered, so - unlike consecutiveAttemptCount and bashPatternCounts,
        // which both count the establishing occurrence itself as 1 - its
        // first increment already corresponds to the *second* time this
        // content has been requested. Comparing it to
        // HARD_BLOCK_REPEAT_THRESHOLD directly, as the other two do, silently
        // grants one extra free real re-execution here that they don't grant
        // elsewhere. Traced live in a real mycoder SWE-bench run
        // (sympy__sympy-15345, 2026-09-27): the model read
        // sympy/printing/mathematica.py in full three times before this
        // finally blocked - the first two both executed for real and
        // returned the actual file content again, which is exactly what
        // tightening this threshold to 2 was supposed to prevent.
        if (nextCount >= HARD_BLOCK_REPEAT_THRESHOLD - 1) {
          taskAudit(
            "forcing",
            "info",
            `blocked contained-range repeat read at tool_call stage; path=${read.path}; count=${nextCount}`,
          );
          const streak = containedReflectionStreaks.get(read.path) ?? 0;
          if (streak < HARD_BLOCK_REFLECTION_STREAK_CAP) {
            containedReflectionStreaks.set(read.path, streak + 1);
            pi.sendUserMessage(
              `You just requested ${read.path} again, and every line of what you asked for is already something you read earlier in this conversation - look back at your own prior reads of this file instead of requesting it again. Stop and answer this first, in plain text: what specific information are you still missing from this file, and where in it do you expect to find that you haven't already looked? Once you've answered that, either request a genuinely different range of this file, or move on to a different action.`,
              { deliverAs: "steer" },
            );
          }
          return {
            block: true,
            reason:
              "Every line this call requested has already been returned by an earlier read of the same path in this conversation, under different offset/limit arguments - it is refused as redundant rather than executed again. Look back at the earlier read(s) of this file instead of retrying. If you need content this file doesn't have, take a genuinely different action.",
          };
        }
      } else {
        containedRepeatCounts.set(read.path, 0);
      }
    }

    // Only calls whose full signature differs from the immediately
    // preceding attempt are counted here - a byte-identical repeat is
    // already the exact-signature hard block's job below, whose message
    // ("the exact same arguments again") is accurate for that case; this
    // mechanism exists specifically for the case that check misses, where
    // the pattern repeats but the surrounding arguments genuinely vary.
    const patternKey = isRepeatAttempt
      ? undefined
      : bashPatternKey(event.toolName, event.input);
    if (patternKey) {
      const nextCount = (bashPatternCounts.get(patternKey) ?? 0) + 1;
      bashPatternCounts.set(patternKey, nextCount);
      if (nextCount >= HARD_BLOCK_REPEAT_THRESHOLD) {
        taskAudit(
          "forcing",
          "info",
          `blocked near-duplicate search command at tool_call stage; pattern=${patternKey}; count=${nextCount}`,
        );
        const streak = bashPatternReflectionStreaks.get(patternKey) ?? 0;
        if (streak < HARD_BLOCK_REFLECTION_STREAK_CAP) {
          bashPatternReflectionStreaks.set(patternKey, streak + 1);
          pi.sendUserMessage(
            `You've now run a search with the same pattern (${patternKey}) again, only varying the surrounding arguments (e.g. which files it's scoped to) - that's not a new search, it's the same one repeated. Stop and answer this first, in plain text: what did the earlier run of this search already tell you, and what specifically are you still trying to find that a broader or narrower search of the same pattern would answer? Once you've answered that, either act on what you already found, or search for something genuinely different.`,
            { deliverAs: "steer" },
          );
        }
        return {
          block: true,
          reason:
            "This search pattern has already been run once, with only the surrounding arguments (e.g. target files) varying - it is refused as a near-duplicate rather than executed again. Use the results you already have instead of re-running the same search.",
        };
      }
    }

    if (consecutiveAttemptCount < HARD_BLOCK_REPEAT_THRESHOLD) return undefined;
    taskAudit(
      "forcing",
      "info",
      `blocked repeated call at tool_call stage; count=${consecutiveAttemptCount}`,
    );
    if (hardBlockReflectionStreak < HARD_BLOCK_REFLECTION_STREAK_CAP) {
      hardBlockReflectionStreak++;
      pi.sendUserMessage(
        `You just tried to call ${event.toolName} with the exact same arguments again, and it's being refused every time. Stop and answer this first, in plain text: what are you actually trying to achieve right now, and why did you expect repeating that exact call to get you there? Once you've answered that, either call update_card if it's already satisfied, or take a genuinely different action toward it - not this call again.`,
        { deliverAs: "steer" },
      );
    }
    return {
      block: true,
      reason:
        "This exact call has already been made in a row with no new arguments and is being blocked - steering the model away from it did not work, so it is refused outright rather than executed again. Do not retry it verbatim. Check it against your pending list: if it already satisfies a pending item, call update_card to drop or complete that item; otherwise take a genuinely different action.",
    };
  });
  pi.on("tool_execution_start", (event) => {
    pendingReadRanges.set(
      event.toolCallId,
      readRange(event.toolName, event.args ?? {}),
    );
  });
  pi.on("tool_execution_end", (event) => {
    const pendingRead = pendingReadRanges.get(event.toolCallId);
    pendingReadRanges.delete(event.toolCallId);
    if (pendingRead && !event.isError) {
      const priorCoverage = readCoverage.get(pendingRead.path) ?? [];
      // Only a read that actually extends this path's known coverage is
      // real progress. A contained repeat that executed anyway (its streak
      // was still below the block threshold) must not reset the streak
      // that's specifically counting contained repeats - resetting it here
      // would let the count restart every round and never reach the
      // threshold at all.
      if (!isFullyCovered(priorCoverage, pendingRead.range)) {
        containedRepeatCounts.set(pendingRead.path, 0);
        containedReflectionStreaks.set(pendingRead.path, 0);
      }
      readCoverage.set(
        pendingRead.path,
        mergeInterval(priorCoverage, pendingRead.range),
      );
    }
    const name = event.toolName.toLocaleLowerCase();
    const isCardToolCall = [
      "update_card",
      "card",
      "card_new",
      "card_reset",
    ].includes(name);
    // Tool-agnostic progress streak (see PROGRESS_STREAK_NUDGE_THRESHOLD):
    // classified purely by tool name, independent of event.isError below
    // except that only a *successful* mutation counts as real progress - a
    // failed edit/write attempt is not a mutation that happened, so it falls
    // through to the "neither" branch and still counts toward the streak,
    // same as a failed exploratory call would.
    if (!event.isError && isMutationToolName(event.toolName)) {
      turnMutated = true;
      progressStreak = 0;
      progressStreakNudgeStreak = 0;
    } else if (isCardToolCall) {
      progressStreak = 0;
      progressStreakNudgeStreak = 0;
    } else {
      progressStreak++;
      if (
        !steeringOff() &&
        progressStreak >= PROGRESS_STREAK_NUDGE_THRESHOLD &&
        anchor.goal &&
        progressStreakNudgeStreak < PROGRESS_STREAK_NUDGE_STREAK_CAP
      ) {
        taskAudit(
          "forcing",
          "info",
          `progress self-assessment nudge fired; streak=${progressStreak}`,
        );
        pi.sendUserMessage(
          `You've made ${progressStreak} tool calls in a row without any file change or recorded finding (no edit/write/apply_patch, and no update_card call, since). Stop and answer this first, in plain text: are you making real progress toward the goal, or repeating exploration in a different form each time? State plainly what you're still trying to find and why continuing this way will get you there, or change approach.`,
          { deliverAs: "steer" },
        );
        progressStreakNudgeStreak++;
      }
    }
    if (event.isError) return;
    if (isCardToolCall) return;
    if (name === "bash") {
      const args =
        event.result && typeof event.result === "object"
          ? (event.result as { args?: Record<string, unknown> })
          : undefined;
      const command =
        args?.args && typeof args.args.command === "string"
          ? args.args.command
          : "";
      const looksReadOnly =
        /\b(?:cat|less|more|head|tail|find|ls|grep|rg|wc|stat|file)\b/i.test(
          command,
        ) && !/&&|;|\|.*(?:>|tee)/i.test(command);
      const looksDiscovery = /(?:^|\s)(?:find|ls|grep|rg|tree)\b/i.test(
        command,
      );
      if (looksReadOnly || looksDiscovery) cardActivitySinceUpdate++;
      return;
    }
    if (
      [
        "read",
        "view_file",
        "find",
        "search",
        "grep",
        "glob",
        "list",
        "edit",
        "write",
        "apply_patch",
      ].includes(name)
    ) {
      cardActivitySinceUpdate++;
      if (["read", "view_file"].includes(name)) {
        const resultText = event.result
          ? messageText(event.result as AgentMessage)
          : "";
        if (resultText.length > COSTLY_READ_CHARS) {
          // A big read is worth distilling before anything else happens -
          // push straight past the generic activity threshold instead of
          // waiting for it to accumulate on its own, so the nudge/force
          // machinery below engages on the very next opportunity.
          cardActivitySinceUpdate = Math.max(
            cardActivitySinceUpdate,
            CARD_ACTIVITY_NUDGE_THRESHOLD + 1,
          );
        }
      }
    }
  });
  pi.on("turn_end", async (event, ctx) => {
    previousTurnSettled =
      event.message.role === "assistant" && event.message.stopReason === "stop";
    if (previousTurnSettled && planningTurn && !turnMutated) {
      const content = messageText(event.message).trim();
      if (content) {
        const { splitPlanContent } = await import("../core/continuity");
        const { body, scopeNotes } = splitPlanContent(content);
        planCandidate = {
          content: body,
          scopeNotes,
          sourceTurn: currentTurn,
          capturedAt: new Date().toISOString(),
        };
        persistPlanState();
      }
    }
    if (previousTurnSettled) {
      currentTurn++;
      await saveSessionCard(ctx);
      if (steeringOff()) return;
      // Threshold of 10 meaningful read/search/write tool calls since the last
      // successful update_card balances silent context loss against nagging.
      if (
        cardActivitySinceUpdate > CARD_ACTIVITY_NUDGE_THRESHOLD &&
        anchor.goal &&
        cardNudgeStreak < CARD_NUDGE_STREAK_CAP
      ) {
        pi.sendMessage(
          {
            customType: CARD_NUDGE_MESSAGE_TYPE,
            content:
              "You have done meaningful work without updating the agent context card. Call update_card now (with any findings or pending items since the last update) or call it with the existing fields unchanged to confirm nothing new is worth recording. The card is the only memory that survives between turns.",
            display: false,
          },
          { deliverAs: "steer", triggerTurn: true },
        );
        cardNudgeStreak++;
      } else if (
        cardActivitySinceUpdate > CARD_ACTIVITY_NUDGE_THRESHOLD &&
        cardNudgeStreak >= CARD_NUDGE_STREAK_CAP
      ) {
        taskAudit(
          "session",
          "skipped",
          `card update nudge cap reached (${CARD_NUDGE_STREAK_CAP}); activity=${cardActivitySinceUpdate}`,
        );
      }
    }
  });
  pi.on("session_shutdown", async (_event, ctx) => saveSessionCard(ctx));

  pi.on("context", async (event, ctx) => {
    const withoutCards = event.messages.filter(
      (message) =>
        !(
          message.role === "custom" &&
          (message.customType === CARD_MESSAGE_TYPE ||
            message.customType === STATUS_MESSAGE_TYPE)
        ),
    );
    if (!anchor.goal) {
      const firstRequest = withoutCards.findLast(
        (message) => message.role === "user",
      );
      if (firstRequest)
        anchor = createTaskAnchor(messageText(firstRequest), currentTurn);
    }
    const scoped = scopeMessagesToGoal(withoutCards, anchor.goal);
    const normalized = normalizeMessages(scoped);
    const keepRecentTurns = positiveInteger(
      pi.getFlag("context-card-recent-turns"),
      2,
    );
    const projection = projectContext(normalized, keepRecentTurns);
    const pinKey = turnPinKey(scoped);
    const pinned =
      turnPin &&
      turnPin.key === pinKey &&
      scoped.length >= turnPin.sourceLength &&
      messageFingerprint(scoped[0]) === turnPin.first &&
      messageFingerprint(scoped[turnPin.sourceLength - 1]) === turnPin.boundary
        ? turnPin
        : undefined;
    let card = runtimeCard(ctx, normalized, projection.hotEvidence);
    const violations = checkCardInvariants(card);
    if (
      violations.some((v) => v.rule === "stale-plan-directive") &&
      card.plan
    ) {
      const { body } = extractPhaseLimitedDirectives(card.plan.content);
      card = {
        ...card,
        plan: { ...card.plan, content: body },
      };
    }
    lastCard =
      pinned?.card ??
      formatContextCard(card, {
        planProjectionMode: planProjectionMode(),
        planPhaseFramingMode: planPhaseFramingMode(),
      });
    lastStatus = pinned?.status ?? formatCardStatus(card);
    const projectedMessages = pinned
      ? [...pinned.messages, ...scoped.slice(pinned.sourceLength)]
      : projection.messages;
    const timestamp = pinned?.timestamp ?? Date.now();
    if (!pinned && scoped.length)
      turnPin = {
        key: pinKey,
        sourceLength: scoped.length,
        first: messageFingerprint(scoped[0]),
        boundary: messageFingerprint(scoped[scoped.length - 1]),
        messages: projection.messages,
        card: lastCard,
        status: lastStatus,
        timestamp,
        retiredMessages: projection.retiredMessages,
        retiredTurns: projection.retiredTurns,
        retired: projection.retired,
      };
    const retiredNotes =
      card.plan?.scopeNotes &&
      planPhaseFramingState(card, {
        planPhaseFramingMode: planPhaseFramingMode(),
      }) === "post-planning"
        ? card.plan.scopeNotes
        : undefined;

    const cardMessage: AgentMessage = {
      role: "custom",
      customType: CARD_MESSAGE_TYPE,
      content: lastCard,
      display: false,
      timestamp,
    };
    // Kept out of cardMessage (position 0) so its per-turn churn (latest
    // request, HEAD, findings, leases, failures) doesn't invalidate the
    // provider's prefix cache for the history behind the card. It sits right
    // after the turn's user request, not at the end: Anthropic places its one
    // cache breakpoint on the last message, and a trailing block that moves
    // every request leaves no earlier breakpoint for the next one to read.
    const statusMessage: AgentMessage | undefined = lastStatus
      ? {
          role: "custom",
          customType: STATUS_MESSAGE_TYPE,
          content: lastStatus,
          display: false,
          timestamp,
        }
      : undefined;

    const branch = ctx.sessionManager.getBranch();
    let auditTurn = -1;
    let lastUserEntry = -1;
    branch.forEach((entry, index) => {
      if (entry.type === "message" && entry.message.role === "user") {
        auditTurn++;
        lastUserEntry = index;
      }
    });
    const request =
      branch
        .slice(lastUserEntry + 1)
        .filter(
          (entry) =>
            entry.type === "custom" && entry.customType === AUDIT_ENTRY_TYPE,
        ).length + 1;
    const projectedChars = pinned
      ? normalizeMessages(projectedMessages).reduce(
          (sum, message) => sum + (message.text?.length ?? 0),
          0,
        )
      : projection.projectedChars;
    const estimatedProjectedTokens = Math.ceil(
      (projectedChars + lastCard.length + lastStatus.length) / 4,
    );
    const contextWindow = ctx.model?.contextWindow;
    lastAudit = {
      turn: auditTurn >= 0 ? auditTurn : Math.max(0, currentTurn - 1),
      request,
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
      contextWindow,
      estimatedProjectedTokens,
      projectedWindowPercent: contextWindow
        ? (estimatedProjectedTokens / contextWindow) * 100
        : undefined,
      cardChars: lastCard.length,
      statusChars: lastStatus.length,
      originalMessages: scoped.length,
      projectedMessages: projectedMessages.length,
      originalChars: projection.originalChars,
      projectedChars,
      turnPinned: pinned !== undefined,
      steeringMode: steeringMode(),
      retiredMessages: (pinned ?? projection).retiredMessages,
      retiredTurns: (pinned ?? projection).retiredTurns,
      retired: (pinned ?? projection).retired,
      hotEvidence: projection.hotEvidence,
      retiredProcessNotes: retiredNotes,
      continuity: {
        taskId,
        planRevision: plan?.revision,
        planProjectionMode: planProjectionMode(),
        planProjectionState: planProjectionState(card, {
          planProjectionMode: planProjectionMode(),
        }),
        planPhaseFramingMode: planPhaseFramingMode(),
        planPhaseFramingState: planPhaseFramingState(card, {
          planPhaseFramingMode: planPhaseFramingMode(),
        }),
        planChars: plan?.content.length ?? 0,
        resumedChanges: card.resumed?.execution.changes.length ?? 0,
        resumedFailures: card.resumed?.execution.failures.length ?? 0,
        repositoryChanged: card.resumed?.repositoryChanged ?? false,
      },
    };
    if (pi.getFlag("context-card-audit") !== "off")
      pi.appendEntry<ProjectionAudit>(AUDIT_ENTRY_TYPE, {
        ...lastAudit,
        invariantViolations: violations.length > 0 ? violations : undefined,
      });
    ctx.ui.setStatus(
      "agent-context-card",
      `${(pinned ?? projection).retiredMessages} message(s) retired · ${projectedMessages.length} live`,
    );
    if (!statusMessage)
      return { messages: [cardMessage, ...projectedMessages] };
    const requestIndex = projectedMessages.findLastIndex(
      (message) => message.role === "user",
    );
    return {
      messages: [
        cardMessage,
        ...projectedMessages.slice(0, requestIndex + 1),
        statusMessage,
        ...projectedMessages.slice(requestIndex + 1),
      ],
    };
  });

  pi.registerCommand("card", {
    description: "Show the current agent context card",
    handler: async (_args, ctx) => {
      const normalized = normalizeMessages(
        branchMessages(ctx.sessionManager.getBranch()),
      );
      const projection = projectContext(normalized, 2);
      const card = runtimeCard(ctx, normalized, projection.hotEvidence);
      lastCard = formatContextCard(card, {
        planProjectionMode: planProjectionMode(),
        planPhaseFramingMode: planPhaseFramingMode(),
      });
      lastStatus = formatCardStatus(card);
      ctx.ui.notify(
        lastStatus ? `${lastCard}\n${lastStatus}` : lastCard,
        "info",
      );
    },
  });
  pi.registerCommand("card-new", {
    description: "Start a new context card with an explicit goal",
    handler: async (args, ctx) => {
      if (!persistAnchor(args, true))
        return ctx.ui.notify("Usage: /card-new <goal>", "warning");
      latestRequest = anchor.goal;
      resetCardState();
      ctx.ui.notify(`Started new task: ${anchor.goal}`, "info");
    },
  });
  pi.registerCommand("card-reset", {
    description: "Clear the active context card",
    handler: async (_args, ctx) => {
      const sessionId = sessionIdOf(ctx);
      if (sessionId)
        taskAudit(
          "close",
          "info",
          `kept session card on disk; sessionId=${sessionId}`,
        );
      anchor = emptyAnchor();
      latestRequest = "";
      taskId = undefined;
      plan = undefined;
      planCandidate = undefined;
      resumedExecution = emptyExecutionJournal();
      resumedProvenance = undefined;
      resetCardState();
      pi.appendEntry<TaskAnchorDetails>(ANCHOR_ENTRY_TYPE, {
        anchor,
        reset: true,
        taskId,
      });
      persistPlanState();
      ctx.ui.notify("Context card reset. Stored snapshot kept.", "info");
    },
  });
  pi.registerCommand("card-stats", {
    description: "Show the latest context projection metrics",
    handler: async (_args, ctx) => {
      ctx.ui.notify(
        lastAudit
          ? `${lastAudit.retiredMessages} message(s) retired; ~${lastAudit.estimatedProjectedTokens} projected tokens (${lastAudit.projectedWindowPercent?.toFixed(2) ?? "?"}% of window).`
          : "No projection has run yet.",
        "info",
      );
    },
  });

  pi.registerTool({
    name: "update_card",
    label: "Update agent context card",
    description:
      "This card is the only memory that survives between turns of this session - nothing else you write or read carries forward except what's in it. Update it when you learn, decide, or rule something out. Write only what your future self will actually need; omit what's obvious or already resolved. What you skip stating precisely, you lose. Each provided field fully replaces the current value; omit a field to leave it unchanged.",
    parameters: Type.Object({
      pending: Type.Optional(Type.Array(Type.String())),
      findings: Type.Optional(
        Type.Array(
          Type.Object({
            topic: Type.String(),
            detail: Type.String(),
            sources: Type.Optional(
              Type.Array(Type.String(), {
                description:
                  "File paths this finding distills. Citing a path here lets its raw read retire from context once this finding has been recorded, instead of both staying in context.",
              }),
            ),
          }),
        ),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: {
        pending?: string[];
        findings?: { topic: string; detail: string; sources?: string[] }[];
      },
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      _ctx: unknown,
    ) {
      if (Array.isArray(params.pending))
        cardState.pending = [...params.pending];
      if (Array.isArray(params.findings))
        cardState.findings = params.findings.map((finding) => ({
          topic: finding.topic,
          detail: finding.detail,
          sources: finding.sources,
        }));
      persistCardState();

      const hasSubstance =
        (Array.isArray(params.pending) &&
          params.pending.some((item) => item.trim())) ||
        (Array.isArray(params.findings) &&
          params.findings.some((finding) => finding.detail?.trim()));
      // Whether this call cited any read currently held hot in context
      // (lastAudit.hotEvidence, refreshed by the "context" handler on the
      // immediately preceding provider request). Citing a path in
      // findings[].sources is the only mechanism (consumedByFinding,
      // src/core/projection.ts) that can retire a read before any mutation
      // has landed - consumedByDisuse is deliberately gated off until then
      // (see the comment on consumedByDisuse: a controlled 155-read
      // evaluation found disuse's accuracy collapses to 8-38% in
      // pure-investigation sessions with zero edits, so it refuses to guess
      // there). During an exploration-only turn, an uncited active read
      // simply never retires no matter how many rounds pass. A forced call
      // that reports findings/pending but cites nothing has produced text
      // without resolving the thing forcing exists to fix - context still
      // holds every active read it held before.
      const activeEvidencePaths = (lastAudit?.hotEvidence ?? [])
        .filter((lease) => lease.state === "active")
        .map((lease) => lease.path);
      const citedSourcePaths = new Set(
        Array.isArray(params.findings)
          ? params.findings.flatMap((finding) =>
              Array.isArray(finding.sources)
                ? finding.sources.filter(
                    (source) => typeof source === "string" && source.trim(),
                  )
                : [],
            )
          : [],
      );
      const citesActiveEvidence = activeEvidencePaths.some((path) =>
        citedSourcePaths.has(path),
      );
      const citationThin =
        activeEvidencePaths.length > 0 && !citesActiveEvidence;
      const wasForced = awaitingForcedSubstance;
      awaitingForcedSubstance = false;

      if (wasForced && !hasSubstance) {
        // Forcing compels the call, not its content - a thin response to a
        // forced request hasn't actually resolved anything, so the streaks
        // (and the force itself) stay live for the next request instead of
        // being cleared as if it had.
        taskAudit(
          "forcing",
          "skipped",
          `forced update_card returned no findings/pending; streak=${forceNudgeStreak}`,
        );
      } else if (wasForced && citationThin) {
        // Substance was produced, but it left every currently-hot read
        // uncited - same non-resolution treatment as the no-findings case
        // above, for the reason in the comment on citationThin.
        taskAudit(
          "forcing",
          "skipped",
          `forced update_card cited no active evidence (${activeEvidencePaths.length} path(s) hot); streak=${forceNudgeStreak}`,
        );
      } else {
        cardActivitySinceUpdate = 0;
        cardNudgeStreak = 0;
        forceNudgeStreak = 0;
      }
      if (wasForced) {
        if (citationThin) {
          // Distinct from the generic "resume" message below: this
          // specifically names the uncited active paths, since telling the
          // model to "resume what you were doing" doesn't address why it
          // was forced (context held onto uncited reads) and gives it
          // nothing concrete to act on. Capped to keep the nudge itself
          // small - the whole point is reducing what's held in context, not
          // adding a long path list to it every time this fires.
          const listedPaths = activeEvidencePaths.slice(0, 8);
          const pathsSuffix =
            activeEvidencePaths.length > listedPaths.length
              ? `, +${activeEvidencePaths.length - listedPaths.length} more`
              : "";
          pi.sendMessage(
            {
              customType: CARD_NUDGE_MESSAGE_TYPE,
              content: `That update_card call didn't cite any of the ${activeEvidencePaths.length} file(s) currently held as active evidence: ${listedPaths.join(", ")}${pathsSuffix}. If a finding is based on one of them, list it in that finding's sources so the raw read can retire. If a file turned out irrelevant, say so explicitly instead of leaving it uncited.`,
              display: false,
            },
            { deliverAs: "steer" },
          );
        } else {
          // tool_choice forcing pins the model's entire response to this one
          // call, which cuts off whatever it was mid-way through doing. Left
          // alone, the next generation reliably treated that interruption as
          // a wrap-up cue - writing its plan out in prose and stopping,
          // exactly where it would otherwise have moved to edit/write calls
          // (confirmed against a live trace: a full, correct patch plan
          // narrated in text, then stopReason "stop", never an edit). Steer
          // it back to acting in the same breath the forced call resolves,
          // before the model gets a free-choice turn to decide it's done.
          pi.sendMessage(
            {
              customType: CARD_NUDGE_MESSAGE_TYPE,
              content:
                "That update_card call was compelled by the harness, not a natural stopping point - it does not mean the task is done. Resume exactly what you were doing before it. If you now have a concrete fix in mind, make it with an edit/apply_patch/write call instead of only describing it in text.",
              display: false,
            },
            { deliverAs: "steer" },
          );
        }
      }
      return {
        content: [{ type: "text", text: "Card updated." }],
        details: {},
      };
    },
  });

  pi.on("before_provider_request", (event, _ctx) => {
    // Captured before the early-return checks below so it reflects actual
    // request cadence for this turn regardless of payload shape - a request
    // with an unusable payload or no update_card tool still counts as the
    // model's chance to reply.
    const isFirstProviderRequestThisTurn = !hasSentProviderRequestThisTurn;
    hasSentProviderRequestThisTurn = true;
    const payload = event.payload;
    if (
      payload === undefined ||
      payload === null ||
      typeof payload !== "object"
    ) {
      return undefined;
    }
    const payloadWithOrder = payload as Record<string, unknown>;
    const messages = payloadWithOrder.messages;
    const tools = payloadWithOrder.tools;
    if (!Array.isArray(messages)) {
      return undefined;
    }
    if (!Array.isArray(tools)) {
      return undefined;
    }
    if (steeringOff()) {
      // Defensive: session_start already removed update_card from the
      // active tools, so this normally leaves the payload untouched. Never
      // sets or alters tool_choice.
      const isCardTool = (tool: unknown): boolean => {
        if (tool === null || typeof tool !== "object") return false;
        const record = tool as {
          name?: unknown;
          function?: { name?: unknown };
        };
        return (
          record.name === "update_card" ||
          record.function?.name === "update_card"
        );
      };
      if (!tools.some(isCardTool)) return undefined;
      return {
        ...payloadWithOrder,
        tools: tools.filter((tool) => !isCardTool(tool)),
      };
    }
    const hasUpdateCard = tools.some(
      (tool): tool is { function: { name: string } } =>
        tool !== null &&
        typeof tool === "object" &&
        "function" in tool &&
        typeof tool.function === "object" &&
        tool.function.name === "update_card",
    );
    if (!hasUpdateCard) {
      return undefined;
    }
    if (payloadWithOrder.tool_choice !== undefined) {
      return undefined;
    }
    if (
      !isFirstProviderRequestThisTurn &&
      cardActivitySinceUpdate > CARD_ACTIVITY_NUDGE_THRESHOLD &&
      forceNudgeStreak < CARD_NUDGE_STREAK_CAP
    ) {
      const forcedPayload = tryForceUpdateCardToolCall(payload);
      if (forcedPayload !== undefined) {
        forceNudgeStreak++;
        awaitingForcedSubstance = true;
        taskAudit(
          "forcing",
          "info",
          `card update forced via tool_choice; activity=${cardActivitySinceUpdate}; streak=${forceNudgeStreak}`,
        );
        return forcedPayload;
      }
    }
    return undefined;
  });
}
