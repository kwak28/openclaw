import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";

export const FEEDBACK_CONTROLLER_ID = "feedback-loop";
export const FEEDBACK_STATE_MAX_BYTES = 60 * 1024;
export const FEEDBACK_HISTORY_LIMIT = 40;
export const FEEDBACK_PLUGIN_APPROVAL_ID_RE =
  /^plugin:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export const FEEDBACK_PHASES = [
  "awaiting_direction",
  "direction_approval",
  "executing",
  "document_running",
  "reviewing",
  "result_approval",
  "revision_required",
  "done",
] as const;

export const FEEDBACK_REVIEW_VERDICTS = ["pass", "fail", "needs_revision"] as const;
export const FEEDBACK_REVISION_CATEGORIES = [
  "scope",
  "tone",
  "structure",
  "missing_content",
  "factual_issue",
] as const;

export type FeedbackPhase = (typeof FEEDBACK_PHASES)[number];
export type FeedbackReviewVerdict = (typeof FEEDBACK_REVIEW_VERDICTS)[number];
export type FeedbackRevisionCategory = (typeof FEEDBACK_REVISION_CATEGORIES)[number];

export type FeedbackDirection = {
  version: number;
  summary: string;
  outline: string[];
  assumptions: string[];
  openQuestions: string[];
  createdAtMs: number;
};

export type FeedbackResult = {
  version: number;
  renderedText: string;
  reviewVerdict: FeedbackReviewVerdict;
  reviewSummary?: string;
  issues: string[];
  createdAtMs: number;
};

export type FeedbackRevision = {
  index: number;
  summary?: string;
  reason?: string;
  scope?: string;
  categories: FeedbackRevisionCategory[];
  sourceResultVersion?: number;
  createdAtMs: number;
};

export type FeedbackHistoryEvent = {
  atMs: number;
  type: string;
  summary: string;
  version?: number;
};

export type FeedbackState = {
  schemaVersion: 1;
  kind: "feedback-loop";
  requesterSenderId?: string;
  title?: string;
  question: string;
  phase: FeedbackPhase;
  directionVersion: number;
  direction?: FeedbackDirection;
  resultVersion: number;
  result?: FeedbackResult;
  revisionCount: number;
  revision?: FeedbackRevision;
  documentRunId?: string;
  history: FeedbackHistoryEvent[];
};

export type FeedbackProposalWait = {
  kind: "feedback-loop-proposal";
  phase: "direction" | "result";
  targetVersion: number;
};

export type FeedbackApprovalWait = {
  kind: "feedback-loop-approval";
  phase: "direction" | "result";
  targetVersion: number;
  toolCallId: string;
  reservedAtMs: number;
  approvalId?: string;
  expiresAtMs?: number;
};

export type FeedbackWait = FeedbackProposalWait | FeedbackApprovalWait;

export type BoundTaskFlow = ReturnType<
  OpenClawPluginApi["runtime"]["tasks"]["managedFlows"]["fromToolContext"]
>;
export type FeedbackFlow = NonNullable<ReturnType<BoundTaskFlow["get"]>>;

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled", "lost"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const CONTROL_CHARACTER_RE = new RegExp(String.raw`[\u0000-\u001f\u007f-\u009f]+`, "gu");

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isSafeInteger(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function isBoundedString(value: unknown, maxLength: number, allowEmpty = false): value is string {
  return (
    typeof value === "string" &&
    (allowEmpty || value.length > 0) &&
    value.length <= maxLength &&
    !value.includes("\u0000")
  );
}

function isOptionalBoundedString(value: unknown, maxLength: number): value is string | undefined {
  return value === undefined || isBoundedString(value, maxLength);
}

function isStringArray(
  value: unknown,
  options: { maxItems: number; maxLength: number },
): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= options.maxItems &&
    value.every((entry) => isBoundedString(entry, options.maxLength))
  );
}

function isDirection(value: unknown): value is FeedbackDirection {
  if (!isObject(value)) {
    return false;
  }
  return (
    hasOnlyKeys(value, [
      "version",
      "summary",
      "outline",
      "assumptions",
      "openQuestions",
      "createdAtMs",
    ]) &&
    isSafeInteger(value.version, 1) &&
    isBoundedString(value.summary, 8_000) &&
    isStringArray(value.outline, { maxItems: 40, maxLength: 500 }) &&
    isStringArray(value.assumptions, { maxItems: 40, maxLength: 500 }) &&
    isStringArray(value.openQuestions, { maxItems: 40, maxLength: 500 }) &&
    isSafeInteger(value.createdAtMs)
  );
}

function isResult(value: unknown): value is FeedbackResult {
  if (!isObject(value)) {
    return false;
  }
  return (
    hasOnlyKeys(value, [
      "version",
      "renderedText",
      "reviewVerdict",
      "reviewSummary",
      "issues",
      "createdAtMs",
    ]) &&
    isSafeInteger(value.version, 1) &&
    isBoundedString(value.renderedText, 32_000) &&
    (FEEDBACK_REVIEW_VERDICTS as readonly unknown[]).includes(value.reviewVerdict) &&
    isOptionalBoundedString(value.reviewSummary, 4_000) &&
    isStringArray(value.issues, { maxItems: 40, maxLength: 500 }) &&
    isSafeInteger(value.createdAtMs)
  );
}

function isRevision(value: unknown): value is FeedbackRevision {
  if (!isObject(value)) {
    return false;
  }
  return (
    hasOnlyKeys(value, [
      "index",
      "summary",
      "reason",
      "scope",
      "categories",
      "sourceResultVersion",
      "createdAtMs",
    ]) &&
    isSafeInteger(value.index, 1) &&
    isOptionalBoundedString(value.summary, 4_000) &&
    isOptionalBoundedString(value.reason, 4_000) &&
    isOptionalBoundedString(value.scope, 4_000) &&
    Array.isArray(value.categories) &&
    value.categories.length <= 10 &&
    value.categories.every((entry) =>
      (FEEDBACK_REVISION_CATEGORIES as readonly unknown[]).includes(entry),
    ) &&
    (value.sourceResultVersion === undefined || isSafeInteger(value.sourceResultVersion, 1)) &&
    isSafeInteger(value.createdAtMs)
  );
}

function isHistoryEvent(value: unknown): value is FeedbackHistoryEvent {
  if (!isObject(value)) {
    return false;
  }
  return (
    hasOnlyKeys(value, ["atMs", "type", "summary", "version"]) &&
    isSafeInteger(value.atMs) &&
    isBoundedString(value.type, 64) &&
    isBoundedString(value.summary, 400) &&
    (value.version === undefined || isSafeInteger(value.version, 1))
  );
}

export function assertFeedbackStateSize(state: FeedbackState): FeedbackState {
  let encoded: string;
  try {
    encoded = JSON.stringify(state);
  } catch {
    throw new Error("feedback-loop state is not serializable");
  }
  if (Buffer.byteLength(encoded, "utf8") > FEEDBACK_STATE_MAX_BYTES) {
    throw new Error("feedback-loop state exceeds its persistence limit");
  }
  return state;
}

export function parseFeedbackState(value: unknown): FeedbackState {
  if (!isObject(value)) {
    throw new Error("feedback-loop state is invalid");
  }
  const valid =
    hasOnlyKeys(value, [
      "schemaVersion",
      "kind",
      "requesterSenderId",
      "title",
      "question",
      "phase",
      "directionVersion",
      "direction",
      "resultVersion",
      "result",
      "revisionCount",
      "revision",
      "documentRunId",
      "history",
    ]) &&
    value.schemaVersion === 1 &&
    value.kind === "feedback-loop" &&
    isOptionalBoundedString(value.requesterSenderId, 256) &&
    isOptionalBoundedString(value.title, 160) &&
    isBoundedString(value.question, 8_000) &&
    (FEEDBACK_PHASES as readonly unknown[]).includes(value.phase) &&
    isSafeInteger(value.directionVersion) &&
    (value.direction === undefined || isDirection(value.direction)) &&
    isSafeInteger(value.resultVersion) &&
    (value.result === undefined || isResult(value.result)) &&
    isSafeInteger(value.revisionCount) &&
    (value.revision === undefined || isRevision(value.revision)) &&
    isOptionalBoundedString(value.documentRunId, 128) &&
    Array.isArray(value.history) &&
    value.history.length <= FEEDBACK_HISTORY_LIMIT &&
    value.history.every(isHistoryEvent);
  if (!valid) {
    throw new Error("feedback-loop state is invalid");
  }
  const state = value as FeedbackState;
  if (state.direction && state.direction.version !== state.directionVersion) {
    throw new Error("feedback-loop state is invalid");
  }
  if (state.result && state.result.version !== state.resultVersion) {
    throw new Error("feedback-loop state is invalid");
  }
  if (state.phase === "document_running" && !state.documentRunId) {
    throw new Error("feedback-loop state is invalid");
  }
  if (state.phase !== "document_running" && state.documentRunId) {
    throw new Error("feedback-loop state is invalid");
  }
  return assertFeedbackStateSize(state);
}

export function parseFeedbackWait(value: unknown): FeedbackWait | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isObject(value)) {
    throw new Error("feedback-loop wait state is invalid");
  }
  if (value.kind === "feedback-loop-proposal") {
    if (
      hasOnlyKeys(value, ["kind", "phase", "targetVersion"]) &&
      (value.phase === "direction" || value.phase === "result") &&
      isSafeInteger(value.targetVersion, 1)
    ) {
      return value as FeedbackProposalWait;
    }
    throw new Error("feedback-loop wait state is invalid");
  }
  if (value.kind === "feedback-loop-approval") {
    if (
      hasOnlyKeys(value, [
        "kind",
        "phase",
        "targetVersion",
        "toolCallId",
        "reservedAtMs",
        "approvalId",
        "expiresAtMs",
      ]) &&
      (value.phase === "direction" || value.phase === "result") &&
      isSafeInteger(value.targetVersion, 1) &&
      isBoundedString(value.toolCallId, 128) &&
      isSafeInteger(value.reservedAtMs) &&
      (value.approvalId === undefined ||
        (isBoundedString(value.approvalId, 160) &&
          FEEDBACK_PLUGIN_APPROVAL_ID_RE.test(value.approvalId))) &&
      (value.expiresAtMs === undefined || isSafeInteger(value.expiresAtMs))
    ) {
      return value as FeedbackApprovalWait;
    }
  }
  throw new Error("feedback-loop wait state is invalid");
}

export function appendHistory(
  state: FeedbackState,
  event: Omit<FeedbackHistoryEvent, "atMs"> & { atMs?: number },
): FeedbackState {
  const next = structuredClone(state);
  next.history = [
    ...next.history,
    {
      atMs: event.atMs ?? Date.now(),
      type: boundedText(event.type, "event type", 64),
      summary: boundedText(event.summary, "event summary", 400),
      ...(event.version !== undefined ? { version: event.version } : {}),
    },
  ].slice(-FEEDBACK_HISTORY_LIMIT);
  return assertFeedbackStateSize(next);
}

export function boundedText(value: unknown, fieldName: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} is required`);
  }
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${fieldName} is required`);
  }
  if (normalized.length > maxLength || normalized.includes("\u0000")) {
    throw new Error(`${fieldName} is invalid or too long`);
  }
  return normalized;
}

export function optionalBoundedText(
  value: unknown,
  fieldName: string,
  maxLength: number,
): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  return boundedText(value, fieldName, maxLength);
}

export function boundedStringArray(
  value: unknown,
  fieldName: string,
  options: { maxItems?: number; maxLength?: number } = {},
): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array`);
  }
  const maxItems = options.maxItems ?? 40;
  const maxLength = options.maxLength ?? 500;
  if (value.length > maxItems) {
    throw new Error(`${fieldName} has too many entries`);
  }
  return value.map((entry) => boundedText(entry, `${fieldName} entry`, maxLength));
}

export function requiredRevision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("expectedRevision must be a non-negative integer");
  }
  return value;
}

export function requiredRequestId(value: unknown): string {
  const requestId = boundedText(value, "requestId", 64);
  if (!UUID_RE.test(requestId)) {
    throw new Error("requestId is invalid");
  }
  return requestId;
}

export function requireBoundTaskFlow(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext,
): BoundTaskFlow {
  if (!context.sessionKey?.trim()) {
    throw new Error("feedback-loop requires a session-bound tool context");
  }
  return api.runtime.tasks.managedFlows.fromToolContext(context);
}

function senderCanAccess(state: FeedbackState, context: OpenClawPluginToolContext): boolean {
  return (
    !state.requesterSenderId ||
    (typeof context.requesterSenderId === "string" &&
      context.requesterSenderId.trim() === state.requesterSenderId)
  );
}

function assertFlowConsistency(flow: FeedbackFlow, state: FeedbackState): void {
  if (TERMINAL_STATUSES.has(flow.status)) {
    if (flow.status === "succeeded" && state.phase !== "done") {
      throw new Error("feedback-loop state is inconsistent");
    }
    return;
  }
  const expectedStatus =
    state.phase === "direction_approval" || state.phase === "result_approval"
      ? "waiting"
      : state.phase === "done"
        ? "succeeded"
        : "running";
  if (flow.status !== expectedStatus) {
    throw new Error("feedback-loop state is inconsistent");
  }
  const wait = parseFeedbackWait(flow.waitJson);
  if (state.phase === "direction_approval") {
    if (wait?.phase !== "direction" || wait.targetVersion !== state.directionVersion) {
      throw new Error("feedback-loop wait state is inconsistent");
    }
  } else if (state.phase === "result_approval") {
    if (wait?.phase !== "result" || wait.targetVersion !== state.resultVersion) {
      throw new Error("feedback-loop wait state is inconsistent");
    }
  } else if (wait !== undefined) {
    throw new Error("feedback-loop wait state is inconsistent");
  }
}

export function resolveFeedbackFlow(params: {
  taskFlow: BoundTaskFlow;
  context: OpenClawPluginToolContext;
  requestId: string;
  includeTerminal?: boolean;
}): { flow: FeedbackFlow; state: FeedbackState } {
  const flow = params.taskFlow.get(params.requestId);
  if (!flow || flow.controllerId !== FEEDBACK_CONTROLLER_ID || flow.syncMode !== "managed") {
    throw new Error("feedback request was not found");
  }
  const state = parseFeedbackState(flow.stateJson);
  if (!senderCanAccess(state, params.context)) {
    throw new Error("feedback request was not found");
  }
  assertFlowConsistency(flow, state);
  if (!params.includeTerminal && TERMINAL_STATUSES.has(flow.status)) {
    throw new Error("feedback request is already terminal");
  }
  return { flow, state };
}

export function findLatestFeedbackFlow(params: {
  taskFlow: BoundTaskFlow;
  context: OpenClawPluginToolContext;
  includeTerminal?: boolean;
}): { flow: FeedbackFlow; state: FeedbackState } {
  const candidates = params.taskFlow
    .list()
    .filter((flow) => flow.controllerId === FEEDBACK_CONTROLLER_ID && flow.syncMode === "managed")
    .toSorted((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
  for (const flow of candidates) {
    const state = parseFeedbackState(flow.stateJson);
    if (!senderCanAccess(state, params.context)) {
      continue;
    }
    assertFlowConsistency(flow, state);
    if (!params.includeTerminal && TERMINAL_STATUSES.has(flow.status)) {
      continue;
    }
    return { flow, state };
  }
  throw new Error("feedback request was not found");
}

export function assertExpectedRevision(flow: FeedbackFlow, expectedRevision: number): void {
  if (flow.revision !== expectedRevision) {
    throw new Error("feedback request revision conflict");
  }
}

export function requireApplied(
  result: ReturnType<BoundTaskFlow["resume"]>,
  operation: string,
): FeedbackFlow {
  if (!result.applied) {
    throw new Error(
      result.code === "revision_conflict"
        ? "feedback request revision conflict"
        : `${operation} could not be persisted`,
    );
  }
  return result.flow;
}

export function publicFeedbackSnapshot(flow: FeedbackFlow, state: FeedbackState) {
  return {
    requestId: flow.flowId,
    revision: flow.revision,
    status: flow.status,
    phase: state.phase,
    title: state.title,
    question: state.question,
    directionVersion: state.directionVersion,
    direction: state.direction,
    resultVersion: state.resultVersion,
    result: state.result,
    revisionCount: state.revisionCount,
    revisionRequest: state.revision,
    history: state.history,
    createdAtMs: flow.createdAt,
    updatedAtMs: flow.updatedAt,
    endedAtMs: flow.endedAt,
  };
}

export function asParams(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("tool parameters must be an object");
  }
  return value as Record<string, unknown>;
}

export function requiredAction<T extends string>(value: unknown, allowed: readonly T[]): T {
  const action = boundedText(value, "action", 32);
  if (!(allowed as readonly string[]).includes(action)) {
    throw new Error(`action must be one of: ${allowed.join(", ")}`);
  }
  return action as T;
}

export function singleLinePreview(value: string, maxLength: number): string {
  const normalized = value.replace(CONTROL_CHARACTER_RE, " ").replace(/\s+/gu, " ").trim();
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 1)}…`;
}
