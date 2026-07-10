import type { IncomingMessage, ServerResponse } from "node:http";
import {
  buildHostnameAllowlistPolicyFromSuffixAllowlist,
  fetchWithSsrFGuard,
  type LookupFn,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { readRequestBodyWithLimit } from "openclaw/plugin-sdk/webhook-request-guards";
import {
  assessKakaoAccess,
  buildApprovalRequiredText,
  buildKakaoCallbackHandshake,
  buildKakaoContinuationResponse,
  buildKakaoRejectionText,
  buildKakaoSkillResponse,
  consumeKakaoContinuation,
  createLocalKakaoPairingStore,
  createMemoryKakaoContinuationStore,
  extractKakaoInvocation,
  findDangerousCommand,
  isKakaoContinuationRequest,
  isKakaoProductionMode,
  maybeCaptureRedactedKakaoPayloadSample,
  resolveKakaoIdHashSecret,
  type KakaoContinuationStore,
  type KakaoPairingStore,
} from "./adapter.js";
import type {
  KakaoInvocation,
  KakaoConfig,
  KakaoNormalizedEvent,
  KakaoSkillPayload,
  KakaoSkillResponse,
  ResolvedKakaoAccount,
} from "./types.js";

const KAKAO_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;
const KAKAO_WEBHOOK_BODY_TIMEOUT_MS = 5_000;
export const KAKAO_CALLBACK_TURN_TIMEOUT_MAX_MS = 50_000;
export const KAKAO_CALLBACK_POST_TIMEOUT_MAX_MS = 5_000;
export const KAKAO_CALLBACK_OVERALL_DEADLINE_MAX_MS = 55_000;

export type KakaoTurnContext = {
  invocation: KakaoInvocation;
  event: KakaoNormalizedEvent;
  sessionKey: string;
  abortSignal?: AbortSignal;
};

export type KakaoTurnDispatcher = (ctx: KakaoTurnContext) => Promise<string | string[]>;

type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number }>;

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, statusCode: number, body: string): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(body);
}

function readHeader(req: IncomingMessage, name: string): string {
  const value = req.headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    return value[0]?.trim() ?? "";
  }
  return typeof value === "string" ? value.trim() : "";
}

function extractProvidedSkillSecret(req: IncomingMessage): string {
  const direct = readHeader(req, "x-kakao-skill-secret");
  if (direct) {
    return direct;
  }
  const authorization = readHeader(req, "authorization");
  const match = /^Bearer\s+(.+)$/iu.exec(authorization);
  return match?.[1]?.trim() ?? "";
}

function extractProvidedPathSecret(req: IncomingMessage, skillPath: string): string {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  const base = skillPath.replace(/\/+$/u, "");
  if (!path.startsWith(`${base}/`)) {
    return "";
  }
  const segment = path.slice(base.length + 1).split("/")[0] ?? "";
  try {
    return decodeURIComponent(segment).trim();
  } catch {
    return segment.trim();
  }
}

export function isAuthorizedSkillRequest(
  req: IncomingMessage,
  env: NodeJS.ProcessEnv,
  skillPath: string,
): boolean {
  const expected = env.KAKAO_SKILL_SECRET?.trim() ?? "";
  const expectedPathSecret = env.KAKAO_SKILL_PATH_SECRET?.trim() ?? "";
  if (!expected && !expectedPathSecret) {
    if (isKakaoProductionMode(env)) {
      return false;
    }
    return true;
  }
  const provided = extractProvidedSkillSecret(req);
  if (expected && provided.length > 0 && provided === expected) {
    return true;
  }
  const providedPathSecret = extractProvidedPathSecret(req, skillPath);
  return (
    expectedPathSecret.length > 0 &&
    providedPathSecret.length > 0 &&
    providedPathSecret === expectedPathSecret
  );
}

export function assertKakaoProductionSecurity(env: NodeJS.ProcessEnv, config?: KakaoConfig): void {
  if (!isKakaoProductionMode(env)) {
    return;
  }
  const hasIngressSecret = Boolean(
    env.KAKAO_SKILL_SECRET?.trim() || env.KAKAO_SKILL_PATH_SECRET?.trim(),
  );
  if (!hasIngressSecret) {
    throw new Error("Kakao production mode requires KAKAO_SKILL_SECRET or KAKAO_SKILL_PATH_SECRET");
  }
  resolveKakaoIdHashSecret(env);
  if (config && (config.capabilities?.callback ?? "optional") !== "disabled") {
    if ((config.callbackAllowedHosts ?? []).length === 0) {
      throw new Error(
        "Kakao production callback mode requires channels.kakao.callbackAllowedHosts",
      );
    }
  }
}

export function assertAllowedKakaoCallbackUrl(
  callbackUrl: string,
  allowedHosts: readonly string[],
): URL {
  let parsed: URL;
  try {
    parsed = new URL(callbackUrl);
  } catch {
    throw new Error("Kakao callback URL is invalid");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) {
    throw new Error("Kakao callback URL must use HTTPS without embedded credentials");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/u, "");
  const allowed = allowedHosts.some((entry) => {
    const suffix = entry
      .trim()
      .toLowerCase()
      .replace(/^\*\.?/u, "")
      .replace(/\.+$/u, "");
    return Boolean(suffix) && (hostname === suffix || hostname.endsWith(`.${suffix}`));
  });
  if (allowedHosts.length > 0 && !allowed) {
    throw new Error("Kakao callback host is not allowlisted");
  }
  return parsed;
}

async function readJsonPayload(req: IncomingMessage): Promise<KakaoSkillPayload | null> {
  const raw = await readRequestBodyWithLimit(req, {
    maxBytes: KAKAO_WEBHOOK_MAX_BODY_BYTES,
    timeoutMs: KAKAO_WEBHOOK_BODY_TIMEOUT_MS,
  });
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as KakaoSkillPayload)
      : null;
  } catch {
    return null;
  }
}

function normalizeTurnTexts(result: string | string[]): string {
  return Array.isArray(result) ? result.filter(Boolean).join("\n\n") : result;
}

function withAbortableTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(message));
    }, timeoutMs);
  });
  return Promise.race([operation(controller.signal), timeout]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

export function redactKakaoOperationalError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/\b(?:getaddrinfo|ENOTFOUND|EAI_AGAIN)\b[^\n]*/giu, "[REDACTED_NETWORK_ERROR]")
    .replace(
      /\b(?:Blocked hostname \(not in allowlist\)|Unable to resolve hostname):\s*[^\s"')]+/giu,
      "[REDACTED_NETWORK_ERROR]",
    )
    .replace(/https?:\/\/[^\s"')]+/giu, "[REDACTED_URL]")
    .replace(/\bBearer\s+\S+/giu, "Bearer [REDACTED]")
    .replace(
      /(callbackUrl|callback_url|token|secret|cookie|session|authorization)=\S+/giu,
      "$1=[REDACTED]",
    )
    .slice(0, 500);
}

export async function processKakaoSkillPayload(params: {
  payload: KakaoSkillPayload;
  account: ResolvedKakaoAccount;
  dispatchTurn: KakaoTurnDispatcher;
  env?: NodeJS.ProcessEnv;
  pairingStore?: KakaoPairingStore;
  continuationStore?: KakaoContinuationStore;
  debugCapturePath?: string;
  nowMs?: number;
}): Promise<{
  response?: KakaoSkillResponse;
  invocation?: KakaoInvocation;
  callbackUrl?: string;
  shouldUseCallback?: boolean;
  silent?: boolean;
}> {
  const env = params.env ?? process.env;
  const pairingStore = params.pairingStore ?? defaultPairingStore;
  const continuationStore = params.continuationStore ?? defaultContinuationStore;
  const nowMs = params.nowMs ?? Date.now();
  const invocation = extractKakaoInvocation(params.payload, params.account.config, nowMs);
  maybeCaptureRedactedKakaoPayloadSample({
    payload: params.payload,
    env,
    nowMs,
    capturePath: params.debugCapturePath,
  });

  const continuationRequested = isKakaoContinuationRequest(invocation.text);
  if (continuationRequested) {
    const pending = continuationStore.get(invocation.sessionKey, nowMs);
    if (!pending) {
      return {
        invocation,
        response: buildKakaoSkillResponse({
          text: "이어갈 응답 없음.",
          textChunkLimit: params.account.config.textChunkLimit,
        }),
      };
    }
    const access = assessKakaoAccess({
      config: params.account.config,
      invocation,
      env,
      pairingStore,
    });
    if (!access.ok) {
      return {
        invocation,
        response: buildKakaoSkillResponse({
          text: buildKakaoRejectionText(access),
          textChunkLimit: params.account.config.textChunkLimit,
        }),
      };
    }
    const next = consumeKakaoContinuation({
      store: continuationStore,
      sessionKey: invocation.sessionKey,
      nowMs,
    });
    if (!next) {
      return {
        invocation,
        response: buildKakaoSkillResponse({
          text: "이어갈 응답 없음.",
          textChunkLimit: params.account.config.textChunkLimit,
        }),
      };
    }
    return {
      invocation,
      response: buildKakaoContinuationResponse({
        chunks: next.chunks,
        hasMore: next.hasMore,
        textChunkLimit: params.account.config.textChunkLimit,
        continuationBlockId: params.account.config.continuationBlockId?.trim() || undefined,
      }),
    };
  }

  if (invocation.requireMention && !invocation.explicitInvocation) {
    if (params.account.config.nonMentionBehavior === "silent" && !isKakaoProductionMode(env)) {
      return {
        invocation,
        silent: true,
      };
    }
    return {
      invocation,
      response: buildKakaoSkillResponse({
        text: "호출어가 필요함. 클로야, @dc-chat, /ask 같은 식으로 불러줘.",
        textChunkLimit: params.account.config.textChunkLimit,
      }),
    };
  }

  const access = assessKakaoAccess({
    config: params.account.config,
    invocation,
    env,
    pairingStore,
  });
  if (!access.ok) {
    return {
      invocation,
      response: buildKakaoSkillResponse({
        text: buildKakaoRejectionText(access),
        textChunkLimit: params.account.config.textChunkLimit,
      }),
    };
  }
  if (access.paired) {
    return {
      invocation,
      response: buildKakaoSkillResponse({
        text: "pairing 완료됨. 이제 클로야 뭐 해줘 식으로 부르면 됨.",
        textChunkLimit: params.account.config.textChunkLimit,
      }),
    };
  }

  const dangerous = findDangerousCommand(invocation.text);
  if (dangerous) {
    return {
      invocation,
      response: buildKakaoSkillResponse({
        text: buildApprovalRequiredText(dangerous),
        textChunkLimit: params.account.config.textChunkLimit,
      }),
    };
  }

  const callbackMode = params.account.config.capabilities?.callback ?? "optional";
  const callbackUrl = invocation.callbackUrl;
  if ((callbackMode === "enabled" || callbackMode === "optional") && callbackUrl) {
    try {
      assertAllowedKakaoCallbackUrl(callbackUrl, params.account.config.callbackAllowedHosts ?? []);
    } catch {
      return {
        invocation,
        response: buildKakaoSkillResponse({
          text: "callback URL이 보안 정책에 맞지 않아 요청을 시작하지 않음.",
          textChunkLimit: params.account.config.textChunkLimit,
        }),
      };
    }
    return {
      invocation,
      callbackUrl,
      shouldUseCallback: true,
      response: buildKakaoCallbackHandshake(),
    };
  }

  return {
    invocation,
    response: buildKakaoSkillResponse({
      text:
        callbackMode === "disabled"
          ? "callback 비활성화 상태라 Codex turn은 시작 안 함. 운영에서는 callback 가능한 Kakao 블록으로 호출해줘."
          : "callbackUrl이 없어 Codex turn은 시작 안 함. Kakao Builder callback 가능한 명시 호출 블록으로 다시 요청해줘.",
      textChunkLimit: params.account.config.textChunkLimit,
    }),
  };
}

async function postKakaoCallback(params: {
  callbackUrl: string;
  response: KakaoSkillResponse;
  timeoutMs: number;
  allowedHosts: readonly string[];
  fetchImpl?: FetchLike;
  lookupFn?: LookupFn;
}): Promise<void> {
  const parsed = assertAllowedKakaoCallbackUrl(params.callbackUrl, params.allowedHosts);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let guarded: Awaited<ReturnType<typeof fetchWithSsrFGuard>> | undefined;
  try {
    guarded = await Promise.race([
      fetchWithSsrFGuard({
        url: parsed.toString(),
        init: {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(params.response),
        },
        signal: controller.signal,
        timeoutMs: params.timeoutMs,
        maxRedirects: 0,
        policy: buildHostnameAllowlistPolicyFromSuffixAllowlist(params.allowedHosts),
        auditContext: "kakao-callback",
        ...(params.fetchImpl
          ? {
              fetchImpl: params.fetchImpl as unknown as NonNullable<
                Parameters<typeof fetchWithSsrFGuard>[0]["fetchImpl"]
              >,
            }
          : {}),
        ...(params.lookupFn ? { lookupFn: params.lookupFn } : {}),
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("Kakao callback POST timed out"));
        }, params.timeoutMs);
      }),
    ]);
    if (!guarded.response.ok) {
      throw new Error(`callback failed with status ${guarded.response.status}`);
    }
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    await guarded?.release();
  }
}

export function createKakaoSkillHttpHandler(params: {
  account: ResolvedKakaoAccount;
  dispatchTurn: KakaoTurnDispatcher;
  env?: NodeJS.ProcessEnv;
  pairingStore?: KakaoPairingStore;
  continuationStore?: KakaoContinuationStore;
  debugCapturePath?: string;
  fetchImpl?: FetchLike;
  callbackLookupFn?: LookupFn;
  onCallbackFailure?: (error: unknown) => void;
}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const env = params.env ?? process.env;
  const pairingStore = params.pairingStore ?? defaultPairingStore;
  const continuationStore = params.continuationStore ?? defaultContinuationStore;
  return async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === params.account.healthPath) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendText(res, 405, "Method Not Allowed");
        return;
      }
      if (req.method === "HEAD") {
        res.statusCode = 204;
        res.end();
        return;
      }
      sendJson(res, 200, {
        ok: true,
        channel: "kakao",
        adapter: params.account.config.adapter,
      });
      return;
    }

    if (req.method !== "POST") {
      res.statusCode = 405;
      res.setHeader("Allow", "POST");
      sendJson(res, 405, { error: "Method Not Allowed" });
      return;
    }
    const skillBasePath = params.account.skillPath.replace(/\/+$/u, "");
    if (path !== skillBasePath && !path.startsWith(`${skillBasePath}/`)) {
      sendJson(res, 404, { error: "Not Found" });
      return;
    }
    if (!isAuthorizedSkillRequest(req, env, params.account.skillPath)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    const payload = await readJsonPayload(req);
    if (!payload) {
      sendJson(res, 400, { error: "Invalid Kakao SkillPayload JSON" });
      return;
    }

    const result = await processKakaoSkillPayload({
      payload,
      account: params.account,
      dispatchTurn: params.dispatchTurn,
      env,
      pairingStore,
      continuationStore,
      debugCapturePath: params.debugCapturePath,
    });
    if (result.silent) {
      res.statusCode = 204;
      res.end();
      return;
    }
    sendJson(res, 200, result.response ?? buildKakaoSkillResponse({ text: "응답 없음." }));

    if (result.shouldUseCallback && result.callbackUrl && result.invocation) {
      void (async () => {
        const startedAt = Date.now();
        const overallDeadlineMs = Math.min(
          params.account.config.callbackOverallDeadlineMs,
          KAKAO_CALLBACK_OVERALL_DEADLINE_MAX_MS,
        );
        const turnTimeoutMs = Math.min(
          params.account.config.callbackTurnTimeoutMs,
          KAKAO_CALLBACK_TURN_TIMEOUT_MAX_MS,
          overallDeadlineMs,
        );
        try {
          const text = normalizeTurnTexts(
            await withAbortableTimeout(
              (abortSignal) =>
                params.dispatchTurn({
                  invocation: result.invocation!,
                  event: result.invocation!.event,
                  sessionKey: result.invocation!.sessionKey,
                  abortSignal,
                }),
              turnTimeoutMs,
              "Kakao callback dispatch timed out",
            ),
          );
          const elapsedMs = Date.now() - startedAt;
          const remainingMs = overallDeadlineMs - elapsedMs;
          if (remainingMs <= 0) {
            throw new Error("Kakao callback overall deadline exceeded");
          }
          await postKakaoCallback({
            callbackUrl: result.callbackUrl!,
            response: buildKakaoSkillResponse({
              text,
              textChunkLimit: params.account.config.textChunkLimit,
              continuation: {
                store: continuationStore,
                sessionKey: result.invocation!.sessionKey,
                blockId: params.account.config.continuationBlockId?.trim() || undefined,
                nowMs: Date.now(),
              },
            }),
            timeoutMs: Math.min(
              params.account.config.callbackPostTimeoutMs,
              KAKAO_CALLBACK_POST_TIMEOUT_MAX_MS,
              remainingMs,
            ),
            allowedHosts: params.account.config.callbackAllowedHosts ?? [],
            fetchImpl: params.fetchImpl,
            lookupFn: params.callbackLookupFn,
          });
        } catch (error) {
          params.onCallbackFailure?.(new Error(redactKakaoOperationalError(error)));
        }
      })();
    }
  };
}

const defaultPairingStore = createLocalKakaoPairingStore();
const defaultContinuationStore = createMemoryKakaoContinuationStore();
