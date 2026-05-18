import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFeedbackDocumentTool } from "./document-tool.js";
import { FeedbackLoopStore } from "./store.js";
import type { OpenClawPluginApi, OpenClawPluginToolContext } from "../api.js";
import { createTestPluginApi } from "../../../test/helpers/plugins/plugin-api.js";

const runEmbeddedPiAgent = vi.fn(async () => ({
  meta: {},
  payloads: [{ text: "{}" }],
}));
const tempDirs = new Set<string>();

function fakeApi(overrides: Partial<OpenClawPluginApi> = {}): OpenClawPluginApi {
  return createTestPluginApi({
    id: "feedback-loop",
    name: "feedback-loop",
    source: "test",
    config: {
      agents: {
        defaults: {
          workspace: "/tmp",
          model: { primary: "openai-codex/gpt-5.2" },
        },
      },
    } as any,
    pluginConfig: {},
    runtime: {
      version: "test",
      agent: { runEmbeddedPiAgent },
    } as any,
    resolvePath: (input) => input,
    ...overrides,
  });
}

function fakeContext(overrides: Partial<OpenClawPluginToolContext> = {}): OpenClawPluginToolContext {
  return {
    config: {} as any,
    workspaceDir: "/tmp",
    agentDir: "/tmp",
    agentId: "main",
    sessionKey: "agent:main:webchat:test",
    requesterSenderId: "user-1",
    sandboxed: false,
    ...overrides,
  };
}

function queueJsonResponses(...payloads: unknown[]) {
  for (const payload of payloads) {
    runEmbeddedPiAgent.mockResolvedValueOnce({
      meta: {},
      payloads: [{ text: JSON.stringify(payload) }],
    });
  }
}

async function createStore(): Promise<FeedbackLoopStore> {
  const fs = await import("node:fs/promises");
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-feedback-document-tool-"));
  tempDirs.add(rootDir);
  return new FeedbackLoopStore(rootDir);
}

describe("feedback-document tool", () => {
  beforeEach(() => {
    runEmbeddedPiAgent.mockReset();
  });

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

  it("generates, reviews, and publishes a document draft", async () => {
    const store = await createStore();
    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:test",
      userId: "user-1",
      question: "Write an internal beta launch plan",
      title: "Beta launch plan",
    });
    await store.proposeDirection({
      requestId: created.request.id,
      summary: "Draft a concise internal launch plan for leadership.",
      outline: ["Goal", "Scope", "Timeline", "Risks"],
      assumptions: ["Leadership needs a one-page answer"],
    });
    await store.decideDirection({
      requestId: created.request.id,
      decision: "approve",
      decidedBy: "user-1",
    });

    queueJsonResponses(
      {
        title: "Internal Beta Launch Plan",
        summary: "A concise plan for leadership review.",
        audience: "internal leadership",
        tone: "clear and concise",
        sections: [
          { heading: "Goal", body: "Launch the internal beta next month with clear owners." },
          { heading: "Timeline", body: "Week 1 for readiness, week 2 for launch, week 3 for review." },
        ],
      },
      {
        reviewVerdict: "pass",
        reviewSummary: "The draft matches the approved direction.",
        issues: [],
      },
    );

    const tool = createFeedbackDocumentTool({
      api: fakeApi(),
      store,
      context: fakeContext(),
    });
    const result = await tool.execute("tool-document-1", {
      action: "run",
      requestId: created.request.id,
    });

    expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      details: {
        request: expect.objectContaining({ status: "WAITING_RESULT_APPROVAL" }),
        document: {
          draft: expect.objectContaining({ title: "Internal Beta Launch Plan" }),
          review: expect.objectContaining({ reviewVerdict: "pass" }),
        },
        results: [
          expect.objectContaining({
            reviewVerdict: "pass",
            reviewSummary: "The draft matches the approved direction.",
          }),
        ],
      },
    });
  });

  it("throws when the workflow is not ready for execution", async () => {
    const store = await createStore();
    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:test",
      question: "Write a launch plan",
    });

    const tool = createFeedbackDocumentTool({
      api: fakeApi(),
      store,
      context: fakeContext(),
    });

    await expect(
      tool.execute("tool-document-2", {
        action: "run",
        requestId: created.request.id,
      }),
    ).rejects.toThrow(/requires request status EXECUTING or INTERNAL_REVIEW/i);
  });
});
