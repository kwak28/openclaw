import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendAutomationApprovalDecision, redactText } from "./automation-ledger.js";

const originalLedgerRoot = process.env.AUTOMATION_LEDGER_ROOT;

afterEach(() => {
  if (originalLedgerRoot === undefined) {
    delete process.env.AUTOMATION_LEDGER_ROOT;
  } else {
    process.env.AUTOMATION_LEDGER_ROOT = originalLedgerRoot;
  }
});

describe("automation ledger", () => {
  it("does not touch storage unless a ledger root is explicitly configured", async () => {
    delete process.env.AUTOMATION_LEDGER_ROOT;
    const written = await appendAutomationApprovalDecision({
      kind: "exec",
      approvalId: "disabled-by-default",
      decision: "allow-once",
      resolvedBy: null,
      createdAtMs: Date.parse("2026-05-26T09:50:00.000Z"),
      expiresAtMs: Date.parse("2026-05-26T10:05:00.000Z"),
      nowMs: Date.parse("2026-05-26T10:00:00.000Z"),
      request: { command: "echo safe" },
    });

    expect(written).toBe(false);
  });

  it("appends redacted approval and event records", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-ledger-"));
    const written = await appendAutomationApprovalDecision({
      kind: "exec",
      approvalId: "approval-123",
      decision: "allow-once",
      resolvedBy: "Chat approval",
      createdAtMs: Date.parse("2026-05-26T09:50:00.000Z"),
      expiresAtMs: Date.parse("2026-05-26T10:05:00.000Z"),
      nowMs: Date.parse("2026-05-26T10:00:00.000Z"),
      ledgerRoot: tmp,
      request: {
        agentId: "researchbot",
        command: "node script.mjs --token=123456:abcdefghijklmnopqrstuvwxyz123456",
        cwd: "/tmp/work",
        host: "gateway",
        turnSourceChannel: "telegram",
        turnSourceAccountId: "researchbot",
      },
    });

    const approvals = await readJsonl(path.join(tmp, "approvals.jsonl"));
    const events = await readJsonl(path.join(tmp, "events.jsonl"));

    expect(written).toBe(true);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      record_type: "approval_decision",
      approval_id: "approval-123",
      decision: "approved",
      approval_decision: "allow-once",
      approved_by: "openclaw",
      secret_touched: true,
      source: "openclaw",
    });
    expect(approvals[0].card).toMatchObject({
      actor: "openclaw.exec.researchbot",
      risk_level: "A4",
      approval_scope: "once",
      created_at: "2026-05-26T09:50:00.000Z",
      resolved_at: "2026-05-26T10:00:00.000Z",
      expires_at: "2026-05-26T10:05:00.000Z",
      secret_touched: true,
    });
    expect(JSON.stringify(approvals)).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(events[0]).toMatchObject({
      type: "approval_decision",
      system: "openclaw",
      approval_id: "approval-123",
    });
  });

  it("redacts common secret-bearing values", () => {
    expect(redactText("TOKEN=secretvalue1234567890 password:abc1234567890")).toBe(
      "TOKEN=<REDACTED> password:<REDACTED>",
    );
    expect(redactText("Authorization: Bearer abcdefghijklmnop")).not.toContain("abcdefghijklmnop");
    expect(
      redactText(
        "callback_url=https://example.test/hook?secret=raw authorization=Basic-cmF3LXNlY3JldA==",
      ),
    ).toBe("callback_url=<REDACTED> authorization=<REDACTED>");
  });

  it("serializes concurrent approval and event records per ledger root", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-ledger-order-"));
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        appendAutomationApprovalDecision({
          kind: "exec",
          approvalId: `approval-${index}`,
          decision: "allow-once",
          resolvedBy: null,
          createdAtMs: Date.parse("2026-05-26T09:50:00.000Z") + index,
          expiresAtMs: Date.parse("2026-05-26T10:05:00.000Z") + index,
          nowMs: Date.parse("2026-05-26T10:00:00.000Z") + index,
          ledgerRoot: tmp,
          request: { command: `echo ${index}` },
        }),
      ),
    );

    const approvals = await readJsonl(path.join(tmp, "approvals.jsonl"));
    const events = await readJsonl(path.join(tmp, "events.jsonl"));
    const expectedIds = Array.from({ length: 20 }, (_, index) => `approval-${index}`);
    expect(approvals.map((entry) => entry.approval_id)).toEqual(expectedIds);
    expect(events.map((entry) => entry.approval_id)).toEqual(expectedIds);
  });
});

async function readJsonl(filePath: string): Promise<Array<Record<string, any>>> {
  const text = await fs.readFile(filePath, "utf8");
  return text
    .trim()
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line) as Record<string, any>);
}
