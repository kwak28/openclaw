import path from "node:path";
import { Type } from "@sinclair/typebox";
import { normalizeOptionalString } from "openclaw/plugin-sdk/text-runtime";
import type { OpenClawPluginApi, OpenClawPluginToolContext } from "../api.js";
import { FeedbackLoopStore, type FeedbackLoopStoreApi } from "./store.js";
import { FeedbackLoopSqliteStore } from "./store.sqlite.js";
import {
  FEEDBACK_DIRECTION_DECISIONS,
  FEEDBACK_REQUEST_STATUSES,
  FEEDBACK_REVISION_CATEGORIES,
  FEEDBACK_RESULT_DECISIONS,
  FEEDBACK_REVIEW_VERDICTS,
  type FeedbackDirectionDecision,
  type FeedbackRequestSnapshot,
  type FeedbackRevisionCategory,
  type FeedbackReviewVerdict,
  type FeedbackResultDecision,
} from "./types.js";

function enumSchema<T extends readonly string[]>(values: T, description: string) {
  return Type.Unsafe<T[number]>({
    type: "string",
    enum: [...values],
    description,
  });
}

export function requestIdSchema(
  description = "Optional request id. Defaults to the latest request in the current session.",
) {
  return Type.Optional(Type.String({ description }));
}

export const FeedbackRequestStatusSchema = enumSchema(
  FEEDBACK_REQUEST_STATUSES,
  "Current workflow status.",
);

export const FeedbackDirectionDecisionSchema = enumSchema(
  FEEDBACK_DIRECTION_DECISIONS,
  "Direction approval decision.",
);

export const FeedbackResultDecisionSchema = enumSchema(
  FEEDBACK_RESULT_DECISIONS,
  "Result approval decision.",
);

export const FeedbackRevisionCategorySchema = enumSchema(
  FEEDBACK_REVISION_CATEGORIES,
  "Revision category.",
);

export const FeedbackReviewVerdictSchema = enumSchema(
  FEEDBACK_REVIEW_VERDICTS,
  "Internal review verdict.",
);

export function readRequiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} required`);
  }
  return value.trim();
}

export function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function readOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new Error(`${field} must be a boolean`);
  }
  return value;
}

export function readOptionalInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${field} must be a finite number`);
  }
  const integer = Math.trunc(value);
  if (integer <= 0) {
    throw new Error(`${field} must be greater than 0`);
  }
  return integer;
}

export function readOptionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array of strings`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`${field} must be an array of non-empty strings`);
    }
    out.push(item.trim());
  }
  return out;
}

export function readOptionalRevisionCategories(
  value: unknown,
  field: string,
): FeedbackRevisionCategory[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array of revision category strings`);
  }
  const out: FeedbackRevisionCategory[] = [];
  const seen = new Set<FeedbackRevisionCategory>();
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(`${field} must be an array of revision category strings`);
    }
    const trimmed = item.trim();
    if (!(FEEDBACK_REVISION_CATEGORIES as readonly string[]).includes(trimmed)) {
      throw new Error(`${field} must contain only: ${FEEDBACK_REVISION_CATEGORIES.join(", ")}`);
    }
    const category = trimmed as FeedbackRevisionCategory;
    if (!seen.has(category)) {
      seen.add(category);
      out.push(category);
    }
  }
  return out;
}

export function readOptionalDirectionDecision(
  value: unknown,
): FeedbackDirectionDecision | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error("decision must be a string");
  }
  if (!(FEEDBACK_DIRECTION_DECISIONS as readonly string[]).includes(value)) {
    throw new Error(`decision must be one of: ${FEEDBACK_DIRECTION_DECISIONS.join(", ")}`);
  }
  return value as FeedbackDirectionDecision;
}

export function readOptionalResultDecision(value: unknown): FeedbackResultDecision | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error("decision must be a string");
  }
  if (!(FEEDBACK_RESULT_DECISIONS as readonly string[]).includes(value)) {
    throw new Error(`decision must be one of: ${FEEDBACK_RESULT_DECISIONS.join(", ")}`);
  }
  return value as FeedbackResultDecision;
}

export function readOptionalReviewVerdict(value: unknown): FeedbackReviewVerdict | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error("reviewVerdict must be a string");
  }
  if (!(FEEDBACK_REVIEW_VERDICTS as readonly string[]).includes(value)) {
    throw new Error(`reviewVerdict must be one of: ${FEEDBACK_REVIEW_VERDICTS.join(", ")}`);
  }
  return value as FeedbackReviewVerdict;
}

export function buildToolResult(message: string, snapshot: FeedbackRequestSnapshot) {
  return {
    content: [
      {
        type: "text" as const,
        text: `${message}\n\n${JSON.stringify(summarizeSnapshot(snapshot), null, 2)}`,
      },
    ],
    details: {
      request: snapshot.request,
      directions: snapshot.directions,
      directionDecisions: snapshot.directionDecisions,
      revisions: snapshot.revisions,
      results: snapshot.results,
      resultDecisions: snapshot.resultDecisions,
      approvals: snapshot.approvals,
    },
  };
}

export function summarizeSnapshot(snapshot: FeedbackRequestSnapshot) {
  const currentDirection =
    snapshot.directions.find(
      (direction) => direction.version === snapshot.request.currentDirectionVersion,
    ) ?? null;
  const currentResult =
    snapshot.results.find((result) => result.version === snapshot.request.currentResultVersion) ??
    null;
  const latestDirectionApproval =
    snapshot.approvals.findLast((approval) => approval.phase === "direction") ?? null;
  const latestResultApproval =
    snapshot.approvals.findLast((approval) => approval.phase === "result") ?? null;
  return {
    requestId: snapshot.request.id,
    sessionKey: snapshot.request.sessionKey,
    agentId: snapshot.request.agentId,
    status: snapshot.request.status,
    title: snapshot.request.title ?? null,
    originalQuestion: snapshot.request.originalQuestion,
    currentDirectionVersion: snapshot.request.currentDirectionVersion,
    currentResultVersion: snapshot.request.currentResultVersion,
    directionCount: snapshot.directions.length,
    resultCount: snapshot.results.length,
    revisionCount: snapshot.revisions.length,
    currentDirection,
    currentResult,
    latestDirectionDecision: snapshot.directionDecisions.at(-1) ?? null,
    latestResultDecision: snapshot.resultDecisions.at(-1) ?? null,
    latestDirectionApproval,
    latestResultApproval,
    pendingApprovalCount: snapshot.approvals.filter((approval) => approval.status === "pending")
      .length,
    closedAt: snapshot.request.closedAt ?? null,
  };
}

function resolveStorageBackend(
  pluginConfig: Record<string, unknown> | undefined,
): "file" | "sqlite" {
  const raw = normalizeOptionalString(
    typeof pluginConfig?.storageBackend === "string" ? pluginConfig.storageBackend : undefined,
  );
  if (raw === "sqlite") {
    return "sqlite";
  }
  return "file";
}

export function resolveFeedbackLoopStore(api: OpenClawPluginApi): FeedbackLoopStoreApi {
  const configuredStorageDir = normalizeOptionalString(
    typeof api.pluginConfig?.storageDir === "string" ? api.pluginConfig.storageDir : undefined,
  );
  const rootDir =
    configuredStorageDir ??
    path.join(api.runtime.state.resolveStateDir(), "plugins", "feedback-loop");
  const storageBackend = resolveStorageBackend(api.pluginConfig);
  if (storageBackend === "sqlite") {
    const sqlitePath =
      normalizeOptionalString(
        typeof api.pluginConfig?.sqlitePath === "string" ? api.pluginConfig.sqlitePath : undefined,
      ) ?? path.join(rootDir, "feedback-loop.sqlite");
    return new FeedbackLoopSqliteStore(rootDir, { sqlitePath });
  }
  return new FeedbackLoopStore(rootDir);
}

export async function resolveSnapshotOrThrow(params: {
  store: FeedbackLoopStoreApi;
  context?: OpenClawPluginToolContext;
  requestId?: string;
  includeClosed?: boolean;
}): Promise<FeedbackRequestSnapshot> {
  return await params.store.resolveRequest({
    requestId: params.requestId,
    sessionKey: params.context?.sessionKey,
    includeClosed: params.includeClosed,
  });
}
