import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { FeedbackLoopStoreApi } from "./store.js";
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

const require = createRequire(import.meta.url);

type FeedbackRequestRow = {
  request_id: string;
  session_key: string;
  agent_id: string;
  user_id: string | null;
  title: string | null;
  original_question: string;
  status: FeedbackRequestStatus;
  current_direction_version: number | bigint;
  current_result_version: number | bigint;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  snapshot_json: string;
};

type FeedbackStoreStatements = {
  selectRequest: StatementSync;
  selectSessionRequests: StatementSync;
  selectLatestRequest: StatementSync;
  selectLatestActiveRequest: StatementSync;
  upsertRequest: StatementSync;
};

const FEEDBACK_STORE_DIR_MODE = 0o700;
const FEEDBACK_STORE_FILE_MODE = 0o600;
const FEEDBACK_STORE_SIDECAR_SUFFIXES = ["", "-shm", "-wal"] as const;

function requireNodeSqlite(): typeof import("node:sqlite") {
  try {
    return require("node:sqlite") as typeof import("node:sqlite");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `SQLite support is unavailable in this Node runtime (missing node:sqlite). ${message}`,
      { cause: error },
    );
  }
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

function normalizeNumber(value: number | bigint): number {
  return typeof value === "bigint" ? Number(value) : value;
}

function normalizeSnapshot(snapshot: FeedbackRequestSnapshot): FeedbackRequestSnapshot {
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

function ensureStorePermissions(sqlitePath: string): void {
  const dir = path.dirname(sqlitePath);
  mkdirSync(dir, { recursive: true, mode: FEEDBACK_STORE_DIR_MODE });
  chmodSync(dir, FEEDBACK_STORE_DIR_MODE);
  for (const suffix of FEEDBACK_STORE_SIDECAR_SUFFIXES) {
    const candidate = `${sqlitePath}${suffix}`;
    if (!existsSync(candidate)) {
      continue;
    }
    chmodSync(candidate, FEEDBACK_STORE_FILE_MODE);
  }
}

function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS feedback_requests (
      request_id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      user_id TEXT,
      title TEXT,
      original_question TEXT NOT NULL,
      status TEXT NOT NULL,
      current_direction_version INTEGER NOT NULL,
      current_result_version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      snapshot_json TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_feedback_requests_session_updated
    ON feedback_requests(session_key, updated_at DESC, request_id DESC);
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_feedback_requests_status
    ON feedback_requests(status);
  `);
}

function createStatements(db: DatabaseSync): FeedbackStoreStatements {
  return {
    selectRequest: db.prepare(`
      SELECT
        request_id,
        session_key,
        agent_id,
        user_id,
        title,
        original_question,
        status,
        current_direction_version,
        current_result_version,
        created_at,
        updated_at,
        closed_at,
        snapshot_json
      FROM feedback_requests
      WHERE request_id = ?
      LIMIT 1
    `),
    selectSessionRequests: db.prepare(`
      SELECT
        request_id,
        session_key,
        agent_id,
        user_id,
        title,
        original_question,
        status,
        current_direction_version,
        current_result_version,
        created_at,
        updated_at,
        closed_at,
        snapshot_json
      FROM feedback_requests
      WHERE session_key = ?
      ORDER BY created_at ASC, rowid ASC
    `),
    selectLatestRequest: db.prepare(`
      SELECT
        request_id,
        session_key,
        agent_id,
        user_id,
        title,
        original_question,
        status,
        current_direction_version,
        current_result_version,
        created_at,
        updated_at,
        closed_at,
        snapshot_json
      FROM feedback_requests
      WHERE session_key = ?
      ORDER BY updated_at DESC, rowid DESC
      LIMIT 1
    `),
    selectLatestActiveRequest: db.prepare(`
      SELECT
        request_id,
        session_key,
        agent_id,
        user_id,
        title,
        original_question,
        status,
        current_direction_version,
        current_result_version,
        created_at,
        updated_at,
        closed_at,
        snapshot_json
      FROM feedback_requests
      WHERE session_key = ?
        AND status NOT IN ('DONE', 'CANCELLED')
      ORDER BY updated_at DESC, rowid DESC
      LIMIT 1
    `),
    upsertRequest: db.prepare(`
      INSERT INTO feedback_requests (
        request_id,
        session_key,
        agent_id,
        user_id,
        title,
        original_question,
        status,
        current_direction_version,
        current_result_version,
        created_at,
        updated_at,
        closed_at,
        snapshot_json
      ) VALUES (
        @request_id,
        @session_key,
        @agent_id,
        @user_id,
        @title,
        @original_question,
        @status,
        @current_direction_version,
        @current_result_version,
        @created_at,
        @updated_at,
        @closed_at,
        @snapshot_json
      )
      ON CONFLICT(request_id) DO UPDATE SET
        session_key = excluded.session_key,
        agent_id = excluded.agent_id,
        user_id = excluded.user_id,
        title = excluded.title,
        original_question = excluded.original_question,
        status = excluded.status,
        current_direction_version = excluded.current_direction_version,
        current_result_version = excluded.current_result_version,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        closed_at = excluded.closed_at,
        snapshot_json = excluded.snapshot_json
    `),
  };
}

function parseSnapshotRow(row: FeedbackRequestRow | undefined): FeedbackRequestSnapshot | null {
  if (!row) {
    return null;
  }
  let snapshot: FeedbackRequestSnapshot;
  try {
    snapshot = JSON.parse(row.snapshot_json) as FeedbackRequestSnapshot;
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown parse error";
    throw new Error(`failed to parse feedback request snapshot ${row.request_id}: ${message}`, {
      cause: error,
    });
  }
  return normalizeSnapshot({
    ...snapshot,
    request: {
      ...snapshot.request,
      id: row.request_id,
      sessionKey: row.session_key,
      agentId: row.agent_id,
      ...(row.user_id ? { userId: row.user_id } : {}),
      ...(row.title ? { title: row.title } : {}),
      originalQuestion: row.original_question,
      status: row.status,
      currentDirectionVersion: normalizeNumber(row.current_direction_version),
      currentResultVersion: normalizeNumber(row.current_result_version),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.closed_at ? { closedAt: row.closed_at } : {}),
    },
  });
}

function bindSnapshot(snapshot: FeedbackRequestSnapshot) {
  return {
    request_id: snapshot.request.id,
    session_key: snapshot.request.sessionKey,
    agent_id: snapshot.request.agentId,
    user_id: snapshot.request.userId ?? null,
    title: snapshot.request.title ?? null,
    original_question: snapshot.request.originalQuestion,
    status: snapshot.request.status,
    current_direction_version: snapshot.request.currentDirectionVersion,
    current_result_version: snapshot.request.currentResultVersion,
    created_at: snapshot.request.createdAt,
    updated_at: snapshot.request.updatedAt,
    closed_at: snapshot.request.closedAt ?? null,
    snapshot_json: JSON.stringify(snapshot),
  };
}

export class FeedbackLoopSqliteStore implements FeedbackLoopStoreApi {
  readonly rootDir: string;
  readonly sqlitePath: string;
  private readonly db: DatabaseSync;
  private readonly statements: FeedbackStoreStatements;

  constructor(rootDir: string, options?: { sqlitePath?: string }) {
    this.rootDir = rootDir;
    this.sqlitePath = options?.sqlitePath ?? path.join(rootDir, "feedback-loop.sqlite");
    ensureStorePermissions(this.sqlitePath);
    const { DatabaseSync } = requireNodeSqlite();
    this.db = new DatabaseSync(this.sqlitePath);
    this.db.exec(`PRAGMA journal_mode = WAL;`);
    this.db.exec(`PRAGMA synchronous = NORMAL;`);
    this.db.exec(`PRAGMA busy_timeout = 5000;`);
    ensureSchema(this.db);
    ensureStorePermissions(this.sqlitePath);
    this.statements = createStatements(this.db);
  }

  private loadRequest(requestId: string): FeedbackRequestSnapshot {
    const row = this.statements.selectRequest.get(requestId) as FeedbackRequestRow | undefined;
    const snapshot = parseSnapshotRow(row);
    if (!snapshot) {
      throw new Error(`feedback request not found: ${requestId}`);
    }
    return snapshot;
  }

  private saveRequest(snapshot: FeedbackRequestSnapshot): void {
    const normalized = normalizeSnapshot(snapshot);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.statements.upsertRequest.run(bindSnapshot(normalized));
      this.db.exec("COMMIT");
      ensureStorePermissions(this.sqlitePath);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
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
    this.saveRequest(snapshot);
    return snapshot;
  }

  async getRequest(requestId: string): Promise<FeedbackRequestSnapshot> {
    return this.loadRequest(requestId);
  }

  async listSessionRequests(sessionKey: string): Promise<FeedbackRequestSnapshot[]> {
    const rows = this.statements.selectSessionRequests.all(sessionKey) as FeedbackRequestRow[];
    return rows
      .map((row) => parseSnapshotRow(row))
      .filter((snapshot): snapshot is FeedbackRequestSnapshot => snapshot !== null);
  }

  async getLatestRequestForSession(params: {
    sessionKey: string;
    includeClosed?: boolean;
  }): Promise<FeedbackRequestSnapshot | null> {
    const row = (
      params.includeClosed === true
        ? this.statements.selectLatestRequest.get(params.sessionKey)
        : this.statements.selectLatestActiveRequest.get(params.sessionKey)
    ) as FeedbackRequestRow | undefined;
    return parseSnapshotRow(row);
  }

  async resolveRequest(params: {
    requestId?: string;
    sessionKey?: string;
    includeClosed?: boolean;
  }): Promise<FeedbackRequestSnapshot> {
    if (params.requestId) {
      return this.loadRequest(params.requestId);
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
    const snapshot = this.loadRequest(params.requestId);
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
    this.saveRequest(snapshot);
    return snapshot;
  }

  async decideDirection(params: {
    requestId: string;
    decision: FeedbackDirectionDecision;
    reason?: string;
    decidedBy?: string;
  }): Promise<FeedbackRequestSnapshot> {
    const snapshot = this.loadRequest(params.requestId);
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
    this.saveRequest(snapshot);
    return snapshot;
  }

  async startReview(params: { requestId: string }): Promise<FeedbackRequestSnapshot> {
    const snapshot = this.loadRequest(params.requestId);
    assertStatus(snapshot.request.status, ["EXECUTING"], "feedback.result.startReview");
    snapshot.request.status = "INTERNAL_REVIEW";
    snapshot.request.updatedAt = nowIso();
    this.saveRequest(snapshot);
    return snapshot;
  }

  async publishResult(params: {
    requestId: string;
    renderedText: string;
    content?: unknown;
    reviewSummary?: string;
    reviewVerdict?: FeedbackReviewVerdict;
    issues?: string[];
  }): Promise<FeedbackRequestSnapshot> {
    const snapshot = this.loadRequest(params.requestId);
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
    this.saveRequest(snapshot);
    return snapshot;
  }

  async decideResult(params: {
    requestId: string;
    decision: FeedbackResultDecision;
    reason?: string;
    revisionScope?: string;
    revisionCategories?: FeedbackRevisionCategory[];
    decidedBy?: string;
  }): Promise<FeedbackRequestSnapshot> {
    const snapshot = this.loadRequest(params.requestId);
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
    this.saveRequest(snapshot);
    return snapshot;
  }

  async applyRevision(params: {
    requestId: string;
    summary?: string;
    reason?: string;
    scope?: string;
    categories?: FeedbackRevisionCategory[];
    sourceResultVersion?: number;
  }): Promise<FeedbackRequestSnapshot> {
    const snapshot = this.loadRequest(params.requestId);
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
    this.saveRequest(snapshot);
    return snapshot;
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
    const snapshot = this.loadRequest(params.requestId);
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
    this.saveRequest(snapshot);
    return snapshot;
  }

  async replaceApprovalRequestId(params: {
    requestId: string;
    currentApprovalId: string;
    nextApprovalId: string;
  }): Promise<FeedbackRequestSnapshot> {
    const snapshot = this.loadRequest(params.requestId);
    if (params.currentApprovalId === params.nextApprovalId) {
      return snapshot;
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
    this.saveRequest(snapshot);
    return snapshot;
  }

  async resolveApproval(params: {
    requestId: string;
    approvalId: string;
    status: "approved" | "denied" | "timed_out" | "unavailable" | "cancelled";
    gatewayDecision?: FeedbackApprovalGatewayDecision;
  }): Promise<FeedbackRequestSnapshot> {
    const snapshot = this.loadRequest(params.requestId);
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
    this.saveRequest(snapshot);
    return snapshot;
  }

  close(): void {
    this.db.close();
  }
}
