import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawPluginApi, OpenClawPluginToolContext } from "../api.js";
import { createTestPluginApi } from "../../../test/helpers/plugins/plugin-api.js";
import { createFeedbackDirectionTool } from "./direction-tool.js";
import { FeedbackLoopStore } from "./store.js";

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
    pluginConfig: {
      autoRunDocumentWorker: true,
    },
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
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-feedback-direction-tool-"));
  tempDirs.add(rootDir);
  return new FeedbackLoopStore(rootDir);
}

describe("feedback-direction tool", () => {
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

  it("auto-runs the document worker after approval when enabled in plugin config", async () => {
    const store = await createStore();
    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:test",
      userId: "user-1",
      question: "Write a launch brief for stakeholders",
      title: "Launch brief",
    });
    await store.proposeDirection({
      requestId: created.request.id,
      summary: "Produce a short stakeholder-facing launch brief.",
      outline: ["Overview", "Audience", "Launch plan"],
      assumptions: ["Audience expects a concise summary"],
    });

    queueJsonResponses(
      {
        title: "Stakeholder Launch Brief",
        summary: "A short brief for the upcoming launch.",
        sections: [
          { heading: "Overview", body: "The product launches next month for a pilot group." },
          { heading: "Launch plan", body: "We will onboard the pilot group in phased waves." },
        ],
      },
      {
        reviewVerdict: "pass",
        reviewSummary: "The draft matches the approved direction.",
        issues: [],
      },
    );

    const tool = createFeedbackDirectionTool({
      api: fakeApi(),
      store,
      context: fakeContext(),
    });
    const result = await tool.execute("tool-direction-auto-run", {
      action: "approve",
      requestId: created.request.id,
      decidedBy: "user-1",
    });

    expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      details: {
        request: expect.objectContaining({ status: "WAITING_RESULT_APPROVAL" }),
        results: [
          expect.objectContaining({
            renderedText: expect.stringContaining("# Stakeholder Launch Brief"),
            reviewVerdict: "pass",
          }),
        ],
        document: {
          draft: expect.objectContaining({ title: "Stakeholder Launch Brief" }),
          review: expect.objectContaining({
            reviewVerdict: "pass",
            reviewSummary: "The draft matches the approved direction.",
          }),
        },
      },
    });
  });
});
