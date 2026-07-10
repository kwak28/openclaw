import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { RuntimeEnv } from "../runtime.js";
import type { agentCliCommand as AgentCliCommand } from "./agent-via-gateway.js";
import type { agentCommand as AgentCommand } from "./agent.js";

const loadConfig = vi.hoisted(() => vi.fn());
const callGateway = vi.hoisted(() => vi.fn());
const agentCommand = vi.hoisted(() => vi.fn());

let agentCliCommand: typeof AgentCliCommand;

const runtime: RuntimeEnv = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(),
};

function mockConfig(storePath: string, overrides?: Partial<OpenClawConfig>) {
  loadConfig.mockReturnValue({
    agents: {
      defaults: {
        timeoutSeconds: 600,
        ...overrides?.agents?.defaults,
      },
    },
    session: {
      store: storePath,
      mainKey: "main",
      ...overrides?.session,
    },
    gateway: overrides?.gateway,
  });
}

async function withTempStore(
  fn: (ctx: { dir: string; store: string }) => Promise<void>,
  overrides?: Partial<OpenClawConfig>,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-agent-cli-"));
  const store = path.join(dir, "sessions.json");
  mockConfig(store, overrides);
  try {
    await fn({ dir, store });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function mockGatewaySuccessReply(text = "hello") {
  callGateway.mockResolvedValue({
    runId: "idem-1",
    status: "ok",
    result: {
      payloads: [{ text }],
      meta: { stub: true },
    },
  });
}

function mockLocalAgentReply(text = "local") {
  agentCommand.mockImplementationOnce(async (_opts, rt) => {
    rt?.log?.(text);
    return {
      payloads: [{ text }],
      meta: { durationMs: 1, agentMeta: { sessionId: "s", provider: "p", model: "m" } },
    } as unknown as Awaited<ReturnType<typeof AgentCommand>>;
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  vi.doMock("../config/config.js", () => ({ loadConfig }));
  vi.doMock("../gateway/call.js", () => ({
    callGateway,
    randomIdempotencyKey: () => "idem-1",
  }));
  vi.doMock("./agent.js", () => ({ agentCommand }));
  ({ agentCliCommand } = await import("./agent-via-gateway.js"));
});

describe("agentCliCommand", () => {
  it("reads a UTF-8 message from --message-file", async () => {
    await withTempStore(async ({ dir }) => {
      const messageFile = path.join(dir, "message.txt");
      fs.writeFileSync(messageFile, "  hello from file  \n", "utf8");
      mockGatewaySuccessReply();

      await agentCliCommand({ messageFile, to: "+1555" }, runtime);

      expect(callGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          params: expect.objectContaining({ message: "hello from file" }),
        }),
      );
    });
  });

  it("requires exactly one message input", async () => {
    await withTempStore(async ({ dir }) => {
      const messageFile = path.join(dir, "message.txt");
      fs.writeFileSync(messageFile, "hello", "utf8");

      await expect(agentCliCommand({ to: "+1555" }, runtime)).rejects.toThrow(
        "Exactly one of --message or --message-file",
      );
      await expect(
        agentCliCommand({ message: "hello", messageFile, to: "+1555" }, runtime),
      ).rejects.toThrow("Exactly one of --message or --message-file");
      expect(callGateway).not.toHaveBeenCalled();
      expect(agentCommand).not.toHaveBeenCalled();
    });
  });

  it("enforces valid UTF-8 and the 1 MiB file limit without exposing the path", async () => {
    await withTempStore(async ({ dir }) => {
      const invalidPath = path.join(dir, "secret-invalid-message.txt");
      fs.writeFileSync(invalidPath, Buffer.from([0xc3, 0x28]));
      const invalidError = await agentCliCommand({ messageFile: invalidPath, to: "+1555" }, runtime)
        .then(() => undefined)
        .catch((err: unknown) => err);
      expect(String(invalidError)).toContain("valid UTF-8");
      expect(String(invalidError)).not.toContain(invalidPath);

      const oversizedPath = path.join(dir, "secret-oversized-message.txt");
      fs.writeFileSync(oversizedPath, Buffer.alloc(1024 * 1024 + 1, 0x61));
      const oversizedError = await agentCliCommand(
        { messageFile: oversizedPath, to: "+1555" },
        runtime,
      )
        .then(() => undefined)
        .catch((err: unknown) => err);
      expect(String(oversizedError)).toContain("1 MiB limit");
      expect(String(oversizedError)).not.toContain(oversizedPath);
    });
  });

  (process.platform === "win32" ? it.skip : it)(
    "rejects a FIFO message input without waiting for a writer",
    async () => {
      await withTempStore(async ({ dir }) => {
        const fifoPath = path.join(dir, "message.fifo");
        execFileSync("mkfifo", [fifoPath]);

        await expect(
          agentCliCommand({ messageFile: fifoPath, to: "+1555" }, runtime),
        ).rejects.toThrow("regular file");
        expect(callGateway).not.toHaveBeenCalled();
      });
    },
  );

  it("uses a timer-safe max gateway timeout when --timeout is 0", async () => {
    await withTempStore(async () => {
      mockGatewaySuccessReply();

      await agentCliCommand({ message: "hi", to: "+1555", timeout: "0" }, runtime);

      expect(callGateway).toHaveBeenCalledTimes(1);
      const request = callGateway.mock.calls[0]?.[0] as { timeoutMs?: number };
      expect(request.timeoutMs).toBe(2_147_000_000);
    });
  });

  it("uses gateway by default", async () => {
    await withTempStore(async () => {
      mockGatewaySuccessReply();

      await agentCliCommand({ message: "hi", to: "+1555" }, runtime);

      expect(callGateway).toHaveBeenCalledTimes(1);
      expect(agentCommand).not.toHaveBeenCalled();
      expect(runtime.log).toHaveBeenCalledWith("hello");
    });
  });

  it("falls back to embedded agent when gateway fails", async () => {
    await withTempStore(async () => {
      callGateway.mockRejectedValue(new Error("gateway not connected"));
      mockLocalAgentReply();

      await agentCliCommand({ message: "hi", to: "+1555" }, runtime);

      expect(callGateway).toHaveBeenCalledTimes(1);
      expect(agentCommand).toHaveBeenCalledTimes(1);
      expect(runtime.log).toHaveBeenCalledWith("local");
    });
  });

  it("skips gateway when --local is set", async () => {
    await withTempStore(async () => {
      mockLocalAgentReply();

      await agentCliCommand(
        {
          message: "hi",
          to: "+1555",
          local: true,
        },
        runtime,
      );

      expect(callGateway).not.toHaveBeenCalled();
      expect(agentCommand).toHaveBeenCalledTimes(1);
      expect(agentCommand.mock.calls[0]?.[0]).toMatchObject({
        cleanupBundleMcpOnRunEnd: true,
      });
      expect(runtime.log).toHaveBeenCalledWith("local");
    });
  });

  it("does not force bundle MCP cleanup on gateway fallback", async () => {
    await withTempStore(async () => {
      callGateway.mockRejectedValue(new Error("gateway not connected"));
      mockLocalAgentReply();

      await agentCliCommand({ message: "hi", to: "+1555" }, runtime);

      expect(agentCommand).toHaveBeenCalledTimes(1);
      expect(agentCommand.mock.calls[0]?.[0]).not.toMatchObject({
        cleanupBundleMcpOnRunEnd: true,
      });
    });
  });
});
