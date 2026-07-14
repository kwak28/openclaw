import type {
  AnyAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { describe, expect, it, vi } from "vitest";
import type { BoundTaskFlow, FeedbackFlow } from "./state.js";
import { createFeedbackTools } from "./tools.js";

const FLOW_ID = "11111111-1111-4111-8111-111111111111";
const APPROVAL_ID = "plugin:22222222-2222-4222-8222-222222222222";
const ABORT_APPROVAL_ID = "plugin:33333333-3333-4333-8333-333333333333";
const IMPOSSIBLE_APPROVAL_ID = "plugin:44444444-4444-4444-8444-444444444444";

function clone<T>(value: T): T {
  return structuredClone(value);
}

function createTaskFlowHarness() {
  let current: FeedbackFlow | undefined;

  const read = () => (current ? clone(current) : undefined);
  const write = (next: FeedbackFlow) => {
    current = clone(next);
    return clone(next);
  };
  const mutate = (
    flowId: string,
    expectedRevision: number,
    patch: Partial<FeedbackFlow> & { stateJson?: unknown; waitJson?: unknown },
  ) => {
    if (!current || current.flowId !== flowId) {
      return { applied: false as const, code: "not_found" as const };
    }
    if (current.revision !== expectedRevision) {
      return {
        applied: false as const,
        code: "revision_conflict" as const,
        current: read(),
      };
    }
    const next = write({
      ...current,
      ...patch,
      revision: current.revision + 1,
      updatedAt: Date.now(),
    } as FeedbackFlow);
    return { applied: true as const, flow: next };
  };

  const taskFlow = {
    sessionKey: "agent:main:test:direct:one",
    tryCreateManaged: (input: {
      controllerId: string;
      goal: string;
      status?: FeedbackFlow["status"];
      notifyPolicy?: FeedbackFlow["notifyPolicy"];
      currentStep?: string | null;
      stateJson?: unknown;
      waitJson?: unknown;
      createdAt?: number;
      updatedAt?: number;
    }) => {
      if (current) {
        return null;
      }
      const now = input.createdAt ?? Date.now();
      return write({
        flowId: FLOW_ID,
        syncMode: "managed",
        ownerKey: "agent:main:test:direct:one",
        controllerId: input.controllerId,
        revision: 0,
        status: input.status ?? "queued",
        notifyPolicy: input.notifyPolicy ?? "silent",
        goal: input.goal,
        ...(input.currentStep ? { currentStep: input.currentStep } : {}),
        ...(input.stateJson !== undefined ? { stateJson: clone(input.stateJson) as never } : {}),
        ...(input.waitJson !== undefined ? { waitJson: clone(input.waitJson) as never } : {}),
        createdAt: now,
        updatedAt: input.updatedAt ?? now,
      });
    },
    get: (flowId: string) => (flowId === FLOW_ID ? read() : undefined),
    list: () => (current ? [read()!] : []),
    setWaiting: (input: {
      flowId: string;
      expectedRevision: number;
      currentStep?: string | null;
      stateJson?: unknown;
      waitJson?: unknown;
    }) =>
      mutate(input.flowId, input.expectedRevision, {
        status: "waiting",
        ...(input.currentStep ? { currentStep: input.currentStep } : {}),
        stateJson: clone(input.stateJson) as never,
        waitJson: clone(input.waitJson) as never,
      }),
    resume: (input: {
      flowId: string;
      expectedRevision: number;
      status?: "queued" | "running";
      currentStep?: string | null;
      stateJson?: unknown;
    }) =>
      mutate(input.flowId, input.expectedRevision, {
        status: input.status ?? "queued",
        ...(input.currentStep ? { currentStep: input.currentStep } : {}),
        stateJson: clone(input.stateJson) as never,
        waitJson: undefined,
      }),
    finish: (input: { flowId: string; expectedRevision: number; stateJson?: unknown }) =>
      mutate(input.flowId, input.expectedRevision, {
        status: "succeeded",
        stateJson: clone(input.stateJson) as never,
        waitJson: undefined,
        endedAt: Date.now(),
      }),
  } as unknown as BoundTaskFlow;

  return {
    taskFlow,
    current: () => read(),
    corruptState: (value: unknown) => {
      if (!current) {
        throw new Error("flow missing");
      }
      current = { ...current, stateJson: clone(value) as never };
    },
    corruptWait: (value: unknown) => {
      if (!current) {
        throw new Error("flow missing");
      }
      current = { ...current, waitJson: clone(value) as never };
    },
  };
}

function defaultGatewayRequest() {
  return vi.fn(async (method: string) => {
    if (method === "plugin.approval.request") {
      return {
        status: "accepted",
        id: APPROVAL_ID,
        expiresAtMs: Date.now() + 120_000,
      };
    }
    if (method === "plugin.approval.waitDecision") {
      return { id: APPROVAL_ID, decision: "allow-once" };
    }
    if (method === "plugin.approval.resolve") {
      return { ok: true };
    }
    throw new Error(`unexpected gateway method: ${method}`);
  });
}

function createApi(params: {
  taskFlow: BoundTaskFlow;
  gatewayRequest?: ReturnType<typeof vi.fn>;
  llmComplete?: ReturnType<typeof vi.fn>;
}) {
  const gatewayRequest = params.gatewayRequest ?? defaultGatewayRequest();
  const llmComplete = params.llmComplete ?? vi.fn();
  const api = {
    runtime: {
      tasks: {
        managedFlows: {
          fromToolContext: vi.fn(() => params.taskFlow),
        },
      },
      gateway: {
        isAvailable: vi.fn(async () => true),
        request: gatewayRequest,
      },
      llm: {
        complete: llmComplete,
      },
    },
  } as unknown as OpenClawPluginApi;
  return { api, gatewayRequest, llmComplete };
}

function context(senderId = "user-one"): OpenClawPluginToolContext {
  return {
    sessionKey: "agent:main:test:direct:one",
    agentId: "main",
    requesterSenderId: senderId,
    messageChannel: "test",
    deliveryContext: { channel: "test", to: senderId, accountId: "default" },
  };
}

function tool(tools: AnyAgentTool[], name: string): AnyAgentTool {
  const found = tools.find((entry) => entry.name === name);
  if (!found) {
    throw new Error(`tool missing: ${name}`);
  }
  return found;
}

function snapshot(result: Awaited<ReturnType<AnyAgentTool["execute"]>>) {
  const details = result.details as {
    request: {
      requestId: string;
      revision: number;
      status: string;
      phase: string;
      directionVersion: number;
      resultVersion: number;
      result?: { reviewVerdict?: string };
    };
  };
  return details.request;
}

async function createRequest(tools: AnyAgentTool[]) {
  return snapshot(
    await tool(tools, "feedback-request").execute("call-create", {
      action: "create",
      question: "Prepare a safe launch plan.",
      title: "Launch plan",
    }),
  );
}

async function createExecuting(tools: AnyAgentTool[]) {
  const created = await createRequest(tools);
  const proposed = snapshot(
    await tool(tools, "feedback-direction").execute("call-propose", {
      action: "propose",
      requestId: created.requestId,
      expectedRevision: created.revision,
      summary: "Produce a staged plan with explicit rollback.",
      outline: ["Scope", "Validation", "Rollback"],
    }),
  );
  return snapshot(
    await tool(tools, "feedback-direction").execute("call-approve-direction", {
      action: "request-approval",
      requestId: proposed.requestId,
      expectedRevision: proposed.revision,
    }),
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

describe("feedback-loop tools", () => {
  it("keeps requests session-sender owned and exposes no direct decision actions", async () => {
    const harness = createTaskFlowHarness();
    const { api } = createApi({ taskFlow: harness.taskFlow });
    const ownerTools = createFeedbackTools(api, context("user-one"));
    const created = await createRequest(ownerTools);

    const otherTools = createFeedbackTools(api, context("user-two"));
    await expect(
      tool(otherTools, "feedback-request").execute("call-get", {
        action: "get",
        requestId: created.requestId,
      }),
    ).rejects.toThrow("not found");

    const directionActions = (
      tool(ownerTools, "feedback-direction").parameters as unknown as {
        properties: { action: { enum: string[] } };
      }
    ).properties.action.enum;
    const resultActions = (
      tool(ownerTools, "feedback-result").parameters as unknown as {
        properties: { action: { enum: string[] } };
      }
    ).properties.action.enum;
    expect(directionActions).toEqual(["propose", "request-approval"]);
    expect(resultActions).toEqual(["start-review", "publish", "request-approval"]);
  });

  it("binds native approval to the exact direction version and allow-once decision", async () => {
    const harness = createTaskFlowHarness();
    const { api, gatewayRequest } = createApi({ taskFlow: harness.taskFlow });
    const tools = createFeedbackTools(api, context());
    const executing = await createExecuting(tools);

    expect(executing.phase).toBe("executing");
    expect(executing.status).toBe("running");
    expect(executing.directionVersion).toBe(1);
    const requestCall = gatewayRequest.mock.calls.find(
      (call) => call[0] === "plugin.approval.request",
    );
    expect(requestCall?.[1]).toMatchObject({
      pluginId: "feedback-loop",
      sessionKey: "agent:main:test:direct:one",
      allowedDecisions: ["allow-once", "deny"],
      twoPhase: true,
    });
  });

  it("admits only one concurrent approval request for a shared revision", async () => {
    const harness = createTaskFlowHarness();
    const requestStarted = deferred<void>();
    const releaseRequest = deferred<void>();
    const gatewayRequest = vi.fn(async (method: string) => {
      if (method === "plugin.approval.request") {
        requestStarted.resolve();
        await releaseRequest.promise;
        return { status: "accepted", id: APPROVAL_ID };
      }
      if (method === "plugin.approval.waitDecision") {
        return { decision: "allow-once" };
      }
      return { ok: true };
    });
    const { api } = createApi({ taskFlow: harness.taskFlow, gatewayRequest });
    const tools = createFeedbackTools(api, context());
    const created = await createRequest(tools);
    const proposed = snapshot(
      await tool(tools, "feedback-direction").execute("call-propose", {
        action: "propose",
        requestId: created.requestId,
        expectedRevision: created.revision,
        summary: "One exact proposal.",
      }),
    );
    const first = tool(tools, "feedback-direction").execute("call-first", {
      action: "request-approval",
      requestId: proposed.requestId,
      expectedRevision: proposed.revision,
    });
    await requestStarted.promise;
    await expect(
      tool(tools, "feedback-direction").execute("call-second", {
        action: "request-approval",
        requestId: proposed.requestId,
        expectedRevision: proposed.revision,
      }),
    ).rejects.toThrow("revision conflict");
    releaseRequest.resolve();
    await expect(first).resolves.toBeDefined();
    expect(
      gatewayRequest.mock.calls.filter((call) => call[0] === "plugin.approval.request"),
    ).toHaveLength(1);
  });

  it("never opens final approval for a failed review", async () => {
    const harness = createTaskFlowHarness();
    const { api, gatewayRequest } = createApi({ taskFlow: harness.taskFlow });
    const tools = createFeedbackTools(api, context());
    const executing = await createExecuting(tools);
    const reviewing = snapshot(
      await tool(tools, "feedback-result").execute("call-review", {
        action: "start-review",
        requestId: executing.requestId,
        expectedRevision: executing.revision,
      }),
    );
    const failed = snapshot(
      await tool(tools, "feedback-result").execute("call-publish", {
        action: "publish",
        requestId: reviewing.requestId,
        expectedRevision: reviewing.revision,
        renderedText: "Incomplete draft",
        reviewVerdict: "fail",
        reviewSummary: "Rollback is missing.",
        issues: ["Add rollback."],
      }),
    );
    expect(failed.phase).toBe("revision_required");
    const approvalsBefore = gatewayRequest.mock.calls.length;
    await expect(
      tool(tools, "feedback-result").execute("call-final-approval", {
        action: "request-approval",
        requestId: failed.requestId,
        expectedRevision: failed.revision,
      }),
    ).rejects.toThrow("result_approval");
    expect(gatewayRequest.mock.calls).toHaveLength(approvalsBefore);
  });

  it("uses exactly two session-bound LLM calls and publishes only a passed document", async () => {
    const harness = createTaskFlowHarness();
    const llmComplete = vi
      .fn()
      .mockResolvedValueOnce({ text: JSON.stringify({ renderedText: "# Safe plan" }) })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          reviewVerdict: "pass",
          reviewSummary: "All requested sections are present.",
          issues: [],
        }),
      });
    const { api } = createApi({ taskFlow: harness.taskFlow, llmComplete });
    const tools = createFeedbackTools(api, context());
    const executing = await createExecuting(tools);
    const published = snapshot(
      await tool(tools, "feedback-document").execute("call-document", {
        action: "run",
        requestId: executing.requestId,
        expectedRevision: executing.revision,
      }),
    );

    expect(published.phase).toBe("result_approval");
    expect(published.result?.reviewVerdict).toBe("pass");
    expect(llmComplete).toHaveBeenCalledTimes(2);
    const first = llmComplete.mock.calls[0]?.[0] as Record<string, unknown>;
    const second = llmComplete.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(first.signal).toBe(second.signal);
    expect(first).not.toHaveProperty("provider");
    expect(first).not.toHaveProperty("model");
    expect(first).not.toHaveProperty("agentId");
    expect(second).not.toHaveProperty("provider");
    expect(second).not.toHaveProperty("model");
    expect(second).not.toHaveProperty("agentId");
  });

  it("restores execution after an invalid first document response without a retry call", async () => {
    const harness = createTaskFlowHarness();
    const llmComplete = vi.fn(async () => ({ text: "not-json" }));
    const { api } = createApi({ taskFlow: harness.taskFlow, llmComplete });
    const tools = createFeedbackTools(api, context());
    const executing = await createExecuting(tools);
    await expect(
      tool(tools, "feedback-document").execute("call-document", {
        action: "run",
        requestId: executing.requestId,
        expectedRevision: executing.revision,
      }),
    ).rejects.toThrow("invalid JSON");
    expect(llmComplete).toHaveBeenCalledTimes(1);
    const restored = harness.current();
    if (!restored) {
      throw new Error("restored flow missing");
    }
    expect((restored.stateJson as { phase?: string }).phase).toBe("executing");
  });

  it("compensates an aborted approval with deny and never leaves execution approved", async () => {
    const harness = createTaskFlowHarness();
    const waitStarted = deferred<void>();
    const gatewayRequest = vi.fn(async (method: string) => {
      if (method === "plugin.approval.request") {
        return { status: "accepted", id: ABORT_APPROVAL_ID };
      }
      if (method === "plugin.approval.waitDecision") {
        waitStarted.resolve();
        return await new Promise<never>(() => {});
      }
      if (method === "plugin.approval.resolve") {
        return { ok: true };
      }
      throw new Error("unexpected method");
    });
    const { api } = createApi({ taskFlow: harness.taskFlow, gatewayRequest });
    const tools = createFeedbackTools(api, context());
    const created = await createRequest(tools);
    const proposed = snapshot(
      await tool(tools, "feedback-direction").execute("call-propose", {
        action: "propose",
        requestId: created.requestId,
        expectedRevision: created.revision,
        summary: "Abort-safe proposal.",
      }),
    );
    const controller = new AbortController();
    const pending = tool(tools, "feedback-direction").execute(
      "call-abort",
      {
        action: "request-approval",
        requestId: proposed.requestId,
        expectedRevision: proposed.revision,
      },
      controller.signal,
    );
    await waitStarted.promise;
    controller.abort(new Error("test abort"));
    const result = snapshot(await pending);
    expect(result.phase).toBe("awaiting_direction");
    expect(gatewayRequest).toHaveBeenCalledWith(
      "plugin.approval.resolve",
      { id: ABORT_APPROVAL_ID, decision: "deny" },
      { timeoutMs: 10_000 },
    );
  });

  it("rejects a non-UUID plugin approval id after compensating with deny", async () => {
    const harness = createTaskFlowHarness();
    const malformedApprovalId = `plugin:${"-".repeat(36)}`;
    const gatewayRequest = vi.fn(async (method: string) => {
      if (method === "plugin.approval.request") {
        return { status: "accepted", id: malformedApprovalId };
      }
      if (method === "plugin.approval.resolve") {
        return { ok: true };
      }
      throw new Error("unexpected method");
    });
    const { api } = createApi({ taskFlow: harness.taskFlow, gatewayRequest });
    const tools = createFeedbackTools(api, context());
    const created = await createRequest(tools);
    const proposed = snapshot(
      await tool(tools, "feedback-direction").execute("call-propose", {
        action: "propose",
        requestId: created.requestId,
        expectedRevision: created.revision,
        summary: "Reject malformed approval identifiers.",
      }),
    );

    await expect(
      tool(tools, "feedback-direction").execute("call-malformed-id", {
        action: "request-approval",
        requestId: proposed.requestId,
        expectedRevision: proposed.revision,
      }),
    ).rejects.toThrow("invalid id");
    expect(gatewayRequest).toHaveBeenCalledWith(
      "plugin.approval.resolve",
      { id: malformedApprovalId, decision: "deny" },
      { timeoutMs: 10_000 },
    );
    const current = harness.current();
    if (!current) {
      throw new Error("current feedback flow missing");
    }
    expect((current.stateJson as { phase?: string }).phase).toBe("direction_approval");
  });

  it("fails closed on corrupt persisted state", async () => {
    const harness = createTaskFlowHarness();
    const { api } = createApi({ taskFlow: harness.taskFlow });
    const tools = createFeedbackTools(api, context());
    const created = await createRequest(tools);
    harness.corruptState({ schemaVersion: 1, kind: "feedback-loop" });
    await expect(
      tool(tools, "feedback-request").execute("call-get", {
        action: "get",
        requestId: created.requestId,
      }),
    ).rejects.toThrow("state is invalid");
  });

  it("fails closed on a malformed persisted approval id before gateway access", async () => {
    const harness = createTaskFlowHarness();
    const gatewayRequest = vi.fn();
    const { api } = createApi({ taskFlow: harness.taskFlow, gatewayRequest });
    const tools = createFeedbackTools(api, context());
    const created = await createRequest(tools);
    const proposed = snapshot(
      await tool(tools, "feedback-direction").execute("call-propose", {
        action: "propose",
        requestId: created.requestId,
        expectedRevision: created.revision,
        summary: "Persist only valid approval identifiers.",
      }),
    );
    harness.corruptWait({
      kind: "feedback-loop-approval",
      phase: "direction",
      targetVersion: proposed.directionVersion,
      toolCallId: "call-corrupt-wait",
      reservedAtMs: Date.now(),
      approvalId: `plugin:${"-".repeat(36)}`,
    });

    await expect(
      tool(tools, "feedback-request").execute("call-get", {
        action: "get",
        requestId: proposed.requestId,
      }),
    ).rejects.toThrow("wait state is invalid");
    expect(gatewayRequest).not.toHaveBeenCalled();
  });

  it("treats an impossible allow-always gateway response as denial", async () => {
    const harness = createTaskFlowHarness();
    const gatewayRequest = vi.fn(async (method: string) => {
      if (method === "plugin.approval.request") {
        return { status: "accepted", id: IMPOSSIBLE_APPROVAL_ID };
      }
      if (method === "plugin.approval.waitDecision") {
        return { decision: "allow-always" };
      }
      return { ok: true };
    });
    const { api } = createApi({ taskFlow: harness.taskFlow, gatewayRequest });
    const tools = createFeedbackTools(api, context());
    const created = await createRequest(tools);
    const proposed = snapshot(
      await tool(tools, "feedback-direction").execute("call-propose", {
        action: "propose",
        requestId: created.requestId,
        expectedRevision: created.revision,
        summary: "Do not persist approval.",
      }),
    );
    const denied = snapshot(
      await tool(tools, "feedback-direction").execute("call-impossible", {
        action: "request-approval",
        requestId: proposed.requestId,
        expectedRevision: proposed.revision,
      }),
    );
    expect(denied.phase).toBe("awaiting_direction");
  });
});
