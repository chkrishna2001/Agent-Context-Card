import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  CLEARED_PLACEHOLDER,
  pruneToolResults,
  type Projection,
} from "../scripts/evaluation/arms/openclaw-pruning";

const user = (text: string) =>
  ({ role: "user", content: text, timestamp: 0 }) as unknown as AgentMessage;
const assistant = () =>
  ({ role: "assistant", content: [], timestamp: 0 }) as unknown as AgentMessage;
const result = (id: string, text: string) =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 0,
  }) as unknown as AgentMessage;

function textOf(message: AgentMessage): string {
  return (message as { content: Array<{ text: string }> }).content[0].text;
}

// Five tool rounds; the last three assistant turns (rounds 3-5) are protected.
function session(size: number, preUser = false, rounds = 5): AgentMessage[] {
  return [
    ...(preUser ? [result("boot", "x".repeat(size))] : []),
    user("go"),
    ...Array.from({ length: rounds }, (_, index) => index + 1).flatMap(
      (round) => [assistant(), result(`r${round}`, "x".repeat(size))],
    ),
  ];
}

const none = new Map<string, Projection>();

describe("OpenClaw-style pruning arm", () => {
  test("does nothing below 30% estimated window usage", () => {
    const { messages, added } = pruneToolResults(
      session(5_000),
      none,
      1_000_000,
      "openclaw",
    );
    expect(added.size).toBe(0);
    expect(messages).toEqual(session(5_000));
  });

  test("soft-trims only unprotected results over 4,000 characters", () => {
    // ~25K chars of results against a 16K-token (~64K-char) window: ~40%.
    const { messages, added } = pruneToolResults(
      session(5_000),
      none,
      16_000,
      "openclaw",
    );
    expect([...added]).toEqual([
      ["r1", "trimmed"],
      ["r2", "trimmed"],
    ]);
    expect(textOf(messages[2])).toBe(
      `${"x".repeat(1_500)}\n...\n${"x".repeat(1_500)}`,
    );
    expect(textOf(messages[6])).toHaveLength(5_000);
  });

  test("hard-clears above 50% usage only with 50,000 prunable characters", () => {
    // 20 results of 3,900 chars (not soft-trimmed): 17 unprotected hold
    // ~66K prunable chars, and ~78K chars is >50% of a 30K-token window.
    const big = pruneToolResults(
      session(3_900, false, 20),
      none,
      30_000,
      "openclaw",
    );
    expect(big.added.get("r1")).toBe("cleared");
    expect(big.added.get("r17")).toBe("cleared");
    expect(big.added.has("r18")).toBe(false);
    expect(textOf(big.messages[2])).toBe(CLEARED_PLACEHOLDER);

    // Soft-trim leaves two results with ~6K prunable chars: below 50,000.
    const few = pruneToolResults(session(40_000), none, 40_000, "openclaw");
    expect(few.added.get("r1")).toBe("trimmed");
  });

  test("never touches results before the first user message", () => {
    const { messages, added } = pruneToolResults(
      session(5_000, true),
      none,
      1_000,
      "age-only",
    );
    expect(added.has("boot")).toBe(false);
    expect(textOf(messages[0])).toHaveLength(5_000);
  });

  test("age-only clears every unprotected result regardless of size", () => {
    const { added } = pruneToolResults(
      session(10),
      none,
      1_000_000,
      "age-only",
    );
    expect([...added]).toEqual([
      ["r1", "cleared"],
      ["r2", "cleared"],
    ]);
  });

  test("replays recorded projections even when usage has dropped", () => {
    const recorded = new Map<string, Projection>([["r1", "cleared"]]);
    const { messages, added } = pruneToolResults(
      session(10),
      recorded,
      1_000_000,
      "openclaw",
    );
    expect(added.size).toBe(0);
    expect(textOf(messages[2])).toBe(CLEARED_PLACEHOLDER);
  });
});
