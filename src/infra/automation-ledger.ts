import crypto from "node:crypto";
import path from "node:path";
import type { ExecApprovalDecision } from "./exec-approvals.js";
import { ensureAbsoluteDirectory, root, type Root } from "./fs-safe.js";

type AutomationApprovalRequest = {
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
};

export type AppendAutomationApprovalDecisionParams = {
  kind: "exec" | "plugin";
  approvalId: string;
  decision: ExecApprovalDecision;
  resolvedBy: string | null;
  request: AutomationApprovalRequest;
  createdAtMs: number;
  expiresAtMs: number;
  nowMs: number;
  ledgerRoot?: string;
};

const ledgerRootQueues = new Map<string, Promise<void>>();

/**
 * Appends one approval decision to an explicitly configured external ledger.
 * Returns false without touching the filesystem when no root is configured.
 */
export async function appendAutomationApprovalDecision(
  params: AppendAutomationApprovalDecisionParams,
): Promise<boolean> {
  const configuredRoot = params.ledgerRoot?.trim() || process.env.AUTOMATION_LEDGER_ROOT?.trim();
  if (!configuredRoot) {
    return false;
  }

  const ledgerRoot = path.resolve(configuredRoot);
  await enqueueLedgerWrite(ledgerRoot, async () => {
    const ensuredRoot = await ensureAbsoluteDirectory(ledgerRoot, {
      scopeLabel: "automation ledger root",
      mode: 0o700,
    });
    if (!ensuredRoot.ok) {
      throw new Error("Invalid automation ledger root");
    }
    const ledgerStore = await root(ensuredRoot.path, {
      hardlinks: "reject",
      mkdir: true,
      mode: 0o600,
      symlinks: "reject",
    });
    const approvalsPath = path.join(ensuredRoot.path, "approvals.jsonl");
    const nowIso = new Date(params.nowMs).toISOString();
    const card = buildApprovalCard(params, nowIso);
    const decision = params.decision === "deny" ? "denied" : "approved";

    await appendJsonl(ledgerStore, "approvals.jsonl", {
      record_type: "approval_decision",
      approval_id: params.approvalId,
      decision,
      approval_decision: params.decision,
      approved_by: "openclaw",
      resolved_by_label: redactText(params.resolvedBy ?? ""),
      card,
      created_at: nowIso,
      secret_touched: card.secret_touched,
      secret_class: "redacted",
      source: "openclaw",
    });

    await appendJsonl(ledgerStore, "events.jsonl", {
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
  return true;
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
  await tracked;
}

function buildApprovalCard(
  params: AppendAutomationApprovalDecisionParams,
  nowIso: string,
): Record<string, unknown> & { secret_touched: boolean } {
  const request = params.request;
  const actorSubject =
    request.agentId || request.pluginId || request.toolName || request.host || "unknown";
  const command = resolveCommandText(params.kind, request);
  const redactedCommand = redactText(command);
  const secretTouched = redactedCommand !== command;
  return {
    approval_id: params.approvalId,
    actor: `openclaw.${params.kind}.${redactText(actorSubject)}`,
    origin: inferOrigin(request),
    risk_level: params.kind === "plugin" ? "A3" : "A4",
    action_type: inferActionType(command, params.kind),
    command: redactedCommand,
    command_sha256: sha256(command),
    cwd: redactText(request.cwd ?? ""),
    files_to_change: [],
    network_access: inferNetworkAccess(command, params.kind),
    live_send: inferLiveSend(command, request),
    secret_touched: secretTouched,
    rollback_plan:
      "OpenClaw approval only authorizes the pending action; rollback depends on the concrete command/tool result and must be recorded separately.",
    approval_scope: params.decision === "allow-always" ? "always" : "once",
    created_at: new Date(params.createdAtMs).toISOString(),
    resolved_at: nowIso,
    expires_at: new Date(params.expiresAtMs).toISOString(),
  };
}

function resolveCommandText(kind: "exec" | "plugin", request: AutomationApprovalRequest): string {
  if (kind === "exec") {
    return request.commandPreview || request.command || "";
  }
  return [request.title, request.toolName, request.description]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" | ");
}

function inferOrigin(
  request: AutomationApprovalRequest,
): "user" | "cron" | "launchagent" | "codex_automation" | "hermes" | "ouroboros" {
  const source =
    `${request.turnSourceChannel ?? ""} ${request.turnSourceAccountId ?? ""} ${request.agentId ?? ""}`.toLowerCase();
  if (source.includes("cron")) {
    return "cron";
  }
  if (source.includes("launchagent")) {
    return "launchagent";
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
  if (/\b(?:curl|wget|telegram|api)\b/u.test(lower)) {
    return "external_api_mutation";
  }
  return "local_write";
}

function inferNetworkAccess(command: string, kind: "exec" | "plugin"): boolean {
  if (kind === "plugin") {
    return true;
  }
  return /\b(?:curl|wget|gh|git\s+(?:push|pull|fetch|clone)|npm|pnpm|yarn|bun|telegram|api)\b/iu.test(
    command,
  );
}

function inferLiveSend(command: string, request: AutomationApprovalRequest): boolean {
  const text =
    `${command} ${request.toolName ?? ""} ${request.title ?? ""} ${request.description ?? ""}`.toLowerCase();
  return /\b(?:telegram|sendmessage|live\s*send|broadcast|outbound\s*message)\b/u.test(text);
}

export function redactText(value: string): string {
  return value
    .replace(
      /(authorization)(["']?\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?([^\s"'`]+)/giu,
      "$1$2<REDACTED>",
    )
    .replace(
      /(token|password|passwd|secret|cookie|session|api[_-]?key|callback[_-]?url)(["']?\s*[:=]\s*)([^\s"'`]+)/giu,
      "$1$2<REDACTED>",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+\b/giu, "Bearer <REDACTED>")
    .replace(/\b[0-9]{6,}:[A-Za-z0-9_-]{20,}\b/gu, "<REDACTED_BOT_TOKEN>")
    .replace(/\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}\b/gu, "<REDACTED_JWT>")
    .slice(0, 1000);
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

async function appendJsonl(store: Root, relativePath: string, value: unknown): Promise<void> {
  await store.append(relativePath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}
