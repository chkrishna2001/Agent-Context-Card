export const CARD_MESSAGE_TYPE = "agent-context-card";
export const STATUS_MESSAGE_TYPE = "agent-context-card-status";
export const CARD_NUDGE_MESSAGE_TYPE = "agent-context-card-nudge";
export const ANCHOR_ENTRY_TYPE = "agent-context-card-anchor";
export const AUDIT_ENTRY_TYPE = "agent-context-card-audit";
export const PLAN_ENTRY_TYPE = "agent-context-card-plan";
export const RESUME_ENTRY_TYPE = "agent-context-card-resume";
export const CARD_STATE_ENTRY_TYPE = "agent-context-card-state";
export const TASK_STATE_AUDIT_ENTRY_TYPE =
  "agent-context-card-task-state-audit";

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  callId: string;
  toolName: string;
  isError: boolean;
}

export interface ContextMessage<TRaw = unknown> {
  raw: TRaw;
  toolOnlyRaw?: TRaw;
  role: "user" | "assistant" | "toolResult" | "other";
  text: string;
  toolCalls: ToolCall[];
  toolResult?: ToolResult;
}

export interface TaskAnchor {
  goal: string;
  createdAtTurn: number;
}

export interface TaskAnchorDetails {
  anchor: TaskAnchor;
  reset: boolean;
  // Persisted alongside the anchor (not just on a later-pinned plan or
  // resume snapshot) so a reconnect that happens before any plan is ever
  // pinned - a real Pi session_start can fire more than once within what
  // looks like a single continuing session - still has something to
  // restore taskId from. Previously only PLAN_ENTRY_TYPE/RESUME_ENTRY_TYPE
  // carried taskId, so reconstruct() silently and permanently lost it on
  // any such reconnect before a plan existed.
  taskId?: string;
}

export interface PinnedPlan {
  content: string;
  scopeNotes?: string;
  revision: number;
  sourceTurn: number;
  capturedAt: string;
}

export interface PlanCandidate {
  content: string;
  scopeNotes?: string;
  sourceTurn: number;
  capturedAt: string;
}

export interface PlanStateDetails {
  taskId?: string;
  plan?: PinnedPlan;
  candidate?: PlanCandidate;
}

export interface ProjectCapabilities {
  projectType?: string;
  packageName?: string;
  packageManager?: string;
  description?: string;
  documentation: string[];
  validation: string[];
}

export type ExecutionKind = "change" | "validation" | "other";

export interface ExecutionRecord {
  action: string;
  kind: ExecutionKind;
  status: "success" | "failed";
  count: number;
  detail?: string;
}

export interface ExecutionJournal {
  changes: ExecutionRecord[];
  failures: ExecutionRecord[];
}

export interface RuntimeCard {
  goal: string;
  taskId?: string;
  latestRequest?: string;
  capabilities: ProjectCapabilities;
  execution: ExecutionJournal;
  pending?: string[];
  findings?: CardFinding[];
  filesRead?: EvidenceLease[];
  repo?: RepositoryIdentity;
  plan?: PinnedPlan;
  resumed?: {
    execution: ExecutionJournal;
    repositoryChanged: boolean;
  };
}

export interface CardFinding {
  topic: string;
  detail: string;
  // Paths this finding distills; citing one lets its raw read retire.
  sources?: string[];
}

export interface CardState {
  pending: string[];
  findings: CardFinding[];
}

export const emptyCardState = (): CardState => ({
  pending: [],
  findings: [],
});

export interface CardStateDetails {
  state: CardState;
}

export type PlanProjectionMode = "full" | "phase-aware";
// "on": the adapter may add model-facing steering (update_card tool, forced
// tool_choice, nudges, repeat-call blocks). "off": projection only.
export type SteeringMode = "on" | "off";
export type PlanProjectionState = "none" | "full" | "retired";
export type PlanPhaseFramingMode = "off" | "scope-note";
export type PlanPhaseFramingState =
  "none" | "disabled" | "planning" | "post-planning";

export interface RepositoryProvenance {
  root: string;
  head?: string;
  worktree: string;
}

export interface RepositoryIdentity {
  root: string;
  head?: string;
}

export interface TaskSnapshot {
  schemaVersion: 1;
  sessionId: string;
  taskId?: string;
  anchor: TaskAnchor;
  plan?: PinnedPlan;
  candidate?: PlanCandidate;
  execution: ExecutionJournal;
  provenance: RepositoryProvenance;
  cardState?: CardState;
  updatedAt: string;
}

export interface TaskStateAudit {
  operation:
    | "load"
    | "save"
    | "close"
    | "gc"
    | "session"
    | "resume-check"
    | "forcing"
    | "cache";
  status:
    "success" | "missing" | "corrupt" | "failed" | "info" | "skipped" | "hit";
  taskId?: string;
  detail?: string;
  timestamp: string;
}

export interface ResumeStateDetails {
  snapshot: TaskSnapshot;
}

export interface EvidenceLease {
  path: string;
  version: string;
  state: "active" | "consumed";
  toolCallId: string;
}

export interface RetirementCounts {
  duplicate: number;
  discovery: number;
  staleRead: number;
  completedTurn: number;
  checkpoint: number;
  findingConsumed: number;
  disused: number;
  superseded: number;
}

export interface ProjectionResult<TRaw = unknown> {
  messages: TRaw[];
  retiredMessages: number;
  retiredTurns: number;
  originalChars: number;
  projectedChars: number;
  retired: RetirementCounts;
  hotEvidence: EvidenceLease[];
}

export interface ProjectionAudit {
  turn: number;
  request: number;
  model?: string;
  contextWindow?: number;
  estimatedProjectedTokens: number;
  projectedWindowPercent?: number;
  cardChars: number;
  statusChars: number;
  originalMessages: number;
  projectedMessages: number;
  originalChars: number;
  projectedChars: number;
  retiredMessages: number;
  retiredTurns: number;
  retired: RetirementCounts;
  // True when this request resent the turn's first projection plus the raw
  // messages added since, instead of a fresh projection.
  turnPinned?: boolean;
  // Configured adapter steering mode for this request (see SteeringMode).
  steeringMode?: SteeringMode;
  hotEvidence: EvidenceLease[];
  retiredProcessNotes?: string;
  invariantViolations?: import("./invariants").InvariantViolation[];
  continuity?: {
    taskId?: string;
    planRevision?: number;
    planProjectionMode?: PlanProjectionMode;
    planProjectionState?: PlanProjectionState;
    planPhaseFramingMode?: PlanPhaseFramingMode;
    planPhaseFramingState?: PlanPhaseFramingState;
    planChars: number;
    resumedChanges: number;
    resumedFailures: number;
    repositoryChanged: boolean;
  };
}

export const emptyAnchor = (): TaskAnchor => ({
  goal: "",
  createdAtTurn: -1,
});

export const emptyExecutionJournal = (): ExecutionJournal => ({
  changes: [],
  failures: [],
});
