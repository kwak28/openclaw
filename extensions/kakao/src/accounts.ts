import { createAccountListHelpers } from "openclaw/plugin-sdk/account-helpers";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { resolveMergedAccountConfig } from "openclaw/plugin-sdk/account-resolution";
import { normalizeOptionalString } from "openclaw/plugin-sdk/text-runtime";
import {
  DEFAULT_KAKAO_AGENT_ID,
  DEFAULT_KAKAO_HEALTH_PATH,
  DEFAULT_KAKAO_SKILL_PATH,
  KAKAO_ADAPTER_ID,
  type CoreConfig,
  type KakaoConfig,
  type ResolvedKakaoAccount,
} from "./types.js";

const DEFAULT_HISTORY_LIMIT = 30;
const DEFAULT_DM_HISTORY_LIMIT = 50;
const DEFAULT_TEXT_CHUNK_LIMIT = 1000;
const DEFAULT_SYNC_TIMEOUT_MS = 4_500;
const DEFAULT_CALLBACK_TURN_TIMEOUT_MS = 50_000;
const DEFAULT_CALLBACK_POST_TIMEOUT_MS = 5_000;
const DEFAULT_CALLBACK_OVERALL_DEADLINE_MS = 55_000;
const DEFAULT_NON_MENTION_BEHAVIOR = "silent" as const;

const {
  listAccountIds: listKakaoAccountIds,
  resolveDefaultAccountId: resolveDefaultKakaoAccountId,
} = createAccountListHelpers("kakao", { normalizeAccountId });

export { DEFAULT_ACCOUNT_ID, listKakaoAccountIds, resolveDefaultKakaoAccountId };

function isKakaoProductionEnv(env: NodeJS.ProcessEnv | undefined): boolean {
  return (
    env?.KAKAO_PRODUCTION === "1" ||
    env?.KAKAO_ENV === "production" ||
    env?.NODE_ENV === "production"
  );
}

function capPositive(value: number | undefined, fallback: number, cap: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(value, cap);
}

function normalizeCallbackAllowedHosts(values: string[] | undefined): string[] {
  const hosts = new Set<string>();
  for (const entry of values ?? []) {
    const host = entry.trim().toLowerCase().replace(/\.+$/u, "");
    if (!host) {
      continue;
    }
    if (
      host === "*" ||
      host.includes("://") ||
      host.includes("/") ||
      host.includes("@") ||
      host.includes(":") ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(host) ||
      host.includes("..")
    ) {
      throw new Error("Kakao callbackAllowedHosts entries must be DNS hostnames or IPv4 addresses");
    }
    hosts.add(host);
  }
  return [...hosts];
}

function resolveMergedKakaoAccountConfig(cfg: CoreConfig, accountId: string): KakaoConfig {
  const accounts = cfg.channels?.kakao?.accounts
    ? Object.fromEntries(
        Object.entries(cfg.channels.kakao.accounts).filter(
          (entry): entry is [string, KakaoConfig] => Boolean(entry[1]),
        ),
      )
    : undefined;
  return resolveMergedAccountConfig<KakaoConfig>({
    channelConfig: cfg.channels?.kakao,
    accounts,
    accountId,
    omitKeys: ["defaultAccount"],
    normalizeAccountId,
  });
}

export function resolveKakaoAccount(params: {
  cfg: CoreConfig;
  accountId?: string | null;
  env?: NodeJS.ProcessEnv;
}): ResolvedKakaoAccount {
  const accountId = normalizeAccountId(params.accountId);
  const merged = resolveMergedKakaoAccountConfig(params.cfg, accountId);
  const baseEnabled = params.cfg.channels?.kakao?.enabled !== false;
  const enabled = baseEnabled && merged.enabled !== false;
  const channelId = params.env?.KAKAO_CHANNEL_ID?.trim() || undefined;
  const production = isKakaoProductionEnv(params.env);
  const groups =
    merged.groups && Object.keys(merged.groups).length > 0
      ? merged.groups
      : {
          "*": {
            requireMention: true,
            mentionAliases: ["@dc-chat", "클로야", "/ask", "/질문", "/분석", "/요약"],
          },
        };

  return {
    accountId,
    enabled,
    configured: enabled,
    name: normalizeOptionalString(merged.name),
    agentId: merged.agentId?.trim() || DEFAULT_KAKAO_AGENT_ID,
    channelId,
    skillPath: merged.skillPath?.trim() || DEFAULT_KAKAO_SKILL_PATH,
    healthPath: merged.healthPath?.trim() || DEFAULT_KAKAO_HEALTH_PATH,
    config: {
      ...merged,
      adapter: KAKAO_ADAPTER_ID,
      dmPolicy: merged.dmPolicy ?? "pairing",
      groupPolicy: merged.groupPolicy ?? "allowlist",
      groupAllowFrom: merged.groupAllowFrom ?? [],
      groups,
      historyLimit: merged.historyLimit ?? DEFAULT_HISTORY_LIMIT,
      dmHistoryLimit: merged.dmHistoryLimit ?? DEFAULT_DM_HISTORY_LIMIT,
      textChunkLimit: Math.min(merged.textChunkLimit ?? DEFAULT_TEXT_CHUNK_LIMIT, 1000),
      skillPath: merged.skillPath?.trim() || DEFAULT_KAKAO_SKILL_PATH,
      healthPath: merged.healthPath?.trim() || DEFAULT_KAKAO_HEALTH_PATH,
      syncTimeoutMs: Math.min(
        merged.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS,
        DEFAULT_SYNC_TIMEOUT_MS,
      ),
      callbackTimeoutMs: capPositive(
        merged.callbackTimeoutMs,
        DEFAULT_CALLBACK_OVERALL_DEADLINE_MS,
        DEFAULT_CALLBACK_OVERALL_DEADLINE_MS,
      ),
      callbackTurnTimeoutMs: capPositive(
        merged.callbackTurnTimeoutMs,
        DEFAULT_CALLBACK_TURN_TIMEOUT_MS,
        DEFAULT_CALLBACK_TURN_TIMEOUT_MS,
      ),
      callbackPostTimeoutMs: capPositive(
        merged.callbackPostTimeoutMs,
        DEFAULT_CALLBACK_POST_TIMEOUT_MS,
        DEFAULT_CALLBACK_POST_TIMEOUT_MS,
      ),
      callbackOverallDeadlineMs: capPositive(
        merged.callbackOverallDeadlineMs,
        DEFAULT_CALLBACK_OVERALL_DEADLINE_MS,
        DEFAULT_CALLBACK_OVERALL_DEADLINE_MS,
      ),
      callbackAllowedHosts: normalizeCallbackAllowedHosts(merged.callbackAllowedHosts),
      nonMentionBehavior:
        merged.nonMentionBehavior ?? (production ? "reject-message" : DEFAULT_NON_MENTION_BEHAVIOR),
      capabilities: {
        simpleText: true,
        quickReplies: true,
        callback: "optional",
        ...merged.capabilities,
      },
      security: {
        redactPayloadLogs: true,
        hashExternalUserIds: true,
        denySecretEcho: true,
        ...merged.security,
      },
    },
  };
}
