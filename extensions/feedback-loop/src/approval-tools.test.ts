import os from "node:os";
import path from "node:path";
import { callGatewayTool } from "openclaw/plugin-sdk/agent-harness";
import type { OpenClawPluginToolContext } from "../api.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFeedbackDirectionTool } from "./direction-tool.js";
import { createFeedbackResultTool } from "./result-tool.js";
import { FeedbackLoopStore } from "./store.js";

vi.mock("openclaw/plugin-sdk/agent-harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness")>()),
  callGatewayTool: vi.fn(),
}));

const mockCallGatewayTool = vi.mocked(callGatewayTool);
const tempDirs = new Set<string>();

async function createStore(): Promise<FeedbackLoopStore> {
  const fs = await import("node:fs/promises");
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-feedback-loop-tool-"));
  tempDirs.add(rootDir);
  return new FeedbackLoopStore(rootDir);
}

function fakeContext(overrides: Partial<OpenClawPluginToolContext> = {}): OpenClawPluginToolContext {
  return {
    agentId: "main",
    sessionKey: "agent:main:webchat:test",
    sessionId: "session-1",
    messageChannel: "webchat",
    agentAccountId: "acct-1",
    requesterSenderId: "user-1",
    deliveryContext: {
      channel: "webchat",
      to: "conversation:test",
      threadId: "thread:test",
      accountId: "acct-1",
    },
    ...overrides,
  };
}

afterEach(async () => {
  const fs = await import("node:fs/promises");
  await Promise.all(
    Array.from(tempDirs).map(async (dir) => {
      try {
        await fs.rm(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }),
  );
  tempDirs.clear();
});

describe("feedback-loop approval tools", () => {
  beforeEach(() => {
    mockCallGatewayTool.mockReset();
  });

  it("moves direction approval into execution after plugin approval", async () => {
    const store = await createStore();
    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:test",
      userId: "user-1",
      question: "Draft a launch checklist",
    });
    await store.proposeDirection({
      requestId: created.request.id,
      summary: "Outline the checklist first, then execute after approval.",
    });

    mockCallGatewayTool
      .mockResolvedValueOnce({ id: "plugin:direction-1", status: "accepted" })
      .mockResolvedValueOnce({ id: "plugin:direction-1", decision: "allow-once" });

    const tool = createFeedbackDirectionTool({
      store,
      context: fakeContext(),
    });
    const result = await tool.execute("tool-direction-1", {
      action: "request-approval",
      requestId: created.request.id,
    });

    expect(mockCallGatewayTool.mock.calls.map(([method]) => method)).toEqual([
      "plugin.approval.request",
      "plugin.approval.waitDecision",
    ]);
    expect(result).toMatchObject({
      details: {
        request: expect.objectContaining({ status: "EXECUTING" }),
        approvals: [expect.objectContaining({ id: "plugin:direction-1", status: "approved" })],
      },
    });
  });

  it("moves result approval into revision when plugin approval denies the result", async () => {
    const store = await createStore();
    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:test",
      userId: "user-1",
      question: "Prepare the final publishable answer",
    });
    await store.proposeDirection({
      requestId: created.request.id,
      summary: "Draft the answer and present it for final approval.",
    });
    await store.decideDirection({
      requestId: created.request.id,
      decision: "approve",
      decidedBy: "user-1",
    });
    await store.publishResult({
      requestId: created.request.id,
      renderedText: "Candidate final answer",
      reviewSummary: "Looks ready for the user.",
      reviewVerdict: "pass",
    });

    mockCallGatewayTool
      .mockResolvedValueOnce({ id: "plugin:result-1", status: "accepted" })
      .mockResolvedValueOnce({ id: "plugin:result-1", decision: "deny" });

    const tool = createFeedbackResultTool({
      store,
      context: fakeContext(),
    });
    const result = await tool.execute("tool-result-1", {
      action: "request-approval",
      requestId: created.request.id,
      revisionScope: "Tone and level of detail",
      revisionCategories: ["tone", "scope"],
    });

    expect(mockCallGatewayTool.mock.calls.map(([method]) => method)).toEqual([
      "plugin.approval.request",
      "plugin.approval.waitDecision",
    ]);
    expect(result).toMatchObject({
      details: {
        request: expect.objectContaining({ status: "REVISION_REQUESTED" }),
        approvals: [expect.objectContaining({ id: "plugin:result-1", status: "denied" })],
        resultDecisions: [
          expect.objectContaining({
            decision: "reject",
            revisionScope: "Tone and level of detail",
            revisionCategories: ["tone", "scope"],
          }),
        ],
      },
    });
  });

  it("does not emit a second gateway approval request when one is already pending", async () => {
    const store = await createStore();
    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:test",
      userId: "user-1",
      question: "Draft a launch checklist",
    });
    await store.proposeDirection({
      requestId: created.request.id,
      summary: "Outline the checklist first, then execute after approval.",
    });
    await store.recordApprovalRequest({
      requestId: created.request.id,
      phase: "direction",
      approvalId: "feedback-reservation:pending",
      title: "Direction approval required",
      description: "Question: Draft a launch checklist",
      toolName: "feedback-direction",
      toolCallId: "tool-direction-pending",
    });

    const tool = createFeedbackDirectionTool({
      store,
      context: fakeContext(),
    });

    await expect(
      tool.execute("tool-direction-2", {
        action: "request-approval",
        requestId: created.request.id,
      }),
    ).rejects.toThrow(/pending direction approval already exists/i);
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });
});
