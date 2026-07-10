import { waitForAbortSignal } from "openclaw/plugin-sdk/runtime-env";
import { registerPluginHttpRoute } from "openclaw/plugin-sdk/webhook-ingress";
import { dispatchInboundReplyWithBase } from "../runtime-api.js";
import type { ChannelGatewayContext } from "../runtime-api.js";
import { getKakaoRuntime } from "./runtime.js";
import type { CoreConfig, ResolvedKakaoAccount } from "./types.js";
import {
  assertKakaoProductionSecurity,
  createKakaoSkillHttpHandler,
  redactKakaoOperationalError,
  type KakaoTurnDispatcher,
} from "./webhook.js";

const runtimeState = new Map<string, KakaoRuntimeState>();

type KakaoRuntimeState = {
  accountId: string;
  running: boolean;
  mode: "skill-webhook";
  skillPath: string;
  healthPath: string;
  lastStartAt: number | null;
  lastStopAt: number | null;
  lastError: string | null;
  lastInboundAt?: number | null;
  lastOutboundAt?: number | null;
};

function recordRuntimeState(
  account: ResolvedKakaoAccount,
  state: Partial<KakaoRuntimeState>,
): void {
  const existing = runtimeState.get(account.accountId) ?? {
    accountId: account.accountId,
    running: false,
    mode: "skill-webhook" as const,
    skillPath: account.skillPath,
    healthPath: account.healthPath,
    lastStartAt: null,
    lastStopAt: null,
    lastError: null,
  };
  runtimeState.set(account.accountId, { ...existing, ...state });
}

export function getKakaoRuntimeState(accountId: string) {
  return runtimeState.get(accountId);
}

export function clearKakaoRuntimeStateForTests() {
  runtimeState.clear();
}

function createOpenClawKakaoTurnDispatcher(params: {
  ctx: ChannelGatewayContext<ResolvedKakaoAccount>;
  account: ResolvedKakaoAccount;
}): KakaoTurnDispatcher {
  return async ({ invocation, event, sessionKey, abortSignal }) => {
    if (abortSignal?.aborted) {
      throw new Error("kakao dispatch aborted before start");
    }
    const runtime = getKakaoRuntime();
    const cfg = params.ctx.cfg as CoreConfig;
    const agentId = params.account.agentId;
    const storePath = runtime.channel.session.resolveStorePath(cfg.session?.store, {
      agentId,
    });
    const previousTimestamp = runtime.channel.session.readSessionUpdatedAt({
      storePath,
      sessionKey,
    });
    const body = runtime.channel.reply.formatAgentEnvelope({
      channel: "Kakao",
      from: `kakao:user:${invocation.userIdHash}`,
      timestamp: event.timestamp,
      previousTimestamp,
      envelope: runtime.channel.reply.resolveEnvelopeFormatOptions(params.ctx.cfg),
      body: event.text,
    });
    const ctxPayload = runtime.channel.reply.finalizeInboundContext({
      Body: body,
      BodyForAgent: event.text,
      RawBody: event.text,
      CommandBody: event.text,
      From: `kakao:user:${invocation.userIdHash}`,
      To: invocation.groupIdHash
        ? `kakao:group:${invocation.groupIdHash}`
        : `kakao:invocation:${invocation.botIdRaw ?? "unknown-bot"}`,
      SessionKey: sessionKey,
      AccountId: params.account.accountId,
      ChatType: invocation.groupIdHash ? "group" : "direct",
      ConversationLabel: invocation.groupIdHash
        ? `Kakao group ${invocation.groupIdHash}`
        : `Kakao user ${invocation.userIdHash}`,
      GroupSubject: invocation.groupIdHash ? `Kakao group ${invocation.groupIdHash}` : undefined,
      GroupChannel: invocation.groupIdHash,
      NativeChannelId: invocation.groupIdHash,
      SenderId: invocation.userIdHash,
      Provider: "kakao",
      Surface: "kakao-chatbot-skill",
      MessageSid: event.rawRef.payloadDigest,
      MessageSidFull: event.rawRef.payloadDigest,
      Timestamp: event.timestamp,
      OriginatingChannel: "kakao",
      OriginatingTo: sessionKey,
      CommandAuthorized: true,
      KakaoEvent: event,
      KakaoRawRef: event.rawRef,
    });
    const replies: string[] = [];
    recordRuntimeState(params.account, { lastInboundAt: Date.now() });
    await dispatchInboundReplyWithBase({
      cfg: params.ctx.cfg,
      channel: "kakao",
      accountId: params.account.accountId,
      route: {
        agentId,
        sessionKey,
      },
      storePath,
      ctxPayload,
      core: runtime,
      deliver: async (payload) => {
        const text =
          payload && typeof payload === "object" && "text" in payload
            ? ((payload as { text?: string }).text ?? "")
            : "";
        if (text.trim()) {
          replies.push(text.trim());
        }
        recordRuntimeState(params.account, { lastOutboundAt: Date.now() });
      },
      onRecordError: (error) => {
        throw error instanceof Error
          ? error
          : new Error(`kakao session record failed: ${String(error)}`);
      },
      onDispatchError: (error, info) => {
        throw error instanceof Error
          ? error
          : new Error(`kakao ${info.kind} dispatch failed: ${String(error)}`);
      },
    });
    return replies.length > 0 ? replies : "응답 없음.";
  };
}

export async function startKakaoGatewayAccount(ctx: ChannelGatewayContext<ResolvedKakaoAccount>) {
  const account = ctx.account;
  if (!account.enabled) {
    throw new Error(`Kakao channel is disabled for account "${account.accountId}"`);
  }
  assertKakaoProductionSecurity(process.env, account.config);
  const dispatchTurn = createOpenClawKakaoTurnDispatcher({ ctx, account });
  const handler = createKakaoSkillHttpHandler({
    account,
    dispatchTurn,
    onCallbackFailure: (error) => {
      recordRuntimeState(account, {
        lastError: `callback failed: ${redactKakaoOperationalError(error)}`,
      });
    },
  });
  const unregisterSkill = registerPluginHttpRoute({
    path: account.skillPath,
    match: "prefix",
    auth: "plugin",
    replaceExisting: true,
    pluginId: "kakao",
    accountId: account.accountId,
    handler,
  });
  const unregisterHealth = registerPluginHttpRoute({
    path: account.healthPath,
    auth: "plugin",
    replaceExisting: true,
    pluginId: "kakao",
    accountId: account.accountId,
    handler,
  });

  recordRuntimeState(account, {
    running: true,
    lastStartAt: Date.now(),
    lastStopAt: null,
    lastError: null,
  });
  ctx.setStatus({
    accountId: account.accountId,
    running: true,
    configured: account.configured,
    enabled: account.enabled,
    mode: "skill-webhook",
    webhookPath: account.skillPath,
  });

  let stopped = false;
  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    unregisterSkill();
    unregisterHealth();
    recordRuntimeState(account, {
      running: false,
      lastStopAt: Date.now(),
    });
    ctx.setStatus({
      accountId: account.accountId,
      running: false,
    });
  };

  if (ctx.abortSignal.aborted) {
    stop();
    return;
  }
  try {
    await waitForAbortSignal(ctx.abortSignal);
  } finally {
    stop();
  }
}
