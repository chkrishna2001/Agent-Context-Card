// Comparison arm: OpenClaw-style client-side tool-result pruning, reimplemented
// from https://docs.openclaw.ai/concepts/session-pruning (read 2026-11-22) so
// the lifecycle-based card can be compared with an age/size policy under the
// same harness. Research-only; not part of the published extension.
//
// Faithful to the docs: only tool results are eligible; nothing before the
// first user message and nothing from the last three assistant turns is
// touched; pruning is skipped below ~30% window usage; results over 4,000
// characters are soft-trimmed to their first and last 1,500; if usage is still
// at or above ~50% with at least 50,000 prunable characters, eligible results
// are replaced by "[Old tool result content cleared]"; projections are sticky
// (persisted outside model context) and never rewrite the transcript.
//
// Deliberate deviation: OpenClaw waits until the prompt cache TTL has elapsed
// before pruning. Harness turns run back to back, so that gate would never
// open; it is omitted here. The docs do not state the token estimate, so
// usage is estimated at four characters per token.
//
// The `age-only` mode drops the size gates (no usage or character minimums)
// and clears every eligible result: the pure "keep the last three assistant
// turns" rule, to separate the age rule from OpenClaw's size thresholds.

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

export const PRUNING_ENTRY_TYPE = "openclaw-pruning-projection";
export const CLEARED_PLACEHOLDER = "[Old tool result content cleared]";
const CHARS_PER_TOKEN = 4;
const KEEP_LAST_ASSISTANTS = 3;
const SOFT_TRIM_USAGE = 0.3;
const HARD_CLEAR_USAGE = 0.5;
const MIN_PRUNABLE_CHARS = 50_000;
const SOFT_TRIM_OVER_CHARS = 4_000;
const SOFT_TRIM_KEEP_CHARS = 1_500;

export type PruningMode = "openclaw" | "age-only";
export type Projection = "trimmed" | "cleared";

export interface PruningResult {
  messages: AgentMessage[];
  /** Projections newly decided on this request, keyed by toolCallId. */
  added: Map<string, Projection>;
}

type ToolResult = Extract<AgentMessage, { role: "toolResult" }>;

function isToolResult(message: AgentMessage): message is ToolResult {
  return message.role === "toolResult";
}

function textOf(message: ToolResult): string {
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

function hasImage(message: ToolResult): boolean {
  return message.content.some((part) => part.type === "image");
}

function messageChars(message: AgentMessage): number {
  return JSON.stringify(message).length;
}

function withText(message: ToolResult, text: string): ToolResult {
  return { ...message, content: [{ type: "text", text }] };
}

function softTrim(text: string): string {
  return `${text.slice(0, SOFT_TRIM_KEEP_CHARS)}\n...\n${text.slice(-SOFT_TRIM_KEEP_CHARS)}`;
}

function eligibleIndexes(messages: AgentMessage[]): number[] {
  const firstUser = messages.findIndex((message) => message.role === "user");
  if (firstUser < 0) return [];
  const assistants = messages.flatMap((message, index) =>
    message.role === "assistant" ? [index] : [],
  );
  const protectedFrom =
    assistants.length >= KEEP_LAST_ASSISTANTS
      ? assistants[assistants.length - KEEP_LAST_ASSISTANTS]
      : firstUser;
  return messages.flatMap((message, index) =>
    index > firstUser &&
    index < protectedFrom &&
    isToolResult(message) &&
    !hasImage(message)
      ? [index]
      : [],
  );
}

export function pruneToolResults(
  messages: AgentMessage[],
  recorded: ReadonlyMap<string, Projection>,
  contextWindow: number,
  mode: PruningMode,
): PruningResult {
  const out = [...messages];
  const added = new Map<string, Projection>();
  const project = (index: number, projection: Projection) => {
    const message = out[index] as ToolResult;
    out[index] = withText(
      message,
      projection === "cleared"
        ? CLEARED_PLACEHOLDER
        : softTrim(textOf(messages[index] as ToolResult)),
    );
  };

  // Recorded projections replay unconditionally, like OpenClaw's transcript
  // marker, so the projected bytes stay stable across requests.
  out.forEach((message, index) => {
    if (!isToolResult(message)) return;
    const projection = recorded.get(message.toolCallId);
    if (projection) project(index, projection);
  });

  const eligible = eligibleIndexes(out).filter(
    (index) =>
      recorded.get((out[index] as ToolResult).toolCallId) !== "cleared",
  );
  const usage = () =>
    out.reduce((total, message) => total + messageChars(message), 0) /
    CHARS_PER_TOKEN /
    contextWindow;
  const decide = (index: number, projection: Projection) => {
    added.set((out[index] as ToolResult).toolCallId, projection);
    project(index, projection);
  };

  if (mode === "age-only") {
    for (const index of eligible) decide(index, "cleared");
    return { messages: out, added };
  }

  if (usage() < SOFT_TRIM_USAGE) return { messages: out, added };
  for (const index of eligible) {
    const id = (out[index] as ToolResult).toolCallId;
    if (recorded.has(id)) continue;
    if (textOf(messages[index] as ToolResult).length > SOFT_TRIM_OVER_CHARS)
      decide(index, "trimmed");
  }
  const prunableChars = eligible.reduce(
    (total, index) => total + textOf(out[index] as ToolResult).length,
    0,
  );
  if (usage() >= HARD_CLEAR_USAGE && prunableChars >= MIN_PRUNABLE_CHARS)
    for (const index of eligible) decide(index, "cleared");
  return { messages: out, added };
}

function recordedProjections(entries: SessionEntry[]): Map<string, Projection> {
  const recorded = new Map<string, Projection>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== PRUNING_ENTRY_TYPE)
      continue;
    const data = entry.data as
      { projections?: Record<string, Projection> } | undefined;
    for (const [id, projection] of Object.entries(data?.projections ?? {}))
      if (recorded.get(id) !== "cleared") recorded.set(id, projection);
  }
  return recorded;
}

export default function openclawPruning(pi: ExtensionAPI) {
  pi.registerFlag("openclaw-pruning-mode", {
    description: "Comparison arm: openclaw or age-only (default: openclaw)",
    type: "string",
    default: "openclaw",
  });

  pi.on("context", async (event, ctx) => {
    const contextWindow = ctx.model?.contextWindow;
    if (!contextWindow) return undefined;
    const mode: PruningMode =
      pi.getFlag("openclaw-pruning-mode") === "age-only"
        ? "age-only"
        : "openclaw";
    const { messages, added } = pruneToolResults(
      event.messages,
      recordedProjections(ctx.sessionManager.getBranch()),
      contextWindow,
      mode,
    );
    if (added.size > 0)
      pi.appendEntry(PRUNING_ENTRY_TYPE, {
        mode,
        projections: Object.fromEntries(added),
      });
    return { messages };
  });
}
