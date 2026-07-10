import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  FeedbackApprovalGatewayDecision,
  FeedbackApprovalPhase,
  FeedbackDirectionDecision,
  FeedbackRevisionCategory,
  FeedbackRequestSnapshot,
  FeedbackRequestStatus,
  FeedbackReviewVerdict,
  FeedbackResultDecision,
} from "./types.js";
import { isFeedbackRevisionCategory } from "./types.js";

type SessionIndex = Record<string, string[]>;
const requestMutexTails = new Map<string, Promise<void>>();
const sessionIndexMutexTails = new Map<string, Promise<void>>();

async function withKeyedMutex<T>(
  tails: Map<string, Promise<void>>,
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(async () => await gate);
  tails.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (tails.get(key) === tail) {
      tails.delete(key);
    }
  }
}

function resolveCanonicalMutexScope(rootDir: string): string {
  const suffix: string[] = [];
  let existing = path.resolve(rootDir);
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) {
      return path.resolve(rootDir);
    }
    suffix.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(realpathSync(existing), ...suffix);
}

function nowIso(): string {
  return new Date().toISOString();
}

function uniqueStrings(values: string[] | undefined): string[] {
  if (!Array.isArray(values)) {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeRevisionCategories(values: unknown): FeedbackRevisionCategory[] {
  if (!Array.isArray(values)) {
    return [];
  }
  const out: FeedbackRevisionCategory[] = [];
  const seen = new Set<FeedbackRevisionCategory>();
  for (const value of values) {
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (!trimmed || !isFeedbackRevisionCategory(trimmed)) {
      continue;
    }
    if (seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

async function readJsonFileOrDefault<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (error) {
    const code = typeof error === "object" && error ? (error as NodeJS.ErrnoException).code : null;
    if (code === "ENOENT") {
      return fallback;
    }
    throw error;
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  await fs.writeFile(tempPath, payload, "utf8");
  await fs.rename(tempPath, filePath);
}

function assertStatus(
  status: FeedbackRequestStatus,
  allowed: FeedbackRequestStatus[],
  action: string,
): void {
  if (!allowed.includes(status)) {
    throw new Error(`${action} not allowed while request status is ${status}`);
  }
}

function assertJsonSerializable(value: unknown, field: string): void {
  try {
    JSON.stringify(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    throw new Error(`${field} must be JSON-serializable (${message})`, { cause: error });
  }
}

export interface FeedbackLoopStoreApi {
  readonly rootDir: string;
  createRequest(params: {
    agentId: string;
    sessionKey: string;
    userId?: string;
    question: string;
    title?: string;
  }): Promise<FeedbackRequestSnapshot>;
  getRequest(requestId: string): Promise<FeedbackRequestSnapshot>;
  listSessionRequests(sessionKey: string): Promise<FeedbackRequestSnapshot[]>;
  getLatestRequestForSession(params: {
    sessionKey: string;
    includeClosed?: boolean;
  }): Promise<FeedbackRequestSnapshot | null>;
  resolveRequest(params: {
    requestId?: string;
    sessionKey?: string;
    includeClosed?: boolean;
  }): Promise<FeedbackRequestSnapshot>;
  proposeDirection(params: {
    requestId: string;
    summary: string;
    outline?: string[];
    assumptions?: string[];
    openQuestions?: string[];
  }): Promise<FeedbackRequestSnapshot>;
  decideDirection(params: {
    requestId: string;
    decision: FeedbackDirectionDecision;
    reason?: string;
    decidedBy?: string;
  }): Promise<FeedbackRequestSnapshot>;
  startReview(params: { requestId: string }): Promise<FeedbackRequestSnapshot>;
  publishResult(params: {
    requestId: string;
    renderedText: string;
    content?: unknown;
    reviewSummary?: string;
    reviewVerdict?: FeedbackReviewVerdict;
    issues?: string[];
  }): Promise<FeedbackRequestSnapshot>;
  decideResult(params: {
    requestId: string;
    decision: FeedbackResultDecision;
    reason?: string;
    revisionScope?: string;
    revisionCategories?: FeedbackRevisionCategory[];
    decidedBy?: string;
  }): Promise<FeedbackRequestSnapshot>;
  applyRevision(params: {
    requestId: string;
    summary?: string;
    reason?: string;
    scope?: string;
    categories?: FeedbackRevisionCategory[];
    sourceResultVersion?: number;
  }): Promise<FeedbackRequestSnapshot>;
  recordApprovalRequest(params: {
    requestId: string;
    phase: FeedbackApprovalPhase;
    approvalId: string;
    title: string;
    description: string;
    toolName?: string;
    toolCallId?: string;
  }): Promise<FeedbackRequestSnapshot>;
  replaceApprovalRequestId(params: {
    requestId: string;
    currentApprovalId: string;
    nextApprovalId: string;
  }): Promise<FeedbackRequestSnapshot>;
  resolveApproval(params: {
    requestId: string;
    approvalId: string;
    status: "approved" | "denied" | "timed_out" | "unavailable" | "cancelled";
    gatewayDecision?: FeedbackApprovalGatewayDecision;
  }): Promise<FeedbackRequestSnapshot>;
  close?(): void;
}

export class FeedbackLoopStore implements FeedbackLoopStoreApi {
  readonly rootDir: string;
  private readonly requestsDir: string;
  private readonly sessionIndexPath: string;
  private readonly mutexScope: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.requestsDir = path.join(rootDir, "requests");
    this.sessionIndexPath = path.join(rootDir, "session-index.json");
    this.mutexScope = resolveCanonicalMutexScope(rootDir);
  }

  private requestPath(requestId: string): string {
    return path.join(this.requestsDir, `${requestId}.json`);
  }

  private async readSessionIndex(): Promise<SessionIndex> {
    return await readJsonFileOrDefault<SessionIndex>(this.sessionIndexPath, {});
  }

  private async writeSessionIndex(index: SessionIndex): Promise<void> {
    await writeJsonAtomic(this.sessionIndexPath, index);
  }

  private async withRequestMutex<T>(requestId: string, operation: () => Promise<T>): Promise<T> {
    return await withKeyedMutex(requestMutexTails, `${this.mutexScope}\0${requestId}`, operation);
  }

  private async withSessionIndexMutex<T>(operation: () => Promise<T>): Promise<T> {
    return await withKeyedMutex(sessionIndexMutexTails, this.mutexScope, operation);
  }

  private async loadRequest(requestId: string): Promise<FeedbackRequestSnapshot> {
    const snapshot = await readJsonFileOrDefault<FeedbackRequestSnapshot | null>(
      this.requestPath(requestId),
      null,
    );
    if (!snapshot) {
      throw new Error(`feedback request not found: ${requestId}`);
    }
    return {
      ...snapshot,
      directions: Array.isArray(snapshot.directions)
        ? snapshot.directions.map((direction) => ({
            ...direction,
            outline: uniqueStrings((direction as { outline?: string[] }).outline),
            assumptions: uniqueStrings(direction.assumptions),
            openQuestions: uniqueStrings(direction.openQuestions),
          }))
        : [],
      revisions: Array.isArray(snapshot.revisions)
        ? snapshot.revisions.map((revision) => ({
            ...revision,
            ...(typeof revision.scope === "string" && revision.scope.trim()
              ? { scope: revision.scope.trim() }
              : {}),
            categories: normalizeRevisionCategories(
              (revision as { categories?: FeedbackRevisionCategory[] }).categories,
            ),
          }))
        : [],
      resultDecisions: Array.isArray(snapshot.resultDecisions)
        ? snapshot.resultDecisions.map((decision) => ({
            ...decision,
            revisionCategories: normalizeRevisionCategories(
              (decision as { revisionCategories?: FeedbackRevisionCategory[] }).revisionCategories,
            ),
          }))
        : [],
      approvals: Array.isArray(snapshot.approvals) ? snapshot.approvals : [],
    };
  }

  private async saveRequest(snapshot: FeedbackRequestSnapshot): Promise<void> {
    await writeJsonAtomic(this.requestPath(snapshot.request.id), snapshot);
  }

  private async mutateRequest(
    requestId: string,
    mutation: (snapshot: FeedbackRequestSnapshot) => void | Promise<void>,
  ): Promise<FeedbackRequestSnapshot> {
    return await this.withRequestMutex(requestId, async () => {
      const snapshot = await this.loadRequest(requestId);
      await mutation(snapshot);
      await this.saveRequest(snapshot);
      return snapshot;
    });
  }

  private async appendRequestToSession(sessionKey: string, requestId: string): Promise<void> {
    await this.withSessionIndexMutex(async () => {
      const index = await this.readSessionIndex();
      const current = Array.isArray(index[sessionKey]) ? index[sessionKey] : [];
      if (!current.includes(requestId)) {
        current.push(requestId);
      }
      index[sessionKey] = current;
      await this.writeSessionIndex(index);
    });
  }

  async createRequest(params: {
    agentId: string;
    sessionKey: string;
    userId?: string;
    question: string;
    title?: string;
  }): Promise<FeedbackRequestSnapshot> {
    const createdAt = nowIso();
    const requestId = `feedback_${randomUUID()}`;
    const snapshot: FeedbackRequestSnapshot = {
      request: {
        id: requestId,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        ...(params.userId ? { userId: params.userId } : {}),
        ...(params.title ? { title: params.title } : {}),
        originalQuestion: params.question,
        status: "QUESTION_RECEIVED",
        currentDirectionVersion: 0,
        currentResultVersion: 0,
        createdAt,
        updatedAt: createdAt,
      },
      directions: [],
      directionDecisions: [],
      revisions: [],
      results: [],
      resultDecisions: [],
      approvals: [],
    };
    await this.withRequestMutex(requestId, async () => await this.saveRequest(snapshot));
    await this.appendRequestToSession(params.sessionKey, requestId);
    return snapshot;
  }

  async getRequest(requestId: string): Promise<FeedbackRequestSnapshot> {
    return await this.loadRequest(requestId);
  }

  async listSessionRequests(sessionKey: string): Promise<FeedbackRequestSnapshot[]> {
    const index = await this.readSessionIndex();
    const requestIds = Array.isArray(index[sessionKey]) ? index[sessionKey] : [];
    const snapshots = await Promise.all(
      requestIds.map(async (requestId) => {
        try {
          return await this.loadRequest(requestId);
        } catch {
          return null;
        }
      }),
    );
    return snapshots.filter((snapshot): snapshot is FeedbackRequestSnapshot => snapshot !== null);
  }

  async getLatestRequestForSession(params: {
    sessionKey: string;
    includeClosed?: boolean;
  }): Promise<FeedbackRequestSnapshot | null> {
    const index = await this.readSessionIndex();
    const requestIds = Array.isArray(index[params.sessionKey]) ? index[params.sessionKey] : [];
    for (let index = requestIds.length - 1; index >= 0; index -= 1) {
      const requestId = requestIds[index];
      if (!requestId) {
        continue;
      }
      const snapshot = await this.loadRequest(requestId);
      if (
        params.includeClosed === true ||
        (snapshot.request.status !== "DONE" && snapshot.request.status !== "CANCELLED")
      ) {
        return snapshot;
      }
    }
    return null;
  }

  async resolveRequest(params: {
    requestId?: string;
    sessionKey?: string;
    includeClosed?: boolean;
  }): Promise<FeedbackRequestSnapshot> {
    if (params.requestId) {
      return await this.loadRequest(params.requestId);
    }
    const sessionKey = params.sessionKey?.trim();
    if (!sessionKey) {
      throw new Error("requestId or sessionKey required");
    }
    const latest = await this.getLatestRequestForSession({
      sessionKey,
      includeClosed: params.includeClosed,
    });
    if (!latest) {
      throw new Error(`no feedback request found for session: ${sessionKey}`);
    }
    return latest;
  }

  async proposeDirection(params: {
    requestId: string;
    summary: string;
    outline?: string[];
    assumptions?: string[];
    openQuestions?: string[];
  }): Promise<FeedbackRequestSnapshot> {
    return await this.mutateRequest(params.requestId, (snapshot) => {
      assertStatus(
        snapshot.request.status,
        ["QUESTION_RECEIVED", "WAITING_DIRECTION_APPROVAL", "REVISION_REQUESTED"],
        "feedback.direction.propose",
      );
      const version = snapshot.request.currentDirectionVersion + 1;
      snapshot.directions.push({
        version,
        summary: params.summary,
        outline: uniqueStrings(params.outline),
        assumptions: uniqueStrings(params.assumptions),
        openQuestions: uniqueStrings(params.openQuestions),
        createdAt: nowIso(),
      });
      snapshot.request.currentDirectionVersion = version;
      snapshot.request.status = "WAITING_DIRECTION_APPROVAL";
      snapshot.request.updatedAt = nowIso();
      delete snapshot.request.closedAt;
    });
  }

  async decideDirection(params: {
    requestId: string;
    decision: FeedbackDirectionDecision;
    reason?: string;
    decidedBy?: string;
  }): Promise<FeedbackRequestSnapshot> {
    return await this.mutateRequest(params.requestId, (snapshot) => {
      assertStatus(
        snapshot.request.status,
        ["WAITING_DIRECTION_APPROVAL"],
        "feedback.direction.decide",
      );
      const version = snapshot.request.currentDirectionVersion;
      if (version <= 0) {
        throw new Error("no direction proposal exists for this request");
      }
      snapshot.directionDecisions.push({
        directionVersion: version,
        decision: params.decision,
        ...(params.reason ? { reason: params.reason } : {}),
        ...(params.decidedBy ? { decidedBy: params.decidedBy } : {}),
        createdAt: nowIso(),
      });
      snapshot.request.status = params.decision === "approve" ? "EXECUTING" : "QUESTION_RECEIVED";
      snapshot.request.updatedAt = nowIso();
      delete snapshot.request.closedAt;
    });
  }

  async startReview(params: { requestId: string }): Promise<FeedbackRequestSnapshot> {
    return await this.mutateRequest(params.requestId, (snapshot) => {
      assertStatus(snapshot.request.status, ["EXECUTING"], "feedback.result.startReview");
      snapshot.request.status = "INTERNAL_REVIEW";
      snapshot.request.updatedAt = nowIso();
    });
  }

  async publishResult(params: {
    requestId: string;
    renderedText: string;
    content?: unknown;
    reviewSummary?: string;
    reviewVerdict?: FeedbackReviewVerdict;
    issues?: string[];
  }): Promise<FeedbackRequestSnapshot> {
    return await this.mutateRequest(params.requestId, (snapshot) => {
      assertStatus(
        snapshot.request.status,
        ["EXECUTING", "INTERNAL_REVIEW"],
        "feedback.result.publish",
      );
      if (params.content !== undefined) {
        assertJsonSerializable(params.content, "content");
      }
      const version = snapshot.request.currentResultVersion + 1;
      snapshot.results.push({
        version,
        renderedText: params.renderedText,
        ...(params.content !== undefined ? { content: params.content } : {}),
        ...(params.reviewSummary ? { reviewSummary: params.reviewSummary } : {}),
        ...(params.reviewVerdict ? { reviewVerdict: params.reviewVerdict } : {}),
        issues: uniqueStrings(params.issues),
        createdAt: nowIso(),
      });
      snapshot.request.currentResultVersion = version;
      snapshot.request.status = "WAITING_RESULT_APPROVAL";
      snapshot.request.updatedAt = nowIso();
      delete snapshot.request.closedAt;
    });
  }

  async decideResult(params: {
    requestId: string;
    decision: FeedbackResultDecision;
    reason?: string;
    revisionScope?: string;
    revisionCategories?: FeedbackRevisionCategory[];
    decidedBy?: string;
  }): Promise<FeedbackRequestSnapshot> {
    return await this.mutateRequest(params.requestId, (snapshot) => {
      assertStatus(snapshot.request.status, ["WAITING_RESULT_APPROVAL"], "feedback.result.decide");
      const version = snapshot.request.currentResultVersion;
      if (version <= 0) {
        throw new Error("no result has been published for this request");
      }
      snapshot.resultDecisions.push({
        resultVersion: version,
        decision: params.decision,
        ...(params.reason ? { reason: params.reason } : {}),
        ...(params.revisionScope ? { revisionScope: params.revisionScope } : {}),
        revisionCategories: normalizeRevisionCategories(params.revisionCategories),
        ...(params.decidedBy ? { decidedBy: params.decidedBy } : {}),
        createdAt: nowIso(),
      });
      if (params.decision === "approve") {
        const closedAt = nowIso();
        snapshot.request.status = "DONE";
        snapshot.request.updatedAt = closedAt;
        snapshot.request.closedAt = closedAt;
      } else {
        snapshot.request.status = "REVISION_REQUESTED";
        snapshot.request.updatedAt = nowIso();
        delete snapshot.request.closedAt;
      }
    });
  }

  async applyRevision(params: {
    requestId: string;
    summary?: string;
    reason?: string;
    scope?: string;
    categories?: FeedbackRevisionCategory[];
    sourceResultVersion?: number;
  }): Promise<FeedbackRequestSnapshot> {
    return await this.mutateRequest(params.requestId, (snapshot) => {
      assertStatus(snapshot.request.status, ["REVISION_REQUESTED"], "feedback.revision.apply");
      snapshot.revisions.push({
        index: snapshot.revisions.length + 1,
        ...(params.summary ? { summary: params.summary } : {}),
        ...(params.reason ? { reason: params.reason } : {}),
        ...(params.scope ? { scope: params.scope } : {}),
        categories: normalizeRevisionCategories(params.categories),
        ...(typeof params.sourceResultVersion === "number" && params.sourceResultVersion > 0
          ? { sourceResultVersion: Math.trunc(params.sourceResultVersion) }
          : {}),
        createdAt: nowIso(),
      });
      snapshot.request.status = "EXECUTING";
      snapshot.request.updatedAt = nowIso();
      delete snapshot.request.closedAt;
    });
  }

  async recordApprovalRequest(params: {
    requestId: string;
    phase: FeedbackApprovalPhase;
    approvalId: string;
    title: string;
    description: string;
    toolName?: string;
    toolCallId?: string;
  }): Promise<FeedbackRequestSnapshot> {
    return await this.mutateRequest(params.requestId, (snapshot) => {
      const allowedStatuses: FeedbackRequestStatus[] =
        params.phase === "direction" ? ["WAITING_DIRECTION_APPROVAL"] : ["WAITING_RESULT_APPROVAL"];
      assertStatus(snapshot.request.status, allowedStatuses, "feedback.approval.request");
      const targetVersion =
        params.phase === "direction"
          ? snapshot.request.currentDirectionVersion
          : snapshot.request.currentResultVersion;
      if (targetVersion <= 0) {
        throw new Error(`no ${params.phase} version exists for this request`);
      }
      const existingPending = snapshot.approvals.find(
        (approval) =>
          approval.phase === params.phase &&
          approval.targetVersion === targetVersion &&
          approval.status === "pending",
      );
      if (existingPending) {
        throw new Error(
          `pending ${params.phase} approval already exists for version ${targetVersion}: ${existingPending.id}`,
        );
      }
      snapshot.approvals.push({
        id: params.approvalId,
        phase: params.phase,
        targetVersion,
        title: params.title,
        description: params.description,
        status: "pending",
        ...(params.toolName ? { toolName: params.toolName } : {}),
        ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
        createdAt: nowIso(),
      });
      snapshot.request.updatedAt = nowIso();
    });
  }

  async replaceApprovalRequestId(params: {
    requestId: string;
    currentApprovalId: string;
    nextApprovalId: string;
  }): Promise<FeedbackRequestSnapshot> {
    return await this.mutateRequest(params.requestId, (snapshot) => {
      if (params.currentApprovalId === params.nextApprovalId) {
        return;
      }
      const approval = snapshot.approvals.find((entry) => entry.id === params.currentApprovalId);
      if (!approval) {
        throw new Error(`approval not found: ${params.currentApprovalId}`);
      }
      if (approval.status !== "pending") {
        throw new Error(
          `approval ${params.currentApprovalId} cannot be replaced because it is ${approval.status}`,
        );
      }
      if (snapshot.approvals.some((entry) => entry.id === params.nextApprovalId)) {
        throw new Error(`approval already exists: ${params.nextApprovalId}`);
      }
      approval.id = params.nextApprovalId;
      snapshot.request.updatedAt = nowIso();
    });
  }

  async resolveApproval(params: {
    requestId: string;
    approvalId: string;
    status: "approved" | "denied" | "timed_out" | "unavailable" | "cancelled";
    gatewayDecision?: FeedbackApprovalGatewayDecision;
  }): Promise<FeedbackRequestSnapshot> {
    return await this.mutateRequest(params.requestId, (snapshot) => {
      const approval = snapshot.approvals.find((entry) => entry.id === params.approvalId);
      if (!approval) {
        throw new Error(`approval not found: ${params.approvalId}`);
      }
      approval.status = params.status;
      approval.resolvedAt = nowIso();
      if (params.gatewayDecision) {
        approval.gatewayDecision = params.gatewayDecision;
      }
      snapshot.request.updatedAt = nowIso();
    });
  }

  close(): void {
    // no-op for the file-backed store
  }
}
