import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FeedbackLoopStore } from "./store.js";

const tempDirs = new Set<string>();

async function createStore(): Promise<FeedbackLoopStore> {
  const rootDir = await import("node:fs/promises").then((fs) =>
    fs.mkdtemp(path.join(os.tmpdir(), "openclaw-feedback-loop-")),
  );
  tempDirs.add(rootDir);
  return new FeedbackLoopStore(rootDir);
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

describe("FeedbackLoopStore", () => {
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
    expect(proposed.request.currentDirectionVersion).toBe(1);
    expect(proposed.directions[0]?.outline).toEqual(["Goal", "Rollout phases", "Risks"]);

    const approvedDirection = await store.decideDirection({
      requestId: created.request.id,
      decision: "approve",
      reason: "Proceed",
      decidedBy: "user-1",
    });
    expect(approvedDirection.request.status).toBe("EXECUTING");

    const reviewStarted = await store.startReview({ requestId: created.request.id });
    expect(reviewStarted.request.status).toBe("INTERNAL_REVIEW");

    const firstResult = await store.publishResult({
      requestId: created.request.id,
      renderedText: "First draft result",
      content: { sections: ["scope", "plan"] },
      reviewSummary: "Needs stronger risk framing.",
      reviewVerdict: "needs_revision",
      issues: ["Missing rollback note"],
    });
    expect(firstResult.request.status).toBe("WAITING_RESULT_APPROVAL");
    expect(firstResult.request.currentResultVersion).toBe(1);

    const rejectedResult = await store.decideResult({
      requestId: created.request.id,
      decision: "reject",
      reason: "Add rollback details",
      revisionScope: "Risk and rollback section only",
      decidedBy: "user-1",
    });
    expect(rejectedResult.request.status).toBe("REVISION_REQUESTED");

    const revisionApplied = await store.applyRevision({
      requestId: created.request.id,
      summary: "Add rollback details",
      reason: "User requested stronger rollback coverage",
    });
    expect(revisionApplied.request.status).toBe("EXECUTING");
    expect(revisionApplied.revisions).toHaveLength(1);

    const finalResult = await store.publishResult({
      requestId: created.request.id,
      renderedText: "Final draft result",
      reviewSummary: "Looks good.",
      reviewVerdict: "pass",
    });
    expect(finalResult.request.status).toBe("WAITING_RESULT_APPROVAL");
    expect(finalResult.request.currentResultVersion).toBe(2);

    const approvedResult = await store.decideResult({
      requestId: created.request.id,
      decision: "approve",
      decidedBy: "user-1",
    });
    expect(approvedResult.request.status).toBe("DONE");
    expect(approvedResult.request.closedAt).toBeTruthy();
  });

  it("resolves the latest active request for a session", async () => {
    const store = await createStore();
    const sessionKey = "agent:main:webchat:session-latest";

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

  it("serializes concurrent request mutations without losing versions", async () => {
    const store = await createStore();
    const secondStore = new FeedbackLoopStore(store.rootDir);
    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:concurrent-request",
      question: "Concurrently refine this direction",
    });

    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        (index % 2 === 0 ? store : secondStore).proposeDirection({
          requestId: created.request.id,
          summary: `Direction ${index}`,
        }),
      ),
    );

    const persisted = await store.getRequest(created.request.id);
    expect(persisted.request.currentDirectionVersion).toBe(12);
    expect(persisted.directions).toHaveLength(12);
    expect(new Set(persisted.directions.map((entry) => entry.version)).size).toBe(12);
  });

  it("serializes concurrent session-index updates", async () => {
    const store = await createStore();
    const secondStore = new FeedbackLoopStore(store.rootDir);
    const sessionKey = "agent:main:webchat:concurrent-session-index";
    const created = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        (index % 2 === 0 ? store : secondStore).createRequest({
          agentId: "main",
          sessionKey,
          question: `Question ${index}`,
        }),
      ),
    );

    const persisted = await store.listSessionRequests(sessionKey);
    expect(persisted).toHaveLength(16);
    expect(new Set(persisted.map((entry) => entry.request.id))).toEqual(
      new Set(created.map((entry) => entry.request.id)),
    );
  });

  (process.platform === "win32" ? it.skip : it)(
    "shares mutexes across symlink aliases of the same store root",
    async () => {
      const store = await createStore();
      const aliasRoot = `${store.rootDir}-alias`;
      const fs = await import("node:fs/promises");
      await fs.symlink(store.rootDir, aliasRoot, "dir");
      tempDirs.add(aliasRoot);
      const aliasStore = new FeedbackLoopStore(aliasRoot);
      const created = await store.createRequest({
        agentId: "main",
        sessionKey: "agent:main:webchat:symlink-alias",
        question: "Preserve both writes",
      });

      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          (index % 2 === 0 ? store : aliasStore).proposeDirection({
            requestId: created.request.id,
            summary: `Alias direction ${index}`,
          }),
        ),
      );

      const persisted = await store.getRequest(created.request.id);
      expect(persisted.directions).toHaveLength(10);
      expect(persisted.request.currentDirectionVersion).toBe(10);
    },
  );

  it("stores approval request metadata separately from direction and result decisions", async () => {
    const store = await createStore();
    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:approval-meta",
      question: "Confirm the working plan",
    });

    await store.proposeDirection({
      requestId: created.request.id,
      summary: "Confirm scope before execution.",
      outline: ["Goal", "Deliverable"],
    });
    const requested = await store.recordApprovalRequest({
      requestId: created.request.id,
      phase: "direction",
      approvalId: "plugin:direction-approval-1",
      title: "Direction approval required",
      description: "Question: Confirm the working plan",
      toolName: "feedback-direction",
      toolCallId: "tool-direction-approval-1",
    });
    expect(requested.approvals).toHaveLength(1);
    expect(requested.approvals[0]).toMatchObject({
      id: "plugin:direction-approval-1",
      phase: "direction",
      status: "pending",
      targetVersion: 1,
    });

    const resolved = await store.resolveApproval({
      requestId: created.request.id,
      approvalId: "plugin:direction-approval-1",
      status: "approved",
      gatewayDecision: "allow-once",
    });
    expect(resolved.approvals[0]).toMatchObject({
      id: "plugin:direction-approval-1",
      status: "approved",
      gatewayDecision: "allow-once",
    });
    expect(resolved.approvals[0].resolvedAt).toBeTruthy();
  });

  it("replaces a reserved approval id with the gateway approval id", async () => {
    const store = await createStore();
    const created = await store.createRequest({
      agentId: "main",
      sessionKey: "agent:main:webchat:approval-reservation",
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
