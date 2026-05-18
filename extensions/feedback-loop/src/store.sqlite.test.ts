import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FeedbackLoopSqliteStore } from "./store.sqlite.js";

const tempDirs = new Set<string>();
const stores = new Set<FeedbackLoopSqliteStore>();

async function createStore(): Promise<FeedbackLoopSqliteStore> {
  const rootDir = await import("node:fs/promises").then((fs) =>
    fs.mkdtemp(path.join(os.tmpdir(), "openclaw-feedback-loop-sqlite-")),
  );
  tempDirs.add(rootDir);
  const store = new FeedbackLoopSqliteStore(rootDir);
  stores.add(store);
  return store;
}

afterEach(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      // ignore close errors during cleanup
    }
  }
  stores.clear();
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

describe("FeedbackLoopSqliteStore", () => {
  it("persists the full approval and revision loop", async () => {
    const store = await createStore();

    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:test",
      userId: "user-1",
      question: "Draft the rollout plan",
      title: "Rollout plan",
    });
    expect(created.request.status).toBe("QUESTION_RECEIVED");

    const proposed = await store.proposeDirection({
      requestId: created.request.id,
      summary: "Start with a rollout outline and confirm scope before execution.",
      outline: ["Goal", "Rollout phases", "Risks"],
      assumptions: ["The release is internal first"],
      openQuestions: ["Do we need a public changelog?"],
    });
    expect(proposed.request.status).toBe("WAITING_DIRECTION_APPROVAL");
    expect(proposed.directions[0]?.outline).toEqual(["Goal", "Rollout phases", "Risks"]);

    await store.decideDirection({
      requestId: created.request.id,
      decision: "approve",
      reason: "Proceed",
      decidedBy: "user-1",
    });
    await store.startReview({ requestId: created.request.id });
    await store.publishResult({
      requestId: created.request.id,
      renderedText: "First draft result",
      content: { sections: ["scope", "plan"] },
      reviewSummary: "Needs stronger risk framing.",
      reviewVerdict: "needs_revision",
      issues: ["Missing rollback note"],
    });
    await store.decideResult({
      requestId: created.request.id,
      decision: "reject",
      reason: "Add rollback details",
      revisionScope: "Risk and rollback section only",
      revisionCategories: ["missing_content"],
      decidedBy: "user-1",
    });
    const revisionApplied = await store.applyRevision({
      requestId: created.request.id,
      summary: "Add rollback details",
      reason: "User requested stronger rollback coverage",
      scope: "Risk and rollback section only",
      categories: ["missing_content"],
      sourceResultVersion: 1,
    });

    expect(revisionApplied.request.status).toBe("EXECUTING");
    expect(revisionApplied.revisions).toHaveLength(1);
    expect(revisionApplied.revisions[0]).toMatchObject({
      scope: "Risk and rollback section only",
      categories: ["missing_content"],
      sourceResultVersion: 1,
    });

    const persisted = await store.getRequest(created.request.id);
    expect(persisted.revisions[0]).toMatchObject({
      scope: "Risk and rollback section only",
      categories: ["missing_content"],
      sourceResultVersion: 1,
    });
  });

  it("resolves the latest active request for a session", async () => {
    const store = await createStore();
    const sessionKey = "agent:main:webchat:session-latest-sqlite";

    const older = await store.createRequest({
      agentId: "main",
      sessionKey,
      question: "First request",
    });
    await store.proposeDirection({
      requestId: older.request.id,
      summary: "First direction",
      outline: ["First section"],
    });

    const newer = await store.createRequest({
      agentId: "main",
      sessionKey,
      question: "Second request",
    });

    const latest = await store.getLatestRequestForSession({ sessionKey });
    expect(latest?.request.id).toBe(newer.request.id);
  });

  it("replaces a reserved approval id with the gateway approval id", async () => {
    const store = await createStore();
    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:approval-reservation-sqlite",
      question: "Confirm the stored direction",
    });

    await store.proposeDirection({
      requestId: created.request.id,
      summary: "Confirm scope before execution.",
      outline: ["Goal", "Deliverable"],
    });
    await store.recordApprovalRequest({
      requestId: created.request.id,
      phase: "direction",
      approvalId: "feedback-reservation:test",
      title: "Direction approval required",
      description: "Question: Confirm the stored direction",
      toolName: "feedback-direction",
      toolCallId: "tool-direction-approval-2",
    });

    const finalized = await store.replaceApprovalRequestId({
      requestId: created.request.id,
      currentApprovalId: "feedback-reservation:test",
      nextApprovalId: "plugin:direction-approval-2",
    });

    expect(finalized.approvals).toHaveLength(1);
    expect(finalized.approvals[0]).toMatchObject({
      id: "plugin:direction-approval-2",
      phase: "direction",
      status: "pending",
      toolName: "feedback-direction",
    });
  });
});
