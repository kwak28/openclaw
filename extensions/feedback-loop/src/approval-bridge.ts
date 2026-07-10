import { randomUUID } from "node:crypto";
import { callGatewayTool } from "openclaw/plugin-sdk/agent-harness";
import type { OpenClawPluginToolContext } from "../api.js";
import type { FeedbackLoopStoreApi } from "./store.js";
import type {
  FeedbackApprovalGatewayDecision,
  FeedbackApprovalPhase,
  FeedbackApprovalStatus,
  FeedbackRequestSnapshot,
} from "./types.js";

const FEEDBACK_LOOP_PLUGIN_ID = "feedback-loop";
const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
const APPROVAL_REQUEST_TIMEOUT_SLACK_MS = 10_000;
const MAX_APPROVAL_TITLE_LENGTH = 80;
const MAX_APPROVAL_DESCRIPTION_LENGTH = 256;
const APPROVAL_RESERVATION_ID_PREFIX = "feedback-reservation";

type PluginApprovalRequestResult = {
  id?: string;
  status?: string;
  decision?: FeedbackApprovalGatewayDecision | null;
};

type PluginApprovalWaitResult = {
  id?: string;
  decision?: FeedbackApprovalGatewayDecision | null;
};

export type FeedbackApprovalOutcome = {
  snapshot: FeedbackRequestSnapshot;
  approvalId?: string;
  outcome: FeedbackApprovalStatus;
  gatewayDecision?: FeedbackApprovalGatewayDecision;
};

function trimToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function truncateForApproval(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function mapGatewayDecisionToStatus(
  decision: FeedbackApprovalGatewayDecision | null | undefined,
): Exclude<FeedbackApprovalStatus, "pending"> {
  if (decision === "allow-once" || decision === "allow-always") {
    return "approved";
  }
  if (decision === "deny") {
    return "denied";
  }
  return "timed_out";
}

function resolveToolChannelContext(context: OpenClawPluginToolContext | undefined) {
  return {
    channel:
      trimToUndefined(context?.messageChannel) ??
      trimToUndefined(context?.deliveryContext?.channel),
    to: trimToUndefined(context?.deliveryContext?.to),
    accountId:
      trimToUndefined(context?.agentAccountId) ??
      trimToUndefined(context?.deliveryContext?.accountId),
    threadId: context?.deliveryContext?.threadId,
  };
}

function buildApprovalReservationId(): string {
  return `${APPROVAL_RESERVATION_ID_PREFIX}:${randomUUID()}`;
}

async function resolveApprovalBestEffort(params: {
  store: FeedbackLoopStoreApi;
  requestId: string;
  approvalId: string;
  status: Exclude<FeedbackApprovalStatus, "pending">;
  gatewayDecision?: FeedbackApprovalGatewayDecision;
}): Promise<FeedbackRequestSnapshot> {
  try {
    return await params.store.resolveApproval({
      requestId: params.requestId,
      approvalId: params.approvalId,
      status: params.status,
      ...(params.gatewayDecision ? { gatewayDecision: params.gatewayDecision } : {}),
    });
  } catch {
    return await params.store.getRequest(params.requestId);
  }
}

async function denyGatewayApprovalBestEffort(approvalId: string): Promise<void> {
  try {
    await callGatewayTool(
      "plugin.approval.resolve",
      { timeoutMs: APPROVAL_REQUEST_TIMEOUT_SLACK_MS },
      { id: approvalId, decision: "deny" },
    );
  } catch {
    // best-effort cleanup only
  }
}

async function waitForPluginApprovalDecision(params: {
  approvalId: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<FeedbackApprovalGatewayDecision | null | undefined> {
  const waitPromise: Promise<PluginApprovalWaitResult | undefined> = callGatewayTool(
    "plugin.approval.waitDecision",
    { timeoutMs: params.timeoutMs + APPROVAL_REQUEST_TIMEOUT_SLACK_MS },
    { id: params.approvalId },
  );

  if (!params.signal) {
    return (await waitPromise)?.decision;
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    if (params.signal!.aborted) {
      reject(params.signal!.reason);
      return;
    }
    onAbort = () => reject(params.signal!.reason);
    params.signal!.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return (await Promise.race([waitPromise, abortPromise]))?.decision;
  } finally {
    if (onAbort) {
      params.signal?.removeEventListener("abort", onAbort);
    }
  }
}

function defaultApprovalTitle(params: {
  phase: FeedbackApprovalPhase;
  snapshot: FeedbackRequestSnapshot;
}): string {
  const base =
    params.phase === "direction" ? "Direction approval required" : "Result approval required";
  const title = params.snapshot.request.title ? `${base}: ${params.snapshot.request.title}` : base;
  return truncateForApproval(title, MAX_APPROVAL_TITLE_LENGTH);
}

function defaultApprovalDescription(params: {
  phase: FeedbackApprovalPhase;
  snapshot: FeedbackRequestSnapshot;
}): string {
  if (params.phase === "direction") {
    const currentDirection =
      params.snapshot.directions.find(
        (direction) => direction.version === params.snapshot.request.currentDirectionVersion,
      ) ?? params.snapshot.directions.at(-1);
    const description = currentDirection
      ? `Question: ${params.snapshot.request.originalQuestion}\nDirection: ${currentDirection.summary}`
      : `Question: ${params.snapshot.request.originalQuestion}`;
    return truncateForApproval(description, MAX_APPROVAL_DESCRIPTION_LENGTH);
  }

  const currentResult =
    params.snapshot.results.find(
      (result) => result.version === params.snapshot.request.currentResultVersion,
    ) ?? params.snapshot.results.at(-1);
  const description = currentResult
    ? `Question: ${params.snapshot.request.originalQuestion}\nResult: ${currentResult.renderedText}`
    : `Question: ${params.snapshot.request.originalQuestion}`;
  return truncateForApproval(description, MAX_APPROVAL_DESCRIPTION_LENGTH);
}

export async function performFeedbackApproval(params: {
  store: FeedbackLoopStoreApi;
  snapshot: FeedbackRequestSnapshot;
  phase: FeedbackApprovalPhase;
  context?: OpenClawPluginToolContext;
  toolName: string;
  toolCallId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  waitForDecision?: boolean;
  title?: string;
  description?: string;
}): Promise<FeedbackApprovalOutcome> {
  const timeoutMs =
    typeof params.timeoutMs === "number" &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs > 0
      ? Math.trunc(params.timeoutMs)
      : DEFAULT_APPROVAL_TIMEOUT_MS;
  const waitForDecision = params.waitForDecision !== false;
  const route = resolveToolChannelContext(params.context);
  const title = truncateForApproval(
    trimToUndefined(params.title) ?? defaultApprovalTitle(params),
    MAX_APPROVAL_TITLE_LENGTH,
  );
  const description = truncateForApproval(
    trimToUndefined(params.description) ?? defaultApprovalDescription(params),
    MAX_APPROVAL_DESCRIPTION_LENGTH,
  );
  const reservedApprovalId = buildApprovalReservationId();

  let snapshot = await params.store.recordApprovalRequest({
    requestId: params.snapshot.request.id,
    phase: params.phase,
    approvalId: reservedApprovalId,
    title,
    description,
    toolName: params.toolName,
    toolCallId: trimToUndefined(params.toolCallId),
  });

  let requestResult: PluginApprovalRequestResult | undefined;
  try {
    requestResult = await callGatewayTool(
      "plugin.approval.request",
      { timeoutMs: timeoutMs + APPROVAL_REQUEST_TIMEOUT_SLACK_MS },
      {
        pluginId: FEEDBACK_LOOP_PLUGIN_ID,
        title,
        description,
        severity: params.phase === "direction" ? "info" : "warning",
        toolName: params.toolName,
        toolCallId: params.toolCallId,
        agentId: params.context?.agentId,
        sessionKey: params.context?.sessionKey,
        turnSourceChannel: route.channel,
        turnSourceTo: route.to,
        turnSourceAccountId: route.accountId,
        turnSourceThreadId: route.threadId,
        timeoutMs,
        twoPhase: true,
      },
      { expectFinal: false },
    );
  } catch {
    snapshot = await resolveApprovalBestEffort({
      store: params.store,
      requestId: snapshot.request.id,
      approvalId: reservedApprovalId,
      status: "unavailable",
    });
    return {
      snapshot,
      outcome: "unavailable",
    };
  }

  const approvalId = trimToUndefined(requestResult?.id);
  if (!approvalId) {
    snapshot = await resolveApprovalBestEffort({
      store: params.store,
      requestId: snapshot.request.id,
      approvalId: reservedApprovalId,
      status: "unavailable",
    });
    return {
      snapshot,
      outcome: "unavailable",
    };
  }

  try {
    snapshot = await params.store.replaceApprovalRequestId({
      requestId: snapshot.request.id,
      currentApprovalId: reservedApprovalId,
      nextApprovalId: approvalId,
    });
  } catch (error) {
    await denyGatewayApprovalBestEffort(approvalId);
    await resolveApprovalBestEffort({
      store: params.store,
      requestId: snapshot.request.id,
      approvalId: reservedApprovalId,
      status: "cancelled",
    });
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`failed to persist approval request ${approvalId}: ${message}`, {
      cause: error,
    });
  }

  const hasImmediateDecision = Object.prototype.hasOwnProperty.call(
    requestResult ?? {},
    "decision",
  );
  const immediateDecision = hasImmediateDecision ? requestResult?.decision : undefined;
  if (immediateDecision === null) {
    snapshot = await resolveApprovalBestEffort({
      store: params.store,
      requestId: snapshot.request.id,
      approvalId,
      status: "unavailable",
    });
    return {
      snapshot,
      approvalId,
      outcome: "unavailable",
    };
  }

  if (
    immediateDecision === "allow-once" ||
    immediateDecision === "allow-always" ||
    immediateDecision === "deny"
  ) {
    const outcome = mapGatewayDecisionToStatus(immediateDecision);
    snapshot = await resolveApprovalBestEffort({
      store: params.store,
      requestId: snapshot.request.id,
      approvalId,
      status: outcome,
      gatewayDecision: immediateDecision,
    });
    return {
      snapshot,
      approvalId,
      outcome,
      gatewayDecision: immediateDecision,
    };
  }

  if (!waitForDecision) {
    return {
      snapshot,
      approvalId,
      outcome: "pending",
    };
  }

  try {
    const waitedDecision = await waitForPluginApprovalDecision({
      approvalId,
      timeoutMs,
      signal: params.signal,
    });
    const outcome = mapGatewayDecisionToStatus(waitedDecision);
    snapshot = await resolveApprovalBestEffort({
      store: params.store,
      requestId: snapshot.request.id,
      approvalId,
      status: outcome,
      ...(waitedDecision ? { gatewayDecision: waitedDecision } : {}),
    });
    return {
      snapshot,
      approvalId,
      outcome,
      ...(waitedDecision ? { gatewayDecision: waitedDecision } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const outcome: FeedbackApprovalStatus =
      params.signal?.aborted === true
        ? "cancelled"
        : message.includes("expired or not found") || message.includes("unknown or expired")
          ? "timed_out"
          : "unavailable";
    snapshot = await resolveApprovalBestEffort({
      store: params.store,
      requestId: snapshot.request.id,
      approvalId,
      status: outcome,
    });
    return {
      snapshot,
      approvalId,
      outcome,
    };
  }
}
