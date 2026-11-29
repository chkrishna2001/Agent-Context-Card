import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import agentContextCard from "../index";
import {
  ANCHOR_ENTRY_TYPE,
  AUDIT_ENTRY_TYPE,
  CARD_MESSAGE_TYPE,
  CARD_NUDGE_MESSAGE_TYPE,
  CARD_STATE_ENTRY_TYPE,
  STATUS_MESSAGE_TYPE,
  TASK_STATE_AUDIT_ENTRY_TYPE,
} from "../src/core/types";
import { scopeMessagesToGoal } from "../src/pi/normalize";

type Handler = (...args: any[]) => any;

function harness(
  cwd = process.cwd(),
  options: {
    sessionId?: string;
    hasUI?: boolean;
    flags?: Record<string, string>;
  } = {},
) {
  const flags = new Map<string, string | boolean>();
  // Pi's built-ins are active alongside extension tools by default.
  let activeTools: string[] = ["read", "bash", "edit", "write"];
  const handlers = new Map<string, Handler[]>();
  const tools: ToolDefinition[] = [];
  const entries: Array<{ customType: string; data: unknown }> = [];
  const sentMessages: Array<{ message: any; options?: any }> = [];
  const sentUserMessages: Array<{ content: any; options?: any }> = [];
  const branch: any[] = [];
  const pi = {
    registerFlag(name: string, options: { default?: string | boolean }) {
      if (options.default !== undefined) flags.set(name, options.default);
    },
    getFlag: (name: string) => flags.get(name),
    registerTool: (tool: ToolDefinition) => {
      tools.push(tool);
      if (!activeTools.includes(tool.name)) activeTools.push(tool.name);
    },
    getActiveTools: () => [...activeTools],
    setActiveTools: (names: string[]) => {
      activeTools = [...names];
    },
    registerCommand() {},
    appendEntry(customType: string, data: unknown) {
      entries.push({ customType, data });
      branch.push({ type: "custom", customType, data });
    },
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    sendMessage(message: any, options?: any) {
      sentMessages.push({ message, options });
    },
    sendUserMessage(content: any, options?: any) {
      sentUserMessages.push({ content, options });
    },
  } as unknown as ExtensionAPI;
  agentContextCard(pi);
  // Pi applies CLI flag values only after every extension has loaded.
  for (const [name, value] of Object.entries(options.flags ?? {}))
    flags.set(name, value);
  const context = {
    cwd,
    sessionManager: {
      getBranch: () => branch,
      getSessionId: () => options.sessionId,
    },
    model: { provider: "test", id: "model", contextWindow: 128_000 },
    ui: { setStatus() {}, notify() {} },
    hasUI: options.hasUI ?? true,
  } as unknown as ExtensionContext;
  return {
    tools,
    activeTools: () => [...activeTools],
    entries,
    sentMessages,
    sentUserMessages,
    branch: () => [...branch],
    setFlag(name: string, value: string | boolean) {
      flags.set(name, value);
    },
    replaceBranch(entries: any[]) {
      branch.splice(0, branch.length, ...entries);
    },
    async start() {
      for (const handler of handlers.get("session_start") ?? [])
        await handler({}, context);
    },
    async tree() {
      for (const handler of handlers.get("session_tree") ?? [])
        await handler({}, context);
    },
    async input(text: string) {
      for (const handler of handlers.get("input") ?? [])
        await handler({ text }, context);
      branch.push({
        type: "message",
        message: { role: "user", content: text, timestamp: Date.now() },
      });
    },
    async beforeAgentStart(systemPrompt: string) {
      let result: { systemPrompt?: string } | undefined;
      for (const handler of handlers.get("before_agent_start") ?? []) {
        const returned = await handler(
          {
            prompt: "test",
            systemPrompt: result?.systemPrompt ?? systemPrompt,
          },
          context,
        );
        if (returned !== undefined) result = returned;
      }
      return result;
    },
    async toolExecutionStart(event: {
      toolCallId: string;
      toolName: string;
      args?: any;
    }) {
      for (const handler of handlers.get("tool_execution_start") ?? [])
        await handler(event, context);
    },
    async toolExecutionEnd(event: {
      toolCallId?: string;
      toolName: string;
      isError?: boolean;
      result?: any;
    }) {
      for (const handler of handlers.get("tool_execution_end") ?? [])
        await handler(event, context);
    },
    async toolCall(event: {
      toolCallId: string;
      toolName: string;
      input?: any;
    }) {
      let result:
        { block?: boolean; reason?: string; result?: unknown } | undefined;
      for (const handler of handlers.get("tool_call") ?? []) {
        const returned = await handler(event, context);
        if (returned !== undefined) result = returned;
      }
      return result;
    },
    async call(
      toolCallId: string,
      toolName: string,
      args: any,
      outcome: { isError?: boolean; result?: any } = {},
    ) {
      const gate = await this.toolCall({ toolCallId, toolName, input: args });
      if (gate?.block) return gate;
      for (const handler of handlers.get("tool_execution_start") ?? [])
        await handler({ toolCallId, toolName, args }, context);
      for (const handler of handlers.get("tool_execution_end") ?? [])
        await handler(
          {
            toolCallId,
            toolName,
            isError: outcome.isError,
            result: outcome.result,
          },
          context,
        );
      return gate;
    },
    async turnEnd(message: AgentMessage) {
      branch.push({ type: "message", message });
      for (const handler of handlers.get("turn_end") ?? [])
        await handler({ message, toolResults: [] }, context);
    },
    async beforeProviderRequest(payload: unknown) {
      let result: unknown;
      for (const handler of handlers.get("before_provider_request") ?? []) {
        const returned = await handler({ payload }, context);
        if (returned !== undefined) result = returned;
      }
      return result;
    },
    async project(messages: AgentMessage[]) {
      let output: { messages: AgentMessage[] } | undefined;
      for (const handler of handlers.get("context") ?? [])
        output = await handler({ messages }, context);
      return output;
    },
  };
}

// A read round + its result, for seeding lastAudit.hotEvidence via
// extension.project() ahead of a tool_call-gate test - the gate's
// mutation-awareness (src/pi/index.ts) now reads live hotEvidence instead
// of tracking staleness itself, so tests that exercise it need a real
// projected lease, not just a sequence of extension.call()s.
function readSeed(id: string, path: string, text = "seed"): AgentMessage[] {
  return [
    {
      role: "assistant",
      content: [{ type: "toolCall", id, name: "read", arguments: { path } }],
      stopReason: "toolUse",
      timestamp: Date.now(),
    } as unknown as AgentMessage,
    {
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      isError: false,
      content: [{ type: "text", text }],
      timestamp: Date.now(),
    } as unknown as AgentMessage,
  ];
}

// Same shape for a successful mutation of that path, appended after a
// readSeed so hotEvidence marks that lease "consumed".
function editSeed(id: string, path: string): AgentMessage[] {
  return [
    {
      role: "assistant",
      content: [
        { type: "toolCall", id, name: "edit", arguments: { path, edits: [] } },
      ],
      stopReason: "toolUse",
      timestamp: Date.now(),
    } as unknown as AgentMessage,
    {
      role: "toolResult",
      toolCallId: id,
      toolName: "edit",
      isError: false,
      content: [{ type: "text", text: "ok" }],
      timestamp: Date.now(),
    } as unknown as AgentMessage,
  ];
}

describe("Pi adapter", () => {
  test("registers no model-facing tools beyond update_card and keeps audit outside context", async () => {
    const extension = harness();
    await extension.start();
    const output = await extension.project([
      { role: "user", content: "Inspect the project", timestamp: 1 },
    ]);
    expect(extension.tools.map((tool) => tool.name)).toEqual(["update_card"]);
    expect(output?.messages[0]).toMatchObject({
      role: "custom",
      customType: CARD_MESSAGE_TYPE,
    });
    expect(extension.entries.at(-1)?.customType).toBe(AUDIT_ENTRY_TYPE);
    expect(
      (extension.entries.at(-1)?.data as any).continuity.planProjectionMode,
    ).toBe("full");
    expect(
      (extension.entries.at(-1)?.data as any).continuity.planProjectionState,
    ).toBe("none");
    expect(
      (extension.entries.at(-1)?.data as any).continuity.planPhaseFramingMode,
    ).toBe("off");
    expect(
      (extension.entries.at(-1)?.data as any).continuity.planPhaseFramingState,
    ).toBe("none");
    expect(JSON.stringify(output?.messages)).not.toContain(AUDIT_ENTRY_TYPE);
  });

  test("invariant linter strips stale plan directives and records violations", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Create a plan for JIRA-123");
    await extension.turnEnd({
      role: "assistant",
      content: [
        { type: "text", text: "1. Edit source.ts\nDo not modify files." },
      ],
      stopReason: "stop",
      timestamp: 2,
    } as AgentMessage);
    await extension.input("Implement JIRA-123 now");
    const output = await extension.project([
      { role: "user", content: "Implement JIRA-123 now", timestamp: 3 },
    ]);
    expect(JSON.stringify(output?.messages[0])).not.toContain(
      "Do not modify files.",
    );
    expect(JSON.stringify(output?.messages[0])).toContain("1. Edit source.ts");
    const lastAudit = extension.entries.at(-1)?.data;
    expect(lastAudit).toBeDefined();
    expect((lastAudit as any).invariantViolations).toContainEqual({
      rule: "stale-plan-directive",
      detail: "Do not modify files.",
    });
  });

  test("an unrelated task excludes earlier task messages", () => {
    const messages = [
      { role: "user", content: "first task", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: "first answer" }],
        stopReason: "stop",
        timestamp: 2,
      },
      { role: "user", content: "second task", timestamp: 3 },
    ] as AgentMessage[];
    expect(scopeMessagesToGoal(messages, "second task")).toEqual([messages[2]]);
  });

  test("an interrupted planning turn is not promoted as a plan", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Create a plan for JIRA-456");
    await extension.turnEnd({
      role: "assistant",
      content: [{ type: "text", text: "1. Incomplete draft" }],
      stopReason: "aborted",
      timestamp: 2,
    } as AgentMessage);
    await extension.input("Implement JIRA-456 now");
    const output = await extension.project([
      { role: "user", content: "Implement JIRA-456 now", timestamp: 3 },
    ]);
    expect(JSON.stringify(output?.messages[0])).not.toContain("PINNED PLAN");
  });

  test("tree reconstruction restores the selected branch plan state", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "context-card-tree-"));
    try {
      const extension = harness(cwd);
      await extension.start();
      await extension.input("Create a plan for JIRA-789");
      await extension.turnEnd({
        role: "assistant",
        content: [{ type: "text", text: "1. Inspect\n2. Implement" }],
        stopReason: "stop",
        timestamp: 2,
      } as AgentMessage);
      const planningBranch = extension.branch();

      await extension.input("Implement JIRA-789 now");
      let output = await extension.project([
        { role: "user", content: "Implement JIRA-789 now", timestamp: 3 },
      ]);
      expect(JSON.stringify(output?.messages[0])).toContain(
        "TASK ID: JIRA-789",
      );
      expect(JSON.stringify(output?.messages[0])).toContain(
        "PINNED PLAN (revision 1)",
      );

      extension.replaceBranch(planningBranch);
      await extension.tree();
      await extension.input("Implement JIRA-789 after tree navigation");
      output = await extension.project([
        {
          role: "user",
          content: "Implement JIRA-789 after tree navigation",
          timestamp: 4,
        },
      ]);
      expect(JSON.stringify(output?.messages[0])).toContain(
        "PINNED PLAN (revision 1)",
      );
      expect(JSON.stringify(output?.messages[0])).toContain(
        "1. Inspect\\n  2. Implement",
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("a reconnect before any plan is ever pinned still keeps the task ID", async () => {
    // Traced live: a flaky provider caused Pi's session_start to fire more
    // than once within one nominal session before the model ever pinned a
    // plan (update_card kept getting called without real plan content).
    // taskId was previously only persisted via a pinned plan or a resume
    // snapshot - reconstruct() had nothing to restore it from and silently,
    // permanently lost it, even though the goal (from the same input, same
    // moment) survived fine via the anchor entry.
    const extension = harness();
    await extension.start();
    await extension.input("Plan JIRA-123");
    let output = await extension.project([
      { role: "user", content: "Plan JIRA-123", timestamp: 1 },
    ]);
    expect(JSON.stringify(output?.messages[0])).toContain("TASK ID: JIRA-123");

    // Reconnect - no turnEnd/plan pin happened yet, matching the traced
    // failure exactly.
    await extension.tree();
    output = await extension.project([
      { role: "user", content: "Plan JIRA-123", timestamp: 1 },
    ]);
    expect(JSON.stringify(output?.messages[0])).toContain("TASK ID: JIRA-123");
  });

  test("a short affirmative reply does not reset the task anchor", async () => {
    const extension = harness();
    await extension.start();
    await extension.input(
      "how do we maintain tools from users if the tool is a cli tool?",
    );
    await extension.turnEnd({
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Your options: 1. Agent-side proxy (recommended) - the sidecar pattern.",
        },
      ],
      stopReason: "stop",
      timestamp: 2,
    } as AgentMessage);
    const anchorEntriesBefore = extension.entries.filter(
      (entry) => entry.customType === ANCHOR_ENTRY_TYPE,
    ).length;

    await extension.input("yes proceed with option 1");

    const anchorEntriesAfter = extension.entries.filter(
      (entry) => entry.customType === ANCHOR_ENTRY_TYPE,
    );
    expect(anchorEntriesAfter.length).toBe(anchorEntriesBefore);
    const output = await extension.project([
      {
        role: "user",
        content:
          "how do we maintain tools from users if the tool is a cli tool?",
        timestamp: 1,
      },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Your options: 1. Agent-side proxy (recommended) - the sidecar pattern.",
          },
        ],
        stopReason: "stop",
        timestamp: 2,
      },
      { role: "user", content: "yes proceed with option 1", timestamp: 3 },
    ] as AgentMessage[]);
    expect(JSON.stringify(output?.messages)).toContain(
      "how do we maintain tools",
    );
  });

  test("resumes the pinned plan across a process restart on the same session ID", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "context-card-pi-"));
    const cardsDir = await mkdtemp(path.join(tmpdir(), "context-card-cards-"));
    const previousEnv = process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
    process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = cardsDir;
    try {
      const first = harness(cwd, { sessionId: "session-restart" });
      await first.start();
      await first.input("Create a plan for JIRA-123");
      await first.turnEnd({
        role: "assistant",
        content: [{ type: "text", text: "1. Inspect\n2. Implement" }],
        stopReason: "stop",
        timestamp: 2,
      } as AgentMessage);
      await first.input("Implement JIRA-123 now");
      await first.turnEnd({
        role: "assistant",
        content: [{ type: "text", text: "Working on it." }],
        stopReason: "stop",
        timestamp: 3,
      } as AgentMessage);

      // A brand-new harness instance with an empty branch, same session ID:
      // simulates the Pi process restarting mid-session.
      const second = harness(cwd, { sessionId: "session-restart" });
      second.setFlag("context-card-plan-framing", "scope-note");
      await second.start();
      const output = await second.project([
        { role: "user", content: "continue", timestamp: 4 },
      ]);
      expect(JSON.stringify(output?.messages[0])).toContain(
        "TASK ID: JIRA-123",
      );
      expect(JSON.stringify(output?.messages[0])).toContain(
        "PINNED PLAN (revision 1)",
      );
      expect(JSON.stringify(output?.messages[0])).toContain(
        "1. Inspect\\n  2. Implement",
      );
    } finally {
      if (previousEnv === undefined)
        delete process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
      else process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = previousEnv;
      await rm(cwd, { recursive: true, force: true });
      await rm(cardsDir, { recursive: true, force: true });
    }
  });

  test("never persists or resumes anything without a session ID", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "context-card-pi-nosid-"));
    const cardsDir = await mkdtemp(
      path.join(tmpdir(), "context-card-cards-nosid-"),
    );
    const previousEnv = process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
    process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = cardsDir;
    try {
      const first = harness(cwd);
      await first.start();
      await first.input("Refactor the payment module");
      await first.turnEnd({
        role: "assistant",
        content: [{ type: "text", text: "Refactored." }],
        stopReason: "stop",
        timestamp: 2,
      } as AgentMessage);

      const second = harness(cwd);
      await second.start();
      const output = await second.project([
        { role: "user", content: "continue", timestamp: 3 },
      ]);
      expect(JSON.stringify(output?.messages[0])).not.toContain(
        "Refactor the payment module",
      );
    } finally {
      if (previousEnv === undefined)
        delete process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
      else process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = previousEnv;
      await rm(cwd, { recursive: true, force: true });
      await rm(cardsDir, { recursive: true, force: true });
    }
  });

  test("a session with no typed ticket ID still persists and recovers on the same session ID", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "context-card-pi-nl-"));
    const cardsDir = await mkdtemp(
      path.join(tmpdir(), "context-card-cards-nl-"),
    );
    const previousEnv = process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
    process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = cardsDir;
    try {
      const first = harness(cwd, { sessionId: "session-nl" });
      await first.start();
      await first.input("Refactor the payment module");
      await first.turnEnd({
        role: "assistant",
        content: [{ type: "text", text: "Refactored." }],
        stopReason: "stop",
        timestamp: 2,
      } as AgentMessage);

      const second = harness(cwd, { sessionId: "session-nl" });
      await second.start();
      const output = await second.project([
        { role: "user", content: "continue", timestamp: 3 },
      ]);
      expect(JSON.stringify(output?.messages[0])).toContain(
        "Refactor the payment module",
      );

      const other = harness(cwd, { sessionId: "session-other" });
      await other.start();
      const otherOutput = await other.project([
        { role: "user", content: "continue", timestamp: 3 },
      ]);
      expect(JSON.stringify(otherOutput?.messages[0])).not.toContain(
        "Refactor the payment module",
      );
    } finally {
      if (previousEnv === undefined)
        delete process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
      else process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = previousEnv;
      await rm(cwd, { recursive: true, force: true });
      await rm(cardsDir, { recursive: true, force: true });
    }
  });

  test("update_card persists CardState and survives a simulated restart", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "context-card-state-"));
    const cardsDir = await mkdtemp(
      path.join(tmpdir(), "context-card-state-cards-"),
    );
    const previousEnv = process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
    process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = cardsDir;
    try {
      const first = harness(cwd, { sessionId: "session-state" });
      await first.start();
      await first.input("Implement the card feature");
      await first.turnEnd({
        role: "assistant",
        content: [{ type: "text", text: "Working on it." }],
        stopReason: "stop",
        timestamp: 2,
      } as AgentMessage);
      const tool = first.tools.find((t) => t.name === "update_card");
      expect(tool).toBeDefined();
      if (!tool) throw new Error("update_card tool missing");
      const updated = await tool.execute(
        "call-1",
        {
          pending: ["verify rebuild"],
          findings: [{ topic: "schema", detail: "no caps allowed" }],
        },
        undefined,
        undefined,
        {} as any,
      );
      expect((updated as any).content[0].text).toBe("Card updated.");
      await first.turnEnd({
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        stopReason: "stop",
        timestamp: 3,
      } as AgentMessage);

      // Brand-new harness with an empty branch, same session ID: simulates
      // a Pi process restart mid-session. The card must come back via
      // SessionCardStore, not by re-persisting fresh state.
      const second = harness(cwd, { sessionId: "session-state" });
      await second.start();
      const restored = second.tools.find((t) => t.name === "update_card");
      expect(restored).toBeDefined();
      const readState = async () => {
        const noop = await restored!.execute(
          "probe",
          {},
          undefined,
          undefined,
          {} as any,
        );
        expect((noop as any).content[0].text).toBe("Card updated.");
        const secondStateEntries = second.entries.filter(
          (entry) => entry.customType === CARD_STATE_ENTRY_TYPE,
        );
        return (secondStateEntries.at(-1)?.data as any)?.state;
      };
      const restoredState = await readState();
      expect(restoredState).toEqual({
        pending: ["verify rebuild"],
        findings: [{ topic: "schema", detail: "no caps allowed" }],
      });
      // Confirm a subsequent explicit update still wins over the restored state.
      await restored!.execute(
        "call-2",
        {
          pending: ["verify rebuild", "rerun smoke"],
          findings: [{ topic: "schema", detail: "restored after restart" }],
        },
        undefined,
        undefined,
        {} as any,
      );
      const secondStateEntries = second.entries.filter(
        (entry) => entry.customType === CARD_STATE_ENTRY_TYPE,
      );
      expect((secondStateEntries.at(-1)?.data as any)?.state).toEqual({
        pending: ["verify rebuild", "rerun smoke"],
        findings: [{ topic: "schema", detail: "restored after restart" }],
      });
    } finally {
      if (previousEnv === undefined)
        delete process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
      else process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = previousEnv;
      await rm(cwd, { recursive: true, force: true });
      await rm(cardsDir, { recursive: true, force: true });
    }
  });

  test("turn_end nudges once activity exceeds the threshold without update_card", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    for (let index = 0; index < 11; index += 1) {
      await extension.toolExecutionEnd({
        toolName: "read",
        isError: false,
      });
    }
    await extension.turnEnd({
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      stopReason: "stop",
      timestamp: 9,
    } as AgentMessage);
    const nudges = extension.sentMessages.filter(
      (entry) => entry.message.customType === CARD_NUDGE_MESSAGE_TYPE,
    );
    expect(nudges.length).toBe(1);
    expect(nudges[0]?.options).toEqual({
      deliverAs: "steer",
      triggerTurn: true,
    });
  });

  test("before_provider_request returns a payload forcing update_card once activity exceeds the threshold", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    for (let index = 0; index < 11; index += 1) {
      await extension.toolExecutionEnd({ toolName: "read", isError: false });
    }
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [
        { type: "function", function: { name: "update_card" } },
        { type: "function", function: { name: "read" } },
      ],
    };
    // The turn's first provider request must never be forced - it's the
    // model's only chance at a free-text reply this turn. Only once it has
    // already responded (a second request going out) can forcing engage.
    const firstRequest = await extension.beforeProviderRequest(payload);
    expect(firstRequest).toBeUndefined();
    const result = await extension.beforeProviderRequest(payload);
    expect(result).toBeDefined();
    expect((result as any).tool_choice).toEqual({
      type: "function",
      function: { name: "update_card" },
    });
  });

  test("before_provider_request does not force tool_choice below the activity threshold", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    await extension.toolExecutionEnd({ toolName: "read", isError: false });
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [{ type: "function", function: { name: "update_card" } }],
    };
    const result = await extension.beforeProviderRequest(payload);
    expect(result).toBeUndefined();
  });

  test("before_provider_request stops forcing after its own cap, independent of the nudge streak", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    for (let index = 0; index < 11; index += 1) {
      await extension.toolExecutionEnd({ toolName: "read", isError: false });
    }
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [{ type: "function", function: { name: "update_card" } }],
    };
    // The turn's very first request never forces, regardless of activity -
    // burn it here so the cap assertions below exercise requests 2/3/4.
    const priming = await extension.beforeProviderRequest(payload);
    expect(priming).toBeUndefined();
    const first = await extension.beforeProviderRequest(payload);
    const second = await extension.beforeProviderRequest(payload);
    const third = await extension.beforeProviderRequest(payload);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(third).toBeUndefined();
  });

  test("a costly read on the turn's first request does not force update_card until the model has replied", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    // One read, but a large one - should push straight past the generic
    // activity threshold rather than needing ten more reads first.
    await extension.toolExecutionEnd({
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: "x".repeat(5000) }] },
    });
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [{ type: "function", function: { name: "update_card" } }],
    };
    // Request 1 of the turn: activity is already over threshold from the
    // costly read, but this is the model's first chance to reply this turn
    // - forcing here would suppress that reply, so it must not force yet.
    const firstRequest = await extension.beforeProviderRequest(payload);
    expect(firstRequest).toBeUndefined();
    // Request 2: the model has now already had (and used) its first-reply
    // opportunity, so the same elevated activity may force update_card.
    const result = await extension.beforeProviderRequest(payload);
    expect(result).toBeDefined();
    expect((result as any).tool_choice).toEqual({
      type: "function",
      function: { name: "update_card" },
    });
  });

  test("a single small read does not force update_card", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    await extension.toolExecutionEnd({
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: "small file" }] },
    });
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [{ type: "function", function: { name: "update_card" } }],
    };
    const result = await extension.beforeProviderRequest(payload);
    expect(result).toBeUndefined();
  });

  test("a thin response to a forced update_card does not reset the activity streak", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    for (let index = 0; index < 11; index += 1) {
      await extension.toolExecutionEnd({ toolName: "read", isError: false });
    }
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [{ type: "function", function: { name: "update_card" } }],
    };
    // Burn the turn's unforceable first request before asserting forcing.
    expect(await extension.beforeProviderRequest(payload)).toBeUndefined();
    const forced = await extension.beforeProviderRequest(payload);
    expect(forced).toBeDefined();

    const tool = extension.tools.find((t) => t.name === "update_card");
    expect(tool).toBeDefined();
    if (!tool) throw new Error("update_card tool missing");
    // Responds to the force with nothing - no pending, no findings.
    await tool.execute("call-1", {}, undefined, undefined, {} as any);

    // Activity never reset, so a single further read keeps it above the
    // threshold and forcing should engage again immediately.
    await extension.toolExecutionEnd({ toolName: "read", isError: false });
    const forcedAgain = await extension.beforeProviderRequest(payload);
    expect(forcedAgain).toBeDefined();
  });

  test("a real response to a forced update_card resets the activity streak", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    for (let index = 0; index < 11; index += 1) {
      await extension.toolExecutionEnd({ toolName: "read", isError: false });
    }
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [{ type: "function", function: { name: "update_card" } }],
    };
    // Burn the turn's unforceable first request before asserting forcing.
    expect(await extension.beforeProviderRequest(payload)).toBeUndefined();
    const forced = await extension.beforeProviderRequest(payload);
    expect(forced).toBeDefined();

    const tool = extension.tools.find((t) => t.name === "update_card");
    expect(tool).toBeDefined();
    if (!tool) throw new Error("update_card tool missing");
    await tool.execute(
      "call-1",
      { findings: [{ topic: "schema", detail: "no caps allowed" }] },
      undefined,
      undefined,
      {} as any,
    );

    // Activity reset to 0, so a single further read stays well below the
    // threshold and forcing should not engage again yet.
    await extension.toolExecutionEnd({ toolName: "read", isError: false });
    const notForcedYet = await extension.beforeProviderRequest(payload);
    expect(notForcedYet).toBeUndefined();
  });

  test("a forced update_card call that cites no active evidence does not reset the activity streak", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Investigate feature X");
    const readId = "read-1";
    // Establishes lastAudit.hotEvidence: one active read of src/a.ts, no
    // mutation, so consumedByDisuse can't have retired it either.
    await extension.project([
      { role: "user", content: "Investigate feature X", timestamp: 1 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: readId,
            name: "read",
            arguments: { path: "src/a.ts" },
          },
        ],
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: readId,
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: "file contents" }],
        timestamp: 3,
      },
    ] as unknown as AgentMessage[]);
    for (let index = 0; index < 11; index += 1) {
      await extension.toolExecutionEnd({ toolName: "read", isError: false });
    }
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [{ type: "function", function: { name: "update_card" } }],
    };
    // Burn the turn's unforceable first request before asserting forcing.
    expect(await extension.beforeProviderRequest(payload)).toBeUndefined();
    const forced = await extension.beforeProviderRequest(payload);
    expect(forced).toBeDefined();

    const tool = extension.tools.find((t) => t.name === "update_card");
    expect(tool).toBeDefined();
    if (!tool) throw new Error("update_card tool missing");
    // Substantive finding, but it cites nothing - src/a.ts is the only path
    // currently held as active evidence and this response ignores it.
    await tool.execute(
      "call-1",
      {
        findings: [
          { topic: "feature X", detail: "looked promising but unrelated" },
        ],
      },
      undefined,
      undefined,
      {} as any,
    );

    const steerCalls = extension.sentMessages.filter(
      (entry) => entry.message.customType === CARD_NUDGE_MESSAGE_TYPE,
    );
    expect(steerCalls.at(-1)?.message.content).toContain("src/a.ts");

    // Activity never reset, so a single further read keeps it above the
    // threshold and forcing should engage again immediately.
    await extension.toolExecutionEnd({ toolName: "read", isError: false });
    const forcedAgain = await extension.beforeProviderRequest(payload);
    expect(forcedAgain).toBeDefined();
  });

  test("a forced update_card call that cites active evidence resets the activity streak", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Investigate feature X");
    const readId = "read-1";
    await extension.project([
      { role: "user", content: "Investigate feature X", timestamp: 1 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: readId,
            name: "read",
            arguments: { path: "src/a.ts" },
          },
        ],
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: readId,
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: "file contents" }],
        timestamp: 3,
      },
    ] as unknown as AgentMessage[]);
    for (let index = 0; index < 11; index += 1) {
      await extension.toolExecutionEnd({ toolName: "read", isError: false });
    }
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [{ type: "function", function: { name: "update_card" } }],
    };
    expect(await extension.beforeProviderRequest(payload)).toBeUndefined();
    const forced = await extension.beforeProviderRequest(payload);
    expect(forced).toBeDefined();

    const tool = extension.tools.find((t) => t.name === "update_card");
    expect(tool).toBeDefined();
    if (!tool) throw new Error("update_card tool missing");
    // Cites the exact path held as active evidence this time.
    await tool.execute(
      "call-1",
      {
        findings: [
          {
            topic: "feature X",
            detail: "lives in src/a.ts",
            sources: ["src/a.ts"],
          },
        ],
      },
      undefined,
      undefined,
      {} as any,
    );

    // Activity reset to 0, so a single further read stays well below the
    // threshold and forcing should not engage again yet.
    await extension.toolExecutionEnd({ toolName: "read", isError: false });
    const notForcedYet = await extension.beforeProviderRequest(payload);
    expect(notForcedYet).toBeUndefined();
  });

  test("before_agent_start appends an unattended-session note when no UI is available", async () => {
    const extension = harness(process.cwd(), { hasUI: false });
    await extension.start();
    const result = await extension.beforeAgentStart("Base system prompt.");
    expect(result).toBeDefined();
    expect(result?.systemPrompt).toContain("Base system prompt.");
    expect(result?.systemPrompt).toContain("running unattended");
  });

  test("before_agent_start leaves the system prompt untouched when a UI is available", async () => {
    const extension = harness(process.cwd(), { hasUI: true });
    await extension.start();
    const result = await extension.beforeAgentStart("Base system prompt.");
    expect(result).toBeUndefined();
  });

  test("before_agent_start does not push a planning turn toward acting instead of concluding with text", async () => {
    const extension = harness(process.cwd(), { hasUI: false });
    await extension.start();
    await extension.input("Plan sympy__sympy-18211. Do not modify files.");
    const result = await extension.beforeAgentStart("Base system prompt.");
    expect(result).toBeDefined();
    expect(result?.systemPrompt).toContain("running unattended");
    expect(result?.systemPrompt).toContain("concluding with a text-only plan");
    expect(result?.systemPrompt).not.toContain(
      "rather than only describing it in text or asking whether to proceed",
    );
  });

  test("before_agent_start still pushes an implementation turn to act rather than only describe", async () => {
    const extension = harness(process.cwd(), { hasUI: false });
    await extension.start();
    await extension.input("Implement sympy__sympy-18211 with a minimal fix.");
    const result = await extension.beforeAgentStart("Base system prompt.");
    expect(result).toBeDefined();
    expect(result?.systemPrompt).toContain(
      "rather than only describing it in text or asking whether to proceed",
    );
  });

  test("the second identical failing attempt is hard-blocked outright, no execution", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    const results: Array<{ block?: boolean; reason?: string } | undefined> = [];
    for (let index = 0; index < 4; index += 1) {
      results.push(
        await extension.call(
          `call-${index}`,
          "read",
          { path: "sympy/solveset.py" },
          { isError: true },
        ),
      );
    }
    // Attempt 1 executes for real (and fails); attempt 2 onward is blocked
    // outright at the tool_call stage before it ever executes - there is no
    // grace repeat and no soft nudge in between, since a call that never
    // executes a second time can never be observed failing (or succeeding)
    // a second time by anything downstream.
    expect(results[0]).toBeUndefined();
    for (const result of results.slice(1)) {
      expect(result?.block).toBe(true);
      expect(typeof result?.reason).toBe("string");
      expect(result?.reason?.length).toBeGreaterThan(0);
    }
    const nudges = extension.sentMessages.filter(
      (entry) =>
        entry.message.customType === CARD_NUDGE_MESSAGE_TYPE &&
        entry.options?.deliverAs === "steer",
    );
    expect(nudges.length).toBe(0);
    // 3 blocked attempts (call-1 through call-3), but the reflection
    // escalation is capped at HARD_BLOCK_REFLECTION_STREAK_CAP (2) so an
    // unattended session doesn't manufacture user turns forever if even
    // this doesn't land.
    expect(extension.sentUserMessages.length).toBe(2);
    for (const entry of extension.sentUserMessages) {
      expect(entry.options?.deliverAs).toBe("steer");
      expect(String(entry.content)).toContain("read");
    }
  });

  test("the second identical successful attempt is hard-blocked outright, no execution", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    const results: Array<{ block?: boolean; reason?: string } | undefined> = [];
    for (let index = 0; index < 4; index += 1) {
      results.push(
        await extension.call(
          `call-${index}`,
          "bash",
          { command: "python reproduce_issue.py" },
          {},
        ),
      );
    }
    expect(results[0]).toBeUndefined();
    for (const result of results.slice(1)) {
      expect(result?.block).toBe(true);
      expect(typeof result?.reason).toBe("string");
      expect(result?.reason?.length).toBeGreaterThan(0);
    }
    const nudges = extension.sentMessages.filter(
      (entry) =>
        entry.message.customType === CARD_NUDGE_MESSAGE_TYPE &&
        entry.options?.deliverAs === "steer",
    );
    expect(nudges.length).toBe(0);
  });

  test("a different call in between resets the hard-block counter", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    const first = await extension.call(
      "call-1",
      "bash",
      { command: "python reproduce_issue.py" },
      {},
    );
    const different = await extension.call(
      "call-2",
      "bash",
      { command: "ls" },
      {},
    );
    const second = await extension.call(
      "call-3",
      "bash",
      { command: "python reproduce_issue.py" },
      {},
    );
    expect(first).toBeUndefined();
    expect(different).toBeUndefined();
    expect(second).toBeUndefined();
  });

  test("a different call in between also resets the reflection-message streak", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    for (let index = 0; index < 2; index += 1) {
      await extension.call(
        `same-${index}`,
        "bash",
        { command: "python reproduce_issue.py" },
        {},
      );
    }
    expect(extension.sentUserMessages.length).toBe(1);
    await extension.call("different", "bash", { command: "ls" }, {});
    for (let index = 0; index < 2; index += 1) {
      await extension.call(
        `same-again-${index}`,
        "bash",
        { command: "python reproduce_issue.py" },
        {},
      );
    }
    // The different call in between reset the streak, so hitting the hard
    // block a second time is a fresh occurrence, not a continuation - it
    // should escalate again rather than staying silenced by the earlier cap.
    expect(extension.sentUserMessages.length).toBe(2);
  });

  test("the hard block never applies to update_card, however many times it repeats", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    for (let index = 0; index < 5; index += 1) {
      const result = await extension.call(
        `call-${index}`,
        "update_card",
        { pending: ["same pending, unchanged"] },
        {},
      );
      expect(result).toBeUndefined();
    }
  });

  test("the hard block counts a prior failure of the same call toward the streak that blocks its next attempt", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    const first = await extension.call(
      "call-1",
      "bash",
      { command: "python reproduce_issue.py" },
      { isError: true },
    );
    const second = await extension.call(
      "call-2",
      "bash",
      { command: "python reproduce_issue.py" },
      {},
    );
    expect(first).toBeUndefined();
    // The second attempt is blocked outright regardless of whether it would
    // have succeeded this time - the streak is tracked by signature alone,
    // independent of outcome, at the tool_call stage before execution ever
    // happens.
    expect(second?.block).toBe(true);
  });

  test("overlapping reads of the same file under shifting offset/limit are recognized as redundant and hard-blocked", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    await extension.project([
      { role: "user", content: "Implement feature X", timestamp: 1 },
      ...readSeed("seed-1", "sympy/solvers/inequalities.py"),
    ]);
    const first = await extension.call(
      "call-1",
      "read",
      { path: "sympy/solvers/inequalities.py", offset: 1, limit: 100 },
      {},
    );
    const second = await extension.call(
      "call-2",
      "read",
      { path: "sympy/solvers/inequalities.py", offset: 50, limit: 30 },
      {},
    );
    // Neither call shares identical arguments with the other, so the plain
    // exact-signature hard block never sees a repeat - only range
    // containment catches this.
    expect(first).toBeUndefined();
    expect(second?.block).toBe(true);
    expect(second?.reason).toContain(
      "already been returned by an earlier read",
    );
    const reflections = extension.sentUserMessages.filter(
      (entry) => entry.options?.deliverAs === "steer",
    );
    expect(reflections.length).toBe(1);
    expect(String(reflections[0]!.content)).toContain(
      "sympy/solvers/inequalities.py",
    );
  });

  test("a successful edit of the same path clears its contained-read streak, so a re-read after it is never blocked", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    await extension.project([
      { role: "user", content: "Implement feature X", timestamp: 1 },
      ...readSeed("seed-read", "sympy/printing/mathematica.py"),
    ]);
    const first = await extension.call(
      "call-1",
      "read",
      { path: "sympy/printing/mathematica.py" },
      {},
    );
    const editResult = await extension.call(
      "call-2",
      "edit",
      { path: "sympy/printing/mathematica.py", edits: [] },
      {},
    );
    // Reflects the edit that just landed - in production this happens
    // automatically on the next provider request's "context" call; the
    // test harness needs the same step made explicit.
    await extension.project([
      { role: "user", content: "Implement feature X", timestamp: 1 },
      ...readSeed("seed-read", "sympy/printing/mathematica.py"),
      ...editSeed("seed-edit", "sympy/printing/mathematica.py"),
    ]);
    // Same exact request as the first read - would have been the second
    // "fully covered" occurrence and blocked outright if the edit in
    // between hadn't invalidated the stale coverage it was recorded
    // against.
    const second = await extension.call(
      "call-3",
      "read",
      { path: "sympy/printing/mathematica.py" },
      {},
    );
    expect(first).toBeUndefined();
    expect(editResult).toBeUndefined();
    expect(second).toBeUndefined();
  });

  test("a failed edit attempt does not clear the contained-read streak", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    await extension.project([
      { role: "user", content: "Implement feature X", timestamp: 1 },
      ...readSeed("seed-read", "sympy/printing/mathematica.py"),
    ]);
    await extension.call(
      "call-1",
      "read",
      { path: "sympy/printing/mathematica.py" },
      {},
    );
    await extension.call(
      "call-2",
      "edit",
      { path: "sympy/printing/mathematica.py", edits: [] },
      { isError: true },
    );
    // The edit never actually landed (and was never reflected in a project()
    // call either), so hotEvidence still shows the read as active - this
    // repeat should still be caught.
    const second = await extension.call(
      "call-3",
      "read",
      { path: "sympy/printing/mathematica.py" },
      {},
    );
    expect(second?.block).toBe(true);
  });

  test("sequential non-overlapping reads of a large file are never blocked, however many chunks", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    const results: Array<{ block?: boolean } | undefined> = [];
    for (let index = 0; index < 5; index += 1) {
      results.push(
        await extension.call(
          `call-${index}`,
          "read",
          {
            path: "sympy/solvers/inequalities.py",
            offset: index * 100 + 1,
            limit: 100,
          },
          {},
        ),
      );
    }
    for (const result of results) expect(result).toBeUndefined();
  });

  test("a read of a different path in between does not reset the original path's contained-repeat streak", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    await extension.project([
      { role: "user", content: "Implement feature X", timestamp: 1 },
      ...readSeed("seed-a", "sympy/solvers/inequalities.py"),
      ...readSeed("seed-b", "sympy/core/relational.py"),
    ]);
    await extension.call(
      "a-1",
      "read",
      { path: "sympy/solvers/inequalities.py", offset: 1, limit: 50 },
      {},
    );
    await extension.call(
      "b-1",
      "read",
      { path: "sympy/core/relational.py", offset: 1, limit: 50 },
      {},
    );
    await extension.call(
      "a-2",
      "read",
      { path: "sympy/solvers/inequalities.py", offset: 10, limit: 10 },
      {},
    );
    await extension.call(
      "b-2",
      "read",
      { path: "sympy/core/relational.py", offset: 10, limit: 10 },
      {},
    );
    await extension.call(
      "a-3",
      "read",
      { path: "sympy/solvers/inequalities.py", offset: 20, limit: 5 },
      {},
    );
    await extension.call(
      "b-3",
      "read",
      { path: "sympy/core/relational.py", offset: 20, limit: 5 },
      {},
    );
    const aFourth = await extension.call(
      "a-4",
      "read",
      { path: "sympy/solvers/inequalities.py", offset: 30, limit: 5 },
      {},
    );
    const bFourth = await extension.call(
      "b-4",
      "read",
      { path: "sympy/core/relational.py", offset: 30, limit: 5 },
      {},
    );
    expect(aFourth?.block).toBe(true);
    expect(bFourth?.block).toBe(true);
  });

  test("near-duplicate grep calls with the same pattern but varying trailing file lists are hard-blocked", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    const first = await extension.call(
      "call-1",
      "bash",
      {
        command:
          'grep -r "def as_set" sympy/core/relational.py sympy/core/expr.py',
      },
      {},
    );
    const second = await extension.call(
      "call-2",
      "bash",
      {
        command:
          'grep -r "def as_set" sympy/core/relational.py sympy/core/expr.py sympy/sets/sets.py',
      },
      {},
    );
    // Neither call shares identical arguments with the other, so the
    // exact-signature hard block never sees a repeat - only the
    // search-pattern normalizer catches this.
    expect(first).toBeUndefined();
    expect(second?.block).toBe(true);
    expect(second?.reason).toContain("near-duplicate");
    const reflections = extension.sentUserMessages.filter(
      (entry) => entry.options?.deliverAs === "steer",
    );
    expect(reflections.length).toBe(1);
    expect(String(reflections[0]!.content)).toContain("def as_set");
  });

  test("legitimately different search patterns sharing a verb are never blocked, however many are run", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    const results: Array<{ block?: boolean } | undefined> = [];
    for (let index = 0; index < 5; index += 1) {
      results.push(
        await extension.call(
          `call-${index}`,
          "bash",
          { command: `grep -r "distinct pattern ${index}" sympy/file.py` },
          {},
        ),
      );
    }
    for (const result of results) expect(result).toBeUndefined();
  });

  test("a non-search bash call interleaved in between does not reset the search pattern's streak", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    const first = await extension.call(
      "grep-1",
      "bash",
      { command: 'grep -r "def as_set" sympy/core/relational.py' },
      {},
    );
    const other = await extension.call(
      "other-1",
      "bash",
      { command: "python reproduce_issue.py" },
      {},
    );
    const second = await extension.call(
      "grep-2",
      "bash",
      { command: 'grep -r "def as_set" sympy/core/expr.py' },
      {},
    );
    expect(first).toBeUndefined();
    expect(other).toBeUndefined();
    // The unrelated bash call in between didn't reset the search-pattern
    // count - the second grep still lands on it as a near-duplicate.
    expect(second?.block).toBe(true);
  });

  test("an exact byte-identical repeat of a search command is handled by the existing exact-signature block, not the near-duplicate one", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    const args = { command: 'grep -r "def as_set" sympy/core/relational.py' };
    await extension.call("call-1", "bash", args, {});
    await extension.call("call-2", "bash", args, {});
    const third = await extension.call("call-3", "bash", args, {});
    expect(third?.block).toBe(true);
    expect(third?.reason).toContain("no new arguments");
  });

  test("a forced update_card call steers the model back to acting, whether thin or substantive", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    for (let index = 0; index < 11; index += 1) {
      await extension.toolExecutionEnd({ toolName: "read", isError: false });
    }
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [{ type: "function", function: { name: "update_card" } }],
    };
    // Burn the turn's unforceable first request before asserting forcing.
    expect(await extension.beforeProviderRequest(payload)).toBeUndefined();
    const forced = await extension.beforeProviderRequest(payload);
    expect(forced).toBeDefined();

    const tool = extension.tools.find((t) => t.name === "update_card");
    expect(tool).toBeDefined();
    if (!tool) throw new Error("update_card tool missing");
    // Thin forced response: tool_choice compelled the call, but there's
    // nothing substantive in it - the model was still cut off mid-task and
    // still needs steering back to acting, not just its own next free turn.
    await tool.execute("call-1", {}, undefined, undefined, {} as any);

    const steerCalls = extension.sentMessages.filter(
      (entry) =>
        entry.message.customType === CARD_NUDGE_MESSAGE_TYPE &&
        entry.options?.deliverAs === "steer",
    );
    expect(steerCalls.length).toBe(1);
  });

  test("a forced substantive update_card call also steers the model back to acting", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    for (let index = 0; index < 11; index += 1) {
      await extension.toolExecutionEnd({ toolName: "read", isError: false });
    }
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [{ type: "function", function: { name: "update_card" } }],
    };
    // Burn the turn's unforceable first request before asserting forcing.
    expect(await extension.beforeProviderRequest(payload)).toBeUndefined();
    const forced = await extension.beforeProviderRequest(payload);
    expect(forced).toBeDefined();

    const tool = extension.tools.find((t) => t.name === "update_card");
    expect(tool).toBeDefined();
    if (!tool) throw new Error("update_card tool missing");
    // Substantive forced response - the trace this fix was built from had
    // exactly this shape (real content, forced call) and the model still
    // stopped afterward instead of executing its own stated plan.
    await tool.execute(
      "call-1",
      { findings: [{ topic: "schema", detail: "no caps allowed" }] },
      undefined,
      undefined,
      {} as any,
    );

    const steerCalls = extension.sentMessages.filter(
      (entry) =>
        entry.message.customType === CARD_NUDGE_MESSAGE_TYPE &&
        entry.options?.deliverAs === "steer",
    );
    expect(steerCalls.length).toBe(1);
  });

  test("a voluntary (non-forced) update_card call does not send the extra steer nudge", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature X");
    const tool = extension.tools.find((t) => t.name === "update_card");
    expect(tool).toBeDefined();
    if (!tool) throw new Error("update_card tool missing");
    await tool.execute(
      "call-1",
      { findings: [{ topic: "schema", detail: "no caps allowed" }] },
      undefined,
      undefined,
      {} as any,
    );

    const steerCalls = extension.sentMessages.filter(
      (entry) =>
        entry.message.customType === CARD_NUDGE_MESSAGE_TYPE &&
        entry.options?.deliverAs === "steer",
    );
    expect(steerCalls.length).toBe(0);
  });

  test("nudging stops after two consecutive misses rather than continuing forever", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature Y");
    for (let cycle = 0; cycle < 4; cycle += 1) {
      for (let index = 0; index < 11; index += 1) {
        await extension.toolExecutionEnd({
          toolName: "read",
          isError: false,
        });
      }
      await extension.turnEnd({
        role: "assistant",
        content: [{ type: "text", text: "still going" }],
        stopReason: "stop",
        timestamp: 10 + cycle,
      } as AgentMessage);
    }
    const nudges = extension.sentMessages.filter(
      (entry) => entry.message.customType === CARD_NUDGE_MESSAGE_TYPE,
    );
    expect(nudges.length).toBe(2);
    const auditSkips = extension.entries.filter(
      (entry) =>
        entry.customType === TASK_STATE_AUDIT_ENTRY_TYPE &&
        (entry.data as any)?.status === "skipped",
    );
    expect(auditSkips.length).toBeGreaterThan(0);
  });

  test("the progress self-assessment nudge fires after enough tool calls of varying, unrelated tool names, and never blocks the call", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature Z");
    // Alternate between two different tools with unrelated, non-repeating
    // arguments each time - proving this is a tool-agnostic pace signal, not
    // duplicate-detection in disguise (no signature or pattern ever repeats
    // here, so none of the exact-repeat/near-duplicate hard blocks engage).
    for (let index = 0; index < 12; index += 1) {
      const toolName = index % 2 === 0 ? "read" : "bash";
      const args =
        toolName === "read"
          ? { path: `sympy/file-${index}.py` }
          : { command: `echo distinct-marker-${index}` };
      const result = await extension.call(`call-${index}`, toolName, args, {});
      expect(result?.block).toBeUndefined();
    }
    expect(extension.sentUserMessages.length).toBe(1);
    expect(extension.sentUserMessages[0]?.options).toEqual({
      deliverAs: "steer",
    });
    expect(String(extension.sentUserMessages[0]?.content)).toContain(
      "tool calls in a row",
    );
  });

  test("a successful mutation resets the progress streak", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature Z");
    for (let index = 0; index < 11; index += 1) {
      await extension.call(
        `call-${index}`,
        "read",
        { path: `sympy/file-${index}.py` },
        {},
      );
    }
    expect(extension.sentUserMessages.length).toBe(0);
    await extension.call(
      "edit-1",
      "edit",
      { path: "sympy/file.py", old: "a", new: "b" },
      {},
    );
    // If the streak had not reset, this next read would be the 12th in a
    // row and would fire the nudge immediately.
    await extension.call(
      "call-after-0",
      "read",
      { path: "sympy/other-0.py" },
      {},
    );
    expect(extension.sentUserMessages.length).toBe(0);
    for (let index = 1; index < 12; index += 1) {
      await extension.call(
        `call-after-${index}`,
        "read",
        { path: `sympy/other-${index}.py` },
        {},
      );
    }
    expect(extension.sentUserMessages.length).toBe(1);
  });

  test("an update_card call resets the progress streak", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature Z");
    for (let index = 0; index < 11; index += 1) {
      await extension.call(
        `call-${index}`,
        "read",
        { path: `sympy/file-${index}.py` },
        {},
      );
    }
    expect(extension.sentUserMessages.length).toBe(0);
    await extension.call("update-1", "update_card", { pending: ["x"] }, {});
    // If the streak had not reset, this next read would be the 12th in a
    // row and would fire the nudge immediately.
    await extension.call(
      "call-after-0",
      "read",
      { path: "sympy/other-0.py" },
      {},
    );
    expect(extension.sentUserMessages.length).toBe(0);
    for (let index = 1; index < 12; index += 1) {
      await extension.call(
        `call-after-${index}`,
        "read",
        { path: `sympy/other-${index}.py` },
        {},
      );
    }
    expect(extension.sentUserMessages.length).toBe(1);
  });

  test("the progress self-assessment nudge is capped per turn", async () => {
    const extension = harness();
    await extension.start();
    await extension.input("Implement feature Z");
    for (let index = 0; index < 40; index += 1) {
      const toolName = index % 2 === 0 ? "read" : "bash";
      const args =
        toolName === "read"
          ? { path: `sympy/file-${index}.py` }
          : { command: `echo marker-${index}` };
      await extension.call(`call-${index}`, toolName, args, {});
    }
    expect(extension.sentUserMessages.length).toBe(2);
  });

  test("update_card pending/findings reach the rendered card every turn", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "context-card-pend-"));
    const cardsDir = await mkdtemp(
      path.join(tmpdir(), "context-card-pend-cards-"),
    );
    const previousEnv = process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
    process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = cardsDir;
    try {
      const extension = harness(cwd, { sessionId: "session-pend" });
      await extension.start();
      await extension.input("Implement the card feature");
      await extension.turnEnd({
        role: "assistant",
        content: [{ type: "text", text: "Working on it." }],
        stopReason: "stop",
        timestamp: 2,
      } as AgentMessage);
      const tool = extension.tools.find((t) => t.name === "update_card");
      expect(tool).toBeDefined();
      if (!tool) throw new Error("update_card tool missing");
      await tool.execute(
        "call-1",
        {
          pending: ["verify rebuild", "rerun smoke"],
          findings: [
            { topic: "schema", detail: "no caps allowed" },
            { topic: "scope", detail: "repo always present" },
          ],
        },
        undefined,
        undefined,
        {} as any,
      );

      const output = await extension.project([
        {
          role: "user",
          content: "Implement the card feature",
          timestamp: 1,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Working on it." }],
          stopReason: "stop",
          timestamp: 2,
        },
      ] as AgentMessage[]);
      // Pending/findings are volatile, so they render in the status
      // message, not the leading (cacheable) card message.
      const status = JSON.stringify(
        output?.messages.find(
          (message: any) => message.customType === STATUS_MESSAGE_TYPE,
        ),
      );
      expect(status).toContain("what's pending: verify rebuild; rerun smoke");
      expect(status).toContain(
        "findings: schema: no caps allowed; scope: repo always present",
      );
    } finally {
      if (previousEnv === undefined)
        delete process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
      else process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = previousEnv;
      await rm(cwd, { recursive: true, force: true });
      await rm(cardsDir, { recursive: true, force: true });
    }
  });

  test("repo appears in the rendered card every turn, even before resuming a prior session", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "context-card-repo-"));
    const cardsDir = await mkdtemp(
      path.join(tmpdir(), "context-card-repo-cards-"),
    );
    const previousEnv = process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
    process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = cardsDir;
    try {
      const extension = harness(cwd, { sessionId: "session-repo" });
      await extension.start();
      await extension.input("Inspect the project");
      const output = await extension.project([
        { role: "user", content: "Inspect the project", timestamp: 1 },
      ] as AgentMessage[]);
      const card = JSON.stringify(output?.messages[0]);
      expect(card).toMatch(/repo:\s+/);
    } finally {
      if (previousEnv === undefined)
        delete process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
      else process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = previousEnv;
      await rm(cwd, { recursive: true, force: true });
      await rm(cardsDir, { recursive: true, force: true });
    }
  });

  test("filesRead reaches the rendered card as a flat line when present", async () => {
    // A bare read with no later mutation stays "active" — and active
    // entries are now omitted from the card entirely, since their content
    // is already visible in the projected transcript. To exercise the
    // rendered "files read:" line, follow the read with a write to the
    // same path so the lease becomes "consumed".
    const cwd = await mkdtemp(path.join(tmpdir(), "context-card-files-"));
    const cardsDir = await mkdtemp(
      path.join(tmpdir(), "context-card-files-cards-"),
    );
    const previousEnv = process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
    process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = cardsDir;
    try {
      const extension = harness(cwd, { sessionId: "session-files" });
      await extension.start();
      await extension.input("Read src/a.ts");
      const readId = "read-1";
      const writeId = "write-1";
      await extension.turnEnd({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: readId,
            name: "read",
            arguments: { path: "src/a.ts" },
          },
        ],
        stopReason: "toolUse",
        timestamp: 2,
      } as unknown as AgentMessage);
      await extension.toolExecutionEnd({
        toolName: "read",
        isError: false,
        result: { content: [{ type: "text", text: "v1" }] },
      });
      await extension.turnEnd({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: writeId,
            name: "write",
            arguments: { path: "src/a.ts", content: "v2" },
          },
        ],
        stopReason: "toolUse",
        timestamp: 4,
      } as unknown as AgentMessage);
      await extension.toolExecutionEnd({
        toolName: "write",
        isError: false,
        result: { content: [{ type: "text", text: "ok" }] },
      });
      await extension.turnEnd({
        role: "assistant",
        content: [{ type: "text", text: "read then wrote a.ts" }],
        stopReason: "stop",
        timestamp: 6,
      } as AgentMessage);
      const output = await extension.project([
        { role: "user", content: "Read src/a.ts", timestamp: 1 },
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: readId,
              name: "read",
              arguments: { path: "src/a.ts" },
            },
          ],
          stopReason: "toolUse",
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: readId,
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "v1" }],
          timestamp: 3,
        },
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: writeId,
              name: "write",
              arguments: { path: "src/a.ts", content: "v2" },
            },
          ],
          stopReason: "toolUse",
          timestamp: 4,
        },
        {
          role: "toolResult",
          toolCallId: writeId,
          toolName: "write",
          isError: false,
          content: [{ type: "text", text: "ok" }],
          timestamp: 5,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "read then wrote a.ts" }],
          stopReason: "stop",
          timestamp: 6,
        },
      ] as AgentMessage[]);
      // filesRead is volatile, so it renders in the status message, not
      // the leading (cacheable) card message.
      const status = JSON.stringify(
        output?.messages.find(
          (message: any) => message.customType === STATUS_MESSAGE_TYPE,
        ),
      );
      // The read is now consumed by the later write on the same path, so
      // it's the one case where the card is expected to mention it.
      expect(status).toMatch(/files read: .+ \(consumed\)/);
    } finally {
      if (previousEnv === undefined)
        delete process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
      else process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = previousEnv;
      await rm(cwd, { recursive: true, force: true });
      await rm(cardsDir, { recursive: true, force: true });
    }
  });

  test("rendered card omits empty fields entirely", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "context-card-empty-"));
    const cardsDir = await mkdtemp(
      path.join(tmpdir(), "context-card-empty-cards-"),
    );
    const previousEnv = process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
    process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = cardsDir;
    try {
      const extension = harness(cwd, { sessionId: "session-empty" });
      await extension.start();
      await extension.input("Inspect the project");
      const output = await extension.project([
        { role: "user", content: "Inspect the project", timestamp: 1 },
      ] as AgentMessage[]);
      const card = JSON.stringify(output?.messages[0]);
      expect(card).not.toContain("what happened:");
      expect(card).not.toContain("what's pending:");
      expect(card).not.toContain("findings:");
      expect(card).not.toContain("files read:");
      expect(card).not.toContain("failures:");
    } finally {
      if (previousEnv === undefined)
        delete process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR;
      else process.env.AGENT_CONTEXT_CARD_TEST_CARDS_DIR = previousEnv;
      await rm(cwd, { recursive: true, force: true });
      await rm(cardsDir, { recursive: true, force: true });
    }
  });
  test("requests within one user turn extend the previous request byte for byte", async () => {
    const extension = harness();
    await extension.start();
    const request: AgentMessage = {
      role: "user",
      content: "Inspect src/a.ts",
      timestamp: 1,
    };
    const first = [request, ...readSeed("r1", "src/a.ts", "v1")];
    const second = [...first, ...readSeed("r2", "src/a.ts", "v1")];
    const firstOut = await extension.project(first);
    const secondOut = await extension.project(second);
    // A fresh projection collapses the repeated read to its newest round;
    // that retirement must wait for the next user turn so the provider's
    // prefix cache can read the first request back.
    const firstWire = firstOut!.messages.map((m) => JSON.stringify(m));
    const secondWire = secondOut!.messages.map((m) => JSON.stringify(m));
    expect(secondWire.slice(0, firstWire.length)).toEqual(firstWire);
    expect(secondWire.length).toBe(firstWire.length + 2);
    expect((extension.entries.at(-1)?.data as any).turnPinned).toBe(true);
    // Fresh hotEvidence still drives the repeat gate inside the pinned turn.
    expect((extension.entries.at(-1)?.data as any).hotEvidence).toHaveLength(1);

    const next = [
      ...second,
      {
        role: "assistant",
        content: [{ type: "text", text: "a.ts is fine" }],
        stopReason: "stop",
        timestamp: 6,
      } as AgentMessage,
      { role: "user", content: "Now check src/b.ts", timestamp: 7 },
    ] as AgentMessage[];
    const nextOut = await extension.project(next);
    expect((extension.entries.at(-1)?.data as any).turnPinned).toBe(false);
    expect(nextOut!.messages.length).toBeLessThan(
      secondOut!.messages.length + 2,
    );
  });

  test("the card header stays byte-identical across user turns and the status follows the latest request", async () => {
    const extension = harness();
    await extension.start();
    const turn1: AgentMessage[] = [
      { role: "user", content: "Inspect the project", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        stopReason: "stop",
        timestamp: 2,
      } as AgentMessage,
    ];
    const out1 = await extension.project(turn1);
    const turn2 = [
      ...turn1,
      { role: "user", content: "Now document it", timestamp: 3 },
      ...readSeed("r1", "README.md"),
    ] as AgentMessage[];
    const out2 = await extension.project(turn2);
    expect(JSON.stringify((out2!.messages[0] as any).content)).toBe(
      JSON.stringify((out1!.messages[0] as any).content),
    );
    expect(JSON.stringify(out2!.messages[0])).not.toContain("LATEST REQUEST");
    const statusIndex = out2!.messages.findIndex(
      (message: any) => message.customType === STATUS_MESSAGE_TYPE,
    );
    expect(out2!.messages[statusIndex - 1]).toMatchObject({
      role: "user",
      content: "Now document it",
    });
    expect(JSON.stringify(out2!.messages[statusIndex])).toContain(
      "LATEST REQUEST: Now document it",
    );
    expect(statusIndex).toBe(out2!.messages.length - 3);
  });
});

describe("context-card-steering flag", () => {
  const passive = { flags: { "context-card-steering": "off" } };

  test("defaults to on: update_card stays active and the audit records on", async () => {
    const extension = harness();
    await extension.start();
    await extension.project([
      { role: "user", content: "Inspect the project", timestamp: 1 },
    ]);
    expect(extension.activeTools()).toContain("update_card");
    expect((extension.entries.at(-1)?.data as any).steeringMode).toBe("on");
  });

  test("off exposes zero extension tools and records off in the audit", async () => {
    const extension = harness(process.cwd(), passive);
    await extension.start();
    await extension.project([
      { role: "user", content: "Inspect the project", timestamp: 1 },
    ]);
    // Registered at load (flag values arrive after load), but never active.
    expect(extension.activeTools()).toEqual(["read", "bash", "edit", "write"]);
    expect(extension.entries.at(-1)?.customType).toBe(AUDIT_ENTRY_TYPE);
    expect((extension.entries.at(-1)?.data as any).steeringMode).toBe("off");
  });

  test("off never sets tool_choice, even after a long no-mutation streak", async () => {
    const extension = harness(process.cwd(), passive);
    await extension.start();
    await extension.input("Implement feature X");
    for (let index = 0; index < 30; index += 1)
      await extension.toolExecutionEnd({
        toolName: "read",
        isError: false,
        result: { content: [{ type: "text", text: "x".repeat(50_000) }] },
      });
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [
        { type: "function", function: { name: "update_card" } },
        { type: "function", function: { name: "read" } },
      ],
    };
    for (let index = 0; index < 5; index += 1) {
      const result = (await extension.beforeProviderRequest(payload)) as any;
      expect(result?.tool_choice).toBeUndefined();
    }
  });

  test("off strips a stray update_card from the payload without touching tool_choice", async () => {
    const extension = harness(process.cwd(), passive);
    await extension.start();
    await extension.input("Implement feature X");
    for (let index = 0; index < 11; index += 1)
      await extension.toolExecutionEnd({ toolName: "read", isError: false });
    const payload = {
      model: "test-model",
      messages: [{ role: "user", content: "test" }],
      tools: [
        { type: "function", function: { name: "update_card" } },
        { name: "update_card" },
        { type: "function", function: { name: "read" } },
      ],
    };
    await extension.beforeProviderRequest(payload);
    const result = (await extension.beforeProviderRequest(payload)) as any;
    expect(result.tools).toEqual([
      { type: "function", function: { name: "read" } },
    ]);
    expect("tool_choice" in result).toBe(false);
  });

  test("off injects no message and blocks no call across repeated reads, searches and exploration", async () => {
    const extension = harness(process.cwd(), passive);
    await extension.start();
    await extension.input("Implement feature X");
    await extension.project([
      { role: "user", content: "Implement feature X", timestamp: 1 },
      ...readSeed("seed-1", "src/a.py"),
    ]);
    const calls: Array<[string, any]> = [];
    for (let index = 0; index < 5; index += 1) {
      calls.push(["read", { path: "src/a.py" }]);
      calls.push(["read", { path: "src/a.py", offset: 1 + index, limit: 5 }]);
      calls.push(["bash", { command: `grep -n foo src/file-${index}.py` }]);
      calls.push(["bash", { command: "grep -n foo src/a.py" }]);
      calls.push(["bash", { command: "grep -n foo src/a.py" }]);
    }
    for (let index = 0; index < 20; index += 1)
      calls.push(["read", { path: `src/other-${index}.py` }]);
    let id = 0;
    for (const [toolName, args] of calls) {
      const gate = await extension.call(`call-${id++}`, toolName, args, {});
      expect(gate?.block).toBeUndefined();
    }
    await extension.turnEnd({
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      stopReason: "stop",
      timestamp: Date.now(),
    } as unknown as AgentMessage);
    expect(extension.sentUserMessages).toEqual([]);
    expect(extension.sentMessages).toEqual([]);
  });

  test("off leaves the system prompt untouched in an unattended session", async () => {
    const extension = harness(process.cwd(), { ...passive, hasUI: false });
    await extension.start();
    await extension.input("Implement feature X");
    expect(await extension.beforeAgentStart("base prompt")).toBeUndefined();
  });

  test("projection output is identical between on and off for the same history", async () => {
    const history: AgentMessage[] = [
      { role: "user", content: "Fix the counter in src/a.py", timestamp: 1 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "l1",
            name: "bash",
            arguments: { command: "ls src" },
          },
        ],
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: "l1",
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: "a.py\nb.py" }],
        timestamp: 3,
      },
      ...readSeed("r1", "src/a.py", "def count(): return 0"),
      ...readSeed("r2", "src/a.py", "def count(): return 0"),
      ...editSeed("e1", "src/a.py"),
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "t1",
            name: "bash",
            arguments: { command: "bun test" },
          },
        ],
        stopReason: "toolUse",
        timestamp: 4,
      },
      {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: "1 pass" }],
        timestamp: 5,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Fixed." }],
        stopReason: "stop",
        timestamp: 6,
      },
      { role: "user", content: "Now document it", timestamp: 7 },
    ] as unknown as AgentMessage[];
    const run = async (flags?: Record<string, string>) => {
      const extension = harness(process.cwd(), { flags });
      await extension.start();
      await extension.input("Fix the counter in src/a.py");
      await extension.turnEnd(history[history.length - 2]!);
      await extension.input("Now document it");
      const output = await extension.project(history);
      const audit = { ...(extension.entries.at(-1)?.data as any) };
      delete audit.steeringMode;
      const messages = (output?.messages ?? []).map((message: any) => ({
        ...message,
        timestamp: 0,
      }));
      return { messages, audit };
    };
    const on = await run();
    const off = await run({ "context-card-steering": "off" });
    expect(on.audit.retiredMessages).toBeGreaterThan(0);
    expect(off.messages).toEqual(on.messages);
    expect(off.audit).toEqual(on.audit);
  });
});
