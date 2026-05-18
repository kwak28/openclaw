import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawPluginToolContext } from "../api.js";
import { createFeedbackRevisionTool } from "./revision-tool.js";
import { FeedbackLoopStore } from "./store.js";

const tempDirs = new Set<string>();

async function createStore(): Promise<FeedbackLoopStore> {
  const rootDir = await import("node:fs/promises").then((fs) =>
    fs.mkdtemp(path.join(os.tmpdir(), "openclaw-feedback-revision-tool-")),
  );
  tempDirs.add(rootDir);
  return new FeedbackLoopStore(rootDir);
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

describe("feedback-revision tool", () => {
  it("derives a surgical revision from the latest rejected result", async () => {
    const store = await createStore();
    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:test",
      userId: "user-1",
      question: "Write an executive launch memo",
    });
    await store.proposeDirection({
      requestId: created.request.id,
      summary: "Draft an executive memo for the launch.",
      outline: ["Overview", "Timeline", "Risks"],
    });
    await store.decideDirection({
      requestId: created.request.id,
      decision: "approve",
      decidedBy: "user-1",
    });
    await store.publishResult({
      requestId: created.request.id,
      renderedText: "First draft",
      content: { title: "Launch memo" },
      reviewSummary: "Good structure, but rollback coverage is missing.",
      reviewVerdict: "needs_revision",
      issues: ["Add rollback section", "Make tone more executive"],
    });
    await store.decideResult({
      requestId: created.request.id,
      decision: "reject",
      reason: "Keep the structure, but make it more executive and add rollback coverage.",
      revisionScope: "Tone and rollback section only",
      revisionCategories: ["tone", "missing_content"],
      decidedBy: "user-1",
    });

    const tool = createFeedbackRevisionTool({
      store,
      context: fakeContext(),
    });
    const result = await tool.execute("tool-revision-1", {
      action: "apply",
      requestId: created.request.id,
    });

    expect(result).toMatchObject({
      details: {
        request: expect.objectContaining({ status: "EXECUTING" }),
        revisions: [
          expect.objectContaining({
            summary: "Tone and rollback section only",
            scope: "Tone and rollback section only",
            categories: ["tone", "missing_content"],
            sourceResultVersion: 1,
          }),
        ],
      },
    });
    expect(result).toMatchObject({
      details: {
        revisions: [
          expect.objectContaining({
            reason: expect.stringContaining("Preserve unaffected sections, structure, and wording"),
          }),
        ],
      },
    });
  });
});
