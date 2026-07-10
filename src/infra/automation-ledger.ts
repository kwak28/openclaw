import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ExecApprovalDecision } from "./exec-approvals.js";

type ApprovalRequestLike = {
  agentId?: string | null;
  pluginId?: string | null;
  command?: string | null;
  commandPreview?: string | null;
  cwd?: string | null;
  host?: string | null;
  turnSourceChannel?: string | null;
  turnSourceAccountId?: string | null;
  toolName?: string | null;
  title?: string | null;
  description?: string | null;
  severity?: string | null;
};

export type AppendAutomationApprovalDecisionParams = {
  kind: "exec" | "plugin";
  approvalId: string;
  decision: ExecApprovalDecision;
  resolvedBy: string | null;
  request: ApprovalRequestLike;
  createdAtMs?: number;
  expiresAtMs?: number;
  nowMs: number;
  ledgerRoot?: string;
};

const DEFAULT_APPROVER_BOT = "researchbot";
const ledgerRootQueues = new Map<string, Promise<void>>();

export async function appendAutomationApprovalDecision(
  params: AppendAutomationApprovalDecisionParams,
): Promise<void> {
  if (process.env.OPENCLAW_AUTOMATION_LEDGER_DISABLE === "1") {
    return;
  }
  const configuredRoot = params.ledgerRoot?.trim() || process.env.AUTOMATION_LEDGER_ROOT?.trim();
  if (!configuredRoot) {
    return;
  }

  const ledgerRoot = path.resolve(configuredRoot);
  return await enqueueLedgerWrite(ledgerRoot, async () => {
    const approvalsPath = path.join(ledgerRoot, "approvals.jsonl");
    const eventsPath = path.join(ledgerRoot, "events.jsonl");
    const nowIso = new Date(params.nowMs).toISOString();
    const card = buildApprovalCard(params, nowIso);
    const decision = params.decision === "deny" ? "denied" : "approved";

    await appendJsonl(approvalsPath, {
      record_type: "approval_decision",
      approval_id: params.approvalId,
      decision,
      approval_decision: params.decision,
      approved_by: process.env.AUTOMATION_LEDGER_APPROVER_BOT || DEFAULT_APPROVER_BOT,
      resolved_by_label: redactText(params.resolvedBy ?? ""),
      card,
      created_at: nowIso,
      secret_touched: false,
      secret_class: "redacted",
      source: "openclaw",
    });

    await appendJsonl(eventsPath, {
      event_id: `evt-openclaw-approval-${params.approvalId}-${params.nowMs}`,
      type: "approval_decision",
      system: "openclaw",
      subject: params.kind,
      claim: `OpenClaw ${params.kind} approval ${params.decision} was recorded in the local automation ledger.`,
      source_refs: [approvalsPath],
      confidence: "high",
      created_at: nowIso,
      secret_class: "redacted",
      approval_id: params.approvalId,
    });
  });
}

async function enqueueLedgerWrite(ledgerRoot: string, write: () => Promise<void>): Promise<void> {
  const previous = ledgerRootQueues.get(ledgerRoot) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(write);
  const tracked = current.finally(() => {
    if (ledgerRootQueues.get(ledgerRoot) === tracked) {
      ledgerRootQueues.delete(ledgerRoot);
    }
  });
  ledgerRootQueues.set(ledgerRoot, tracked);
  return await tracked;
}

function buildApprovalCard(
  params: AppendAutomationApprovalDecisionParams,
  nowIso: string,
): Record<string, unknown> {
  const request = params.request;
  const actorSubject =
    request.agentId || request.pluginId || request.toolName || request.host || "unknown";
  const command = resolveCommandText(params.kind, request);
  const createdAtMs = params.createdAtMs ?? params.nowMs;
  const expiresAtMs = params.expiresAtMs ?? params.nowMs + 15 * 60_000;
  return {
    approval_id: params.approvalId,
    actor: `openclaw.${params.kind}.${redactText(actorSubject)}`,
    origin: inferOrigin(request),
    risk_level: params.kind === "plugin" ? "A3" : "A4",
    action_type: inferActionType(command, params.kind),
    command: redactText(command),
    command_sha256: sha256(command),
    cwd: redactText(request.cwd ?? ""),
    files_to_change: [],
    network_access: inferNetworkAccess(command, params.kind),
    live_send: inferLiveSend(command, request),
    secret_touched: false,
    rollback_plan:
      "OpenClaw approval only authorizes the pending action; rollback depends on the concrete command/tool result and must be recorded separately.",
    approval_scope: params.decision === "allow-always" ? "always" : "once",
    created_at: new Date(createdAtMs).toISOString(),
    resolved_at: nowIso,
    expires_at: new Date(expiresAtMs).toISOString(),
  };
}

function resolveCommandText(kind: "exec" | "plugin", request: ApprovalRequestLike): string {
  if (kind === "exec") {
    return request.commandPreview || request.command || "";
  }
  return [request.title, request.toolName, request.description]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" | ");
}

function inferOrigin(
  request: ApprovalRequestLike,
): "user" | "cron" | "launchagent" | "codex_automation" | "hermes" | "ouroboros" {
  const source =
    `${request.turnSourceChannel ?? ""} ${request.turnSourceAccountId ?? ""} ${request.agentId ?? ""}`.toLowerCase();
  if (source.includes("cron")) {
    return "cron";
  }
  if (source.includes("hermes")) {
    return "hermes";
  }
  if (source.includes("ouroboros")) {
    return "ouroboros";
  }
  if (source.includes("codex")) {
    return "codex_automation";
  }
  return "user";
}

function inferActionType(command: string, kind: "exec" | "plugin"): string {
  const lower = command.toLowerCase();
  if (kind === "plugin") {
    return "external_api_mutation";
  }
  if (/\b(?:launchctl|systemctl|service)\b/u.test(lower)) {
    return "service_change";
  }
  if (/\bgit\s+(?:merge|push|commit|reset|checkout|switch|rebase)\b/u.test(lower)) {
    return "git_mutation";
  }
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|remove|update|upgrade)\b/u.test(lower)) {
    return "package_install";
  }
  if (/\b(?:curl|wget|telegram|kakao|api)\b/u.test(lower)) {
    return "external_api_mutation";
  }
  return "local_write";
}

function inferNetworkAccess(command: string, kind: "exec" | "plugin"): boolean {
  if (kind === "plugin") {
    return true;
  }
  return /\b(?:curl|wget|gh|git\s+(?:push|pull|fetch|clone)|npm|pnpm|yarn|bun|telegram|kakao|api)\b/iu.test(
    command,
  );
}

function inferLiveSend(command: string, request: ApprovalRequestLike): boolean {
  const text = `${command} ${request.title ?? ""} ${request.description ?? ""}`.toLowerCase();
  return /\b(?:telegram|kakao|sendmessage|live\s*send|broadcast)\b/u.test(text);
}

export function redactText(value: string): string {
  return value
    .replace(
      /(token|password|passwd|secret|cookie|session|api[_-]?key|callbackUrl)(["']?\s*[:=]\s*)([^\s"'`]+)/giu,
      "$1$2<REDACTED>",
    )
    .replace(/\b(bot)[0-9]{6,}:[A-Za-z0-9_-]{20,}\b/gu, "$1<REDACTED>")
    .replace(/\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}\b/gu, "<REDACTED_JWT>")
    .slice(0, 1000);
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

async function appendJsonl(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.appendFile(filePath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}
