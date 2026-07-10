import http from "node:http";
import type { LookupFn } from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveKakaoAccount } from "./accounts.js";
import {
  createMemoryKakaoContinuationStore,
  createMemoryKakaoPairingStore,
  extractKakaoInvocation,
  hashOpaqueId,
} from "./adapter.js";
import type { CoreConfig, KakaoSkillPayload } from "./types.js";
import {
  assertKakaoProductionSecurity,
  createKakaoSkillHttpHandler,
  KAKAO_CALLBACK_OVERALL_DEADLINE_MAX_MS,
  KAKAO_CALLBACK_POST_TIMEOUT_MAX_MS,
  KAKAO_CALLBACK_TURN_TIMEOUT_MAX_MS,
  processKakaoSkillPayload,
  redactKakaoOperationalError,
} from "./webhook.js";

const servers: http.Server[] = [];

function createPublicLookup(): LookupFn {
  return vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as LookupFn;
}

function samplePayload(text = "클로야 테스트해줘"): KakaoSkillPayload {
  return {
    userRequest: {
      utterance: text,
      timezone: "Asia/Seoul",
      user: {
        id: "kakao-user-1",
        type: "botUserKey",
        properties: {
          appUserId: "app-user-1",
          isFriend: true,
        },
      },
    },
    bot: {
      id: "bot-1",
      name: "dc-chat",
    },
    flow: {
      trigger: {
        type: "mention",
      },
    },
    action: {
      name: "ask",
      params: {},
      detailParams: {},
    },
  };
}

async function startServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("server did not bind a TCP address");
  }
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  );
});

describe("Kakao skill HTTP integration", () => {
  beforeEach(() => {
    process.env.KAKAO_ID_HASH_SECRET = "webhook-test-hmac-secret";
    delete process.env.KAKAO_PRODUCTION;
    delete process.env.KAKAO_ENV;
    process.env.NODE_ENV = "test";
  });

  it("POST /channels/kakao/skill without callbackUrl does not start sync dispatch", async () => {
    const cfg: CoreConfig = {
      channels: {
        kakao: {
          enabled: true,
          dmPolicy: "open",
          groupPolicy: "allowlist",
          textChunkLimit: 1000,
        },
      },
    };
    const account = resolveKakaoAccount({ cfg, env: {} });
    const dispatchTurn = vi.fn(async ({ event }) => `mock codex harness response: ${event.text}`);
    const baseUrl = await startServer(
      createKakaoSkillHttpHandler({
        account,
        dispatchTurn,
        pairingStore: createMemoryKakaoPairingStore(),
        env: {},
      }),
    );

    const response = await fetch(`${baseUrl}/channels/kakao/skill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(samplePayload()),
    });
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(JSON.stringify(json)).toContain("callbackUrl");
    expect(dispatchTurn).not.toHaveBeenCalled();
  });

  it("does not dispatch dangerous command requests", async () => {
    const cfg: CoreConfig = {
      channels: {
        kakao: {
          enabled: true,
          dmPolicy: "open",
          groupPolicy: "allowlist",
        },
      },
    };
    const account = resolveKakaoAccount({ cfg, env: {} });
    const dispatchTurn = vi.fn(async () => "should not run");
    const baseUrl = await startServer(
      createKakaoSkillHttpHandler({
        account,
        dispatchTurn,
        pairingStore: createMemoryKakaoPairingStore(),
        env: {},
      }),
    );

    const response = await fetch(`${baseUrl}/channels/kakao/skill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(samplePayload("클로야 git reset --hard HEAD 해줘")),
    });
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(JSON.stringify(json)).toContain("승인");
    expect(dispatchTurn).not.toHaveBeenCalled();
  });

  it("uses callback when callbackMode is optional and callbackUrl is present", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            capabilities: { callback: "optional" },
          },
        },
      },
      env: {},
    });
    const payload = samplePayload();
    (payload.userRequest as Record<string, unknown>).callbackUrl =
      "https://callback.example/one-time-secret";
    const dispatchTurn = vi.fn(async () => "should run later");

    const result = await processKakaoSkillPayload({
      payload,
      account,
      dispatchTurn,
      pairingStore: createMemoryKakaoPairingStore(),
      env: {},
    });

    expect(result.shouldUseCallback).toBe(true);
    expect(result.response).toEqual({
      version: "2.0",
      useCallback: true,
    });
    expect(JSON.stringify(result.response)).not.toContain("callback.example");
    expect(dispatchTurn).not.toHaveBeenCalled();
  });

  it("rejects non-HTTPS and non-allowlisted callback URLs before dispatch", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            callbackAllowedHosts: ["callback.example"],
          },
        },
      },
      env: {},
    });
    const dispatchTurn = vi.fn(async () => "must not run");

    for (const callbackUrl of [
      "http://callback.example/insecure",
      "https://callback.example.evil.test/not-allowed",
    ]) {
      const payload = samplePayload();
      (payload.userRequest as Record<string, unknown>).callbackUrl = callbackUrl;
      const result = await processKakaoSkillPayload({
        payload,
        account,
        dispatchTurn,
        pairingStore: createMemoryKakaoPairingStore(),
        env: {},
      });
      expect(result.shouldUseCallback).not.toBe(true);
      expect(JSON.stringify(result.response)).toContain("보안 정책");
    }
    expect(dispatchTurn).not.toHaveBeenCalled();
  });

  it("allows an allowlisted callback host and its subdomains", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            callbackAllowedHosts: ["callback.example"],
          },
        },
      },
      env: {},
    });
    const payload = samplePayload();
    (payload.userRequest as Record<string, unknown>).callbackUrl =
      "https://nested.callback.example/one-time";

    const result = await processKakaoSkillPayload({
      payload,
      account,
      dispatchTurn: vi.fn(async () => "later"),
      pairingStore: createMemoryKakaoPairingStore(),
      env: {},
    });
    expect(result.shouldUseCallback).toBe(true);
  });

  it("returns a short response before sync timeout when callback is disabled", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            syncTimeoutMs: 5,
            capabilities: { callback: "disabled" },
          },
        },
      },
      env: {},
    });
    const payload = samplePayload();
    (payload.userRequest as Record<string, unknown>).callbackUrl =
      "https://callback.example/disabled-secret";

    const result = await processKakaoSkillPayload({
      payload,
      account,
      dispatchTurn: vi.fn(
        () => new Promise<string>((resolve) => setTimeout(() => resolve("late response"), 50)),
      ),
      pairingStore: createMemoryKakaoPairingStore(),
      env: {},
    });

    const responseText = JSON.stringify(result.response);
    expect(responseText).toContain("callback 비활성화");
    expect(responseText).not.toContain("callback.example");
    expect(result.response).toBeDefined();
  });

  it("does not start a sync dispatch that can produce side effects after timeout", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            capabilities: { callback: "disabled" },
          },
        },
      },
      env: {},
    });
    let sideEffect = false;
    const dispatchTurn = vi.fn(async () => {
      sideEffect = true;
      return "should not run";
    });

    await processKakaoSkillPayload({
      payload: samplePayload(),
      account,
      dispatchTurn,
      pairingStore: createMemoryKakaoPairingStore(),
      env: {},
    });

    expect(dispatchTurn).not.toHaveBeenCalled();
    expect(sideEffect).toBe(false);
  });

  it("serves continuation chunks without dispatching a new turn", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            capabilities: { callback: "disabled" },
          },
        },
      },
      env: {},
    });
    const continuationStore = createMemoryKakaoContinuationStore();
    const dispatchTurn = vi.fn(async () => "should not run");
    const invocation = extractKakaoInvocation(samplePayload(), account.config, 1_800_000_000_000);
    continuationStore.set({
      sessionKey: invocation.sessionKey,
      remainingChunks: ["가".repeat(500)],
      createdAt: 1_800_000_000_000,
      expiresAt: 1_800_000_600_000,
    });

    const nextPayload = samplePayload("계속");
    nextPayload.flow = {};
    const next = await processKakaoSkillPayload({
      payload: nextPayload,
      account,
      dispatchTurn,
      pairingStore: createMemoryKakaoPairingStore(),
      continuationStore,
      env: {},
      nowMs: 1_800_000_000_001,
    });

    expect(dispatchTurn).not.toHaveBeenCalled();
    expect(next.response?.template?.outputs?.[0]?.simpleText.text).toContain("가");
  });

  it("returns a short notice when continuation is missing", async () => {
    const account = resolveKakaoAccount({
      cfg: { channels: { kakao: { enabled: true, dmPolicy: "open" } } },
      env: {},
    });
    const payload = samplePayload("계속");
    payload.flow = {};
    const dispatchTurn = vi.fn(async () => "should not run");

    const result = await processKakaoSkillPayload({
      payload,
      account,
      dispatchTurn,
      pairingStore: createMemoryKakaoPairingStore(),
      continuationStore: createMemoryKakaoContinuationStore(),
      env: {},
    });

    expect(JSON.stringify(result.response)).toContain("이어갈 응답 없음");
    expect(dispatchTurn).not.toHaveBeenCalled();
  });

  it("silently ignores non-mentions when nonMentionBehavior is silent", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            nonMentionBehavior: "silent",
          },
        },
      },
      env: {},
    });
    const payload = samplePayload("그냥 대화");
    payload.flow = {};
    const dispatchTurn = vi.fn(async () => "should not run");

    const result = await processKakaoSkillPayload({
      payload,
      account,
      dispatchTurn,
      pairingStore: createMemoryKakaoPairingStore(),
      env: {},
    });

    expect(result.silent).toBe(true);
    expect(dispatchTurn).not.toHaveBeenCalled();
  });

  it("returns a reject message for non-mentions when configured", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            nonMentionBehavior: "reject-message",
          },
        },
      },
      env: {},
    });
    const payload = samplePayload("그냥 대화");
    payload.flow = {};
    const dispatchTurn = vi.fn(async () => "should not run");

    const result = await processKakaoSkillPayload({
      payload,
      account,
      dispatchTurn,
      pairingStore: createMemoryKakaoPairingStore(),
      env: {},
    });

    expect(JSON.stringify(result.response)).toContain("호출어가 필요함");
    expect(dispatchTurn).not.toHaveBeenCalled();
  });

  it("does not use silent 204 in production before live validation", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            nonMentionBehavior: "silent",
          },
        },
      },
      env: { NODE_ENV: "production" },
    });
    const payload = samplePayload("그냥 대화");
    payload.flow = {};

    const result = await processKakaoSkillPayload({
      payload,
      account,
      dispatchTurn: vi.fn(async () => "should not run"),
      pairingStore: createMemoryKakaoPairingStore(),
      env: { NODE_ENV: "production", KAKAO_ID_HASH_SECRET: "hash" },
    });

    expect(result.silent).not.toBe(true);
    expect(JSON.stringify(result.response)).toContain("호출어가 필요함");
  });

  it("authorizes the secret path candidate without requiring a custom header", async () => {
    const account = resolveKakaoAccount({
      cfg: { channels: { kakao: { enabled: true, dmPolicy: "open" } } },
      env: {},
    });
    const dispatchTurn = vi.fn(async () => "ok");
    const baseUrl = await startServer(
      createKakaoSkillHttpHandler({
        account,
        dispatchTurn,
        pairingStore: createMemoryKakaoPairingStore(),
        env: { KAKAO_SKILL_PATH_SECRET: "path-secret" },
      }),
    );

    const rejected = await fetch(`${baseUrl}/channels/kakao/skill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(samplePayload()),
    });
    const accepted = await fetch(`${baseUrl}/channels/kakao/skill/path-secret`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(samplePayload()),
    });

    expect(rejected.status).toBe(401);
    expect(accepted.status).toBe(200);
    expect(dispatchTurn).not.toHaveBeenCalled();
  });

  it("uses callback deadline defaults at or below 55 seconds", () => {
    const account = resolveKakaoAccount({
      cfg: { channels: { kakao: { enabled: true } } },
      env: {},
    });

    expect(account.config.callbackTurnTimeoutMs).toBeLessThanOrEqual(
      KAKAO_CALLBACK_TURN_TIMEOUT_MAX_MS,
    );
    expect(account.config.callbackPostTimeoutMs).toBeLessThanOrEqual(
      KAKAO_CALLBACK_POST_TIMEOUT_MAX_MS,
    );
    expect(account.config.callbackOverallDeadlineMs).toBeLessThanOrEqual(
      KAKAO_CALLBACK_OVERALL_DEADLINE_MAX_MS,
    );
    expect(account.config.callbackOverallDeadlineMs).toBeLessThanOrEqual(55_000);
  });

  it("blocks callback delivery when pinned DNS resolves to a private address", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            callbackAllowedHosts: ["callback.example"],
            callbackTurnTimeoutMs: 50,
            callbackPostTimeoutMs: 50,
            callbackOverallDeadlineMs: 100,
          },
        },
      },
      env: {},
    });
    const payload = samplePayload();
    (payload.userRequest as Record<string, unknown>).callbackUrl =
      "https://callback.example/one-time";
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    const onCallbackFailure = vi.fn();
    const privateLookup = vi.fn(async () => [
      { address: "127.0.0.1", family: 4 },
    ]) as unknown as LookupFn;
    const baseUrl = await startServer(
      createKakaoSkillHttpHandler({
        account,
        dispatchTurn: vi.fn(async () => "callback response"),
        fetchImpl,
        callbackLookupFn: privateLookup,
        pairingStore: createMemoryKakaoPairingStore(),
        env: {},
        onCallbackFailure,
      }),
    );

    await fetch(`${baseUrl}/channels/kakao/skill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    await vi.waitFor(() => expect(onCallbackFailure).toHaveBeenCalled());
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("separates callback dispatch timeout from callback POST timeout", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            callbackTurnTimeoutMs: 5,
            callbackPostTimeoutMs: 5,
            callbackOverallDeadlineMs: 20,
          },
        },
      },
      env: {},
    });
    const payload = samplePayload();
    (payload.userRequest as Record<string, unknown>).callbackUrl =
      "https://callback.example/secret-one";
    const dispatchFailure = vi.fn();
    const baseUrl = await startServer(
      createKakaoSkillHttpHandler({
        account,
        dispatchTurn: vi.fn(() => new Promise<string>(() => undefined)),
        pairingStore: createMemoryKakaoPairingStore(),
        env: {},
        onCallbackFailure: dispatchFailure,
      }),
    );

    await fetch(`${baseUrl}/channels/kakao/skill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    await vi.waitFor(() => {
      expect(dispatchFailure).toHaveBeenCalled();
    });
    expect(String(dispatchFailure.mock.calls[0]?.[0]?.message)).toContain("dispatch timed out");

    const postFailure = vi.fn();
    const postBaseUrl = await startServer(
      createKakaoSkillHttpHandler({
        account,
        dispatchTurn: vi.fn(async ({ abortSignal }) => {
          expect(abortSignal).toBeInstanceOf(AbortSignal);
          return "callback response";
        }),
        fetchImpl: vi.fn(() => new Promise<{ ok: boolean; status: number }>(() => undefined)),
        callbackLookupFn: createPublicLookup(),
        pairingStore: createMemoryKakaoPairingStore(),
        env: {},
        onCallbackFailure: postFailure,
      }),
    );

    await fetch(`${postBaseUrl}/channels/kakao/skill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    await vi.waitFor(() => {
      expect(postFailure).toHaveBeenCalled();
    });
    expect(String(postFailure.mock.calls[0]?.[0]?.message)).toContain("POST timed out");
  });

  it("redacts callbackUrl from callback failures", async () => {
    const account = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
            callbackTurnTimeoutMs: 20,
            callbackPostTimeoutMs: 20,
            callbackOverallDeadlineMs: 50,
          },
        },
      },
      env: {},
    });
    const payload = samplePayload();
    (payload.userRequest as Record<string, unknown>).callbackUrl =
      "https://callback.example/secret-path";
    const onCallbackFailure = vi.fn();
    const baseUrl = await startServer(
      createKakaoSkillHttpHandler({
        account,
        dispatchTurn: vi.fn(async () => "callback response"),
        fetchImpl: vi.fn(async () => {
          throw new Error("failed https://callback.example/secret-path token=abc123");
        }),
        callbackLookupFn: createPublicLookup(),
        pairingStore: createMemoryKakaoPairingStore(),
        env: {},
        onCallbackFailure,
      }),
    );

    const response = await fetch(`${baseUrl}/channels/kakao/skill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const json = await response.json();

    expect(JSON.stringify(json)).not.toContain("callback.example");
    await vi.waitFor(() => {
      expect(onCallbackFailure).toHaveBeenCalled();
    });
    expect(String(onCallbackFailure.mock.calls[0]?.[0]?.message)).not.toContain("callback.example");
    expect(redactKakaoOperationalError(new Error("boom https://callback.example/x"))).not.toContain(
      "callback.example",
    );
    expect(
      redactKakaoOperationalError(
        new Error("Blocked hostname (not in allowlist): callback.example"),
      ),
    ).not.toContain("callback.example");
    expect(
      redactKakaoOperationalError(new Error("Unable to resolve hostname: callback.example")),
    ).not.toContain("callback.example");
  });

  it("applies access checks before dangerous command approval checks", async () => {
    const pairingAccount = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "pairing",
            pairingCodes: ["1234"],
          },
        },
      },
      env: {},
    });
    const unpairedDangerous = await processKakaoSkillPayload({
      payload: samplePayload("클로야 rm -rf /tmp/x"),
      account: pairingAccount,
      dispatchTurn: vi.fn(async () => "should not run"),
      pairingStore: createMemoryKakaoPairingStore(),
      env: {},
    });
    expect(JSON.stringify(unpairedDangerous.response)).toContain("pairing 필요");

    const allowlistAccount = resolveKakaoAccount({
      cfg: {
        channels: {
          kakao: {
            enabled: true,
            dmPolicy: "open",
          },
        },
      },
      env: {},
    });
    const allowlistDangerous = await processKakaoSkillPayload({
      payload: samplePayload("클로야 rm -rf /tmp/x"),
      account: allowlistAccount,
      dispatchTurn: vi.fn(async () => "should not run"),
      pairingStore: createMemoryKakaoPairingStore(),
      env: { KAKAO_BOT_ADMIN_ALLOWLIST: "not-this-user" },
    });
    expect(JSON.stringify(allowlistDangerous.response)).toContain("허용된 사용자");

    const allowedDangerous = await processKakaoSkillPayload({
      payload: samplePayload("클로야 rm -rf /tmp/x"),
      account: allowlistAccount,
      dispatchTurn: vi.fn(async () => "should not run"),
      pairingStore: createMemoryKakaoPairingStore(),
      env: { KAKAO_BOT_ADMIN_ALLOWLIST: hashOpaqueId("app-user-1") },
    });
    expect(JSON.stringify(allowedDangerous.response)).toContain("승인");
  });

  it("fails production security without ingress and hash secrets", () => {
    expect(() =>
      assertKakaoProductionSecurity({
        NODE_ENV: "production",
      }),
    ).toThrow("Kakao production mode requires");

    expect(() =>
      assertKakaoProductionSecurity({
        NODE_ENV: "production",
        KAKAO_SKILL_PATH_SECRET: "path-secret",
      }),
    ).toThrow("KAKAO_ID_HASH_SECRET");

    expect(() =>
      assertKakaoProductionSecurity({
        NODE_ENV: "production",
        KAKAO_SKILL_PATH_SECRET: "path-secret",
        KAKAO_ID_HASH_SECRET: "hash-secret",
      }),
    ).not.toThrow();

    const productionEnv = {
      NODE_ENV: "production",
      KAKAO_SKILL_PATH_SECRET: "path-secret",
      KAKAO_ID_HASH_SECRET: "hash-secret",
    };
    expect(() =>
      assertKakaoProductionSecurity(productionEnv, {
        capabilities: { callback: "enabled" },
      }),
    ).toThrow("callbackAllowedHosts");
    expect(() =>
      assertKakaoProductionSecurity(productionEnv, {
        capabilities: { callback: "enabled" },
        callbackAllowedHosts: ["callback.example"],
      }),
    ).not.toThrow();
  });

  it("GET /channels/kakao/healthz returns health status", async () => {
    const account = resolveKakaoAccount({
      cfg: { channels: { kakao: { enabled: true } } },
      env: {},
    });
    const baseUrl = await startServer(
      createKakaoSkillHttpHandler({
        account,
        dispatchTurn: vi.fn(async () => "ok"),
        env: {},
      }),
    );

    const response = await fetch(`${baseUrl}/channels/kakao/healthz`);
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json).toEqual({
      ok: true,
      channel: "kakao",
      adapter: "kakao-chatbot-skill",
    });
  });
});
