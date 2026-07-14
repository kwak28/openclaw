import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  type BoundTaskFlow,
  type FeedbackApprovalWait,
  type FeedbackFlow,
  FEEDBACK_PLUGIN_APPROVAL_ID_RE,
  type FeedbackState,
  boundedText,
  parseFeedbackWait,
  requireApplied,
  singleLinePreview,
} from "./state.js";

const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
const MAX_APPROVAL_TIMEOUT_MS = 120_000;
const APPROVAL_GATEWAY_GRACE_MS = 5_000;

type ApprovalRequestResult = {
  status?: string;
  id?: string;
  decision?: "allow-once" | "allow-always" | "deny" | null;
  expiresAtMs?: number;
};

type ApprovalWaitResult = {
  id?: string;
  decision?: "allow-once" | "allow-always" | "deny" | null;
};

export type FeedbackApprovalOutcome = "allow" | "deny" | "retry";

function resolveTimeoutMs(value: unknown): number {
  if (value === undefined || value === null) {
    return DEFAULT_APPROVAL_TIMEOUT_MS;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("timeoutMs must be a positive integer");
  }
  return Math.min(value, MAX_APPROVAL_TIMEOUT_MS);
}

function toError(value: unknown): Error {
  if (value instanceof Error) {
    return value;
  }
  return new Error(typeof value === "string" ? value : "approval was interrupted");
}

async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return await promise;
  }
  if (signal.aborted) {
    throw toError(signal.reason);
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(toError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function proposalWait(phase: "direction" | "result", targetVersion: number) {
  return {
    kind: "feedback-loop-proposal" as const,
    phase,
    targetVersion,
  };
}

function currentStepForPhase(phase: "direction" | "result"): string {
  return phase === "direction" ? "waiting for direction approval" : "waiting for result approval";
}

async function compensateWithDeny(api: OpenClawPluginApi, approvalId: string): Promise<boolean> {
  try {
    const result = await api.runtime.gateway.request<{ ok?: boolean }>(
      "plugin.approval.resolve",
      { id: approvalId, decision: "deny" },
      { timeoutMs: 10_000 },
    );
    return result?.ok !== false;
  } catch {
    return false;
  }
}

function approvalRequestPayload(params: {
  context: OpenClawPluginToolContext;
  phase: "direction" | "result";
  title: string;
  description: string;
  toolCallId: string;
  timeoutMs: number;
}) {
  const title = singleLinePreview(params.title, 80) || "Approve feedback workflow step";
  const description =
    singleLinePreview(params.description, 512) || "Approve the exact feedback workflow version.";
  const turnSourceChannel =
    params.context.messageChannel ?? params.context.deliveryContext?.channel;
  const turnSourceTo = params.context.deliveryContext?.to;
  const turnSourceAccountId =
    params.context.agentAccountId ?? params.context.deliveryContext?.accountId;
  const turnSourceThreadId = params.context.deliveryContext?.threadId;
  const sessionKey = boundedText(params.context.sessionKey, "sessionKey", 1_024);
  return {
    pluginId: "feedback-loop",
    title,
    description,
    severity: "warning",
    toolName: params.phase === "direction" ? "feedback-direction" : "feedback-result",
    toolCallId: params.toolCallId,
    sessionKey,
    ...(params.context.agentId ? { agentId: params.context.agentId } : {}),
    ...(turnSourceChannel ? { turnSourceChannel } : {}),
    ...(turnSourceTo ? { turnSourceTo } : {}),
    ...(turnSourceAccountId ? { turnSourceAccountId } : {}),
    ...(turnSourceThreadId !== undefined ? { turnSourceThreadId } : {}),
    timeoutMs: params.timeoutMs,
    twoPhase: true,
    allowedDecisions: ["allow-once", "deny"],
  };
}

function isSameApprovalWait(
  wait: FeedbackApprovalWait,
  params: { phase: "direction" | "result"; targetVersion: number; approvalId?: string },
): boolean {
  return (
    wait.phase === params.phase &&
    wait.targetVersion === params.targetVersion &&
    (params.approvalId === undefined || wait.approvalId === params.approvalId)
  );
}

function resetReservation(params: {
  taskFlow: BoundTaskFlow;
  flow: FeedbackFlow;
  state: FeedbackState;
  phase: "direction" | "result";
  targetVersion: number;
}): FeedbackFlow {
  const current = params.taskFlow.get(params.flow.flowId);
  const wait = current ? parseFeedbackWait(current.waitJson) : undefined;
  if (
    !current ||
    current.controllerId !== "feedback-loop" ||
    current.revision !== params.flow.revision ||
    wait?.kind !== "feedback-loop-approval" ||
    !isSameApprovalWait(wait, params)
  ) {
    throw new Error("approval admission changed before cleanup");
  }
  return requireApplied(
    params.taskFlow.setWaiting({
      flowId: current.flowId,
      expectedRevision: current.revision,
      currentStep: currentStepForPhase(params.phase),
      stateJson: params.state,
      waitJson: proposalWait(params.phase, params.targetVersion),
    }),
    "approval cleanup",
  );
}

export async function performFeedbackApproval(params: {
  api: OpenClawPluginApi;
  taskFlow: BoundTaskFlow;
  context: OpenClawPluginToolContext;
  flow: FeedbackFlow;
  state: FeedbackState;
  phase: "direction" | "result";
  targetVersion: number;
  toolCallId: string;
  title: string;
  description: string;
  timeoutMs?: unknown;
  signal?: AbortSignal;
}): Promise<{ flow: FeedbackFlow; outcome: FeedbackApprovalOutcome }> {
  const timeoutMs = resolveTimeoutMs(params.timeoutMs);
  if (!(await params.api.runtime.gateway.isAvailable())) {
    throw new Error("approval gateway is unavailable");
  }
  if (params.signal?.aborted) {
    throw toError(params.signal.reason);
  }

  let flow = params.flow;
  let wait = parseFeedbackWait(flow.waitJson);
  if (!wait || wait.phase !== params.phase || wait.targetVersion !== params.targetVersion) {
    throw new Error("feedback approval target is stale");
  }

  if (wait.kind === "feedback-loop-approval" && !wait.approvalId) {
    const expiresAtMs = wait.reservedAtMs + timeoutMs + APPROVAL_GATEWAY_GRACE_MS;
    if (Date.now() < expiresAtMs) {
      throw new Error("feedback approval admission is already in progress");
    }
    flow = resetReservation({
      taskFlow: params.taskFlow,
      flow,
      state: params.state,
      phase: params.phase,
      targetVersion: params.targetVersion,
    });
    wait = parseFeedbackWait(flow.waitJson)!;
  }

  if (wait.kind === "feedback-loop-proposal") {
    const reservation: FeedbackApprovalWait = {
      kind: "feedback-loop-approval",
      phase: params.phase,
      targetVersion: params.targetVersion,
      toolCallId: params.toolCallId,
      reservedAtMs: Date.now(),
    };
    flow = requireApplied(
      params.taskFlow.setWaiting({
        flowId: flow.flowId,
        expectedRevision: flow.revision,
        currentStep: currentStepForPhase(params.phase),
        stateJson: params.state,
        waitJson: reservation,
      }),
      "approval admission",
    );

    let requested: ApprovalRequestResult;
    try {
      requested = await params.api.runtime.gateway.request<ApprovalRequestResult>(
        "plugin.approval.request",
        approvalRequestPayload({
          context: params.context,
          phase: params.phase,
          title: params.title,
          description: params.description,
          toolCallId: params.toolCallId,
          timeoutMs,
        }),
        { timeoutMs: timeoutMs + APPROVAL_GATEWAY_GRACE_MS },
      );
    } catch (error) {
      resetReservation({
        taskFlow: params.taskFlow,
        flow,
        state: params.state,
        phase: params.phase,
        targetVersion: params.targetVersion,
      });
      throw error;
    }

    if (requested.status !== "accepted" || !requested.id) {
      flow = resetReservation({
        taskFlow: params.taskFlow,
        flow,
        state: params.state,
        phase: params.phase,
        targetVersion: params.targetVersion,
      });
      return { flow, outcome: "retry" };
    }
    const approvalId = boundedText(requested.id, "approvalId", 160);
    if (!FEEDBACK_PLUGIN_APPROVAL_ID_RE.test(approvalId)) {
      if (!(await compensateWithDeny(params.api, approvalId))) {
        throw new Error("invalid approval id could not be safely cancelled");
      }
      resetReservation({
        taskFlow: params.taskFlow,
        flow,
        state: params.state,
        phase: params.phase,
        targetVersion: params.targetVersion,
      });
      throw new Error("approval gateway returned an invalid id");
    }
    const persistedWait: FeedbackApprovalWait = {
      ...reservation,
      approvalId,
      ...(typeof requested.expiresAtMs === "number" &&
      Number.isSafeInteger(requested.expiresAtMs) &&
      requested.expiresAtMs >= 0
        ? { expiresAtMs: requested.expiresAtMs }
        : {}),
    };
    const persisted = params.taskFlow.setWaiting({
      flowId: flow.flowId,
      expectedRevision: flow.revision,
      currentStep: currentStepForPhase(params.phase),
      stateJson: params.state,
      waitJson: persistedWait,
    });
    if (!persisted.applied) {
      await compensateWithDeny(params.api, approvalId);
      throw new Error(
        persisted.code === "revision_conflict"
          ? "feedback request revision conflict"
          : "approval id could not be persisted",
      );
    }
    flow = persisted.flow;
    wait = persistedWait;
  }

  if (wait.kind !== "feedback-loop-approval" || !wait.approvalId) {
    throw new Error("feedback approval state is invalid");
  }
  const approvalId = wait.approvalId;
  let decision: ApprovalWaitResult["decision"];
  try {
    const result = await raceAbort(
      params.api.runtime.gateway.request<ApprovalWaitResult>(
        "plugin.approval.waitDecision",
        { id: approvalId },
        { timeoutMs: timeoutMs + APPROVAL_GATEWAY_GRACE_MS },
      ),
      params.signal,
    );
    decision = result?.decision;
  } catch (error) {
    if (await compensateWithDeny(params.api, approvalId)) {
      decision = "deny";
    } else {
      throw new Error("approval could not be safely cancelled", { cause: error });
    }
  }

  const current = params.taskFlow.get(flow.flowId);
  const currentWait = current ? parseFeedbackWait(current.waitJson) : undefined;
  if (
    !current ||
    current.controllerId !== "feedback-loop" ||
    currentWait?.kind !== "feedback-loop-approval" ||
    !isSameApprovalWait(currentWait, {
      phase: params.phase,
      targetVersion: params.targetVersion,
      approvalId,
    })
  ) {
    throw new Error("feedback approval state changed before decision application");
  }
  flow = current;

  if (decision === "allow-once") {
    return { flow, outcome: "allow" };
  }
  if (decision === "deny" || decision === "allow-always") {
    return { flow, outcome: "deny" };
  }
  return { flow, outcome: "retry" };
}
