export const KAKAO_CHANNEL_ID = "kakao" as const;
export const KAKAO_ADAPTER_ID = "kakao-chatbot-skill" as const;
export const DEFAULT_KAKAO_AGENT_ID = "dc-chat" as const;
export const DEFAULT_KAKAO_SKILL_PATH = "/channels/kakao/skill" as const;
export const DEFAULT_KAKAO_HEALTH_PATH = "/channels/kakao/healthz" as const;

export type KakaoCallbackMode = "disabled" | "optional" | "enabled";
export type KakaoDmPolicy = "open" | "allowlist" | "pairing" | "disabled";
export type KakaoGroupPolicy = "open" | "allowlist" | "disabled";
export type KakaoNonMentionBehavior = "silent" | "reject-message";

export type KakaoGroupConfig = {
  enabled?: boolean;
  allowFrom?: Array<string | number>;
  requireMention?: boolean;
  mentionAliases?: string[];
};

export type KakaoConfig = {
  enabled?: boolean;
  adapter?: typeof KAKAO_ADAPTER_ID;
  name?: string;
  agentId?: string;
  allowFrom?: Array<string | number>;
  dmPolicy?: KakaoDmPolicy;
  groupPolicy?: KakaoGroupPolicy;
  groupAllowFrom?: Array<string | number>;
  groupAllowlistVerified?: boolean;
  groupAllowFromRequired?: boolean;
  allowWildcardAllowlistInProduction?: boolean;
  nonMentionBehavior?: KakaoNonMentionBehavior;
  continuationBlockId?: string;
  groups?: Record<string, KakaoGroupConfig | undefined>;
  historyLimit?: number;
  dmHistoryLimit?: number;
  textChunkLimit?: number;
  pairingCodes?: string[];
  skillPath?: string;
  healthPath?: string;
  syncTimeoutMs?: number;
  callbackTimeoutMs?: number;
  callbackTurnTimeoutMs?: number;
  callbackPostTimeoutMs?: number;
  callbackOverallDeadlineMs?: number;
  callbackAllowedHosts?: string[];
  capabilities?: {
    simpleText?: boolean;
    quickReplies?: boolean;
    callback?: KakaoCallbackMode;
  };
  security?: {
    redactPayloadLogs?: boolean;
    hashExternalUserIds?: boolean;
    denySecretEcho?: boolean;
  };
  accounts?: Record<string, KakaoConfig | undefined>;
  defaultAccount?: string;
};

export type CoreConfig = {
  channels?: {
    kakao?: KakaoConfig;
    [key: string]: unknown;
  };
  session?: {
    store?: string;
  };
};

export type ResolvedKakaoAccount = {
  accountId: string;
  enabled: boolean;
  configured: boolean;
  name?: string;
  agentId: string;
  channelId?: string;
  skillPath: string;
  healthPath: string;
  config: Required<
    Pick<
      KakaoConfig,
      | "adapter"
      | "dmPolicy"
      | "groupPolicy"
      | "groupAllowFrom"
      | "groups"
      | "historyLimit"
      | "dmHistoryLimit"
      | "textChunkLimit"
      | "skillPath"
      | "healthPath"
      | "syncTimeoutMs"
      | "callbackTimeoutMs"
      | "callbackTurnTimeoutMs"
      | "callbackPostTimeoutMs"
      | "callbackOverallDeadlineMs"
      | "nonMentionBehavior"
    >
  > &
    KakaoConfig;
};

export type KakaoSkillPayload = Record<string, unknown>;

export type KakaoNormalizedEvent = {
  platform: "kakao";
  channel: typeof KAKAO_ADAPTER_ID;
  source: "kakao";
  text: string;
  sender: {
    idHash: string;
    type?: string;
    isFriend?: boolean;
  };
  room?: {
    idHash: string;
    kind: "group" | "room" | "chatroom" | "conversation";
  };
  mentioned: boolean;
  command?: string;
  timestamp: number;
  rawRef: KakaoRawRef;
};

export type KakaoRawRef = {
  payloadDigest: string;
  groupIdPresent: boolean;
  callbackUrlPresent: boolean;
  redactedKeys: string[];
  groupIdCandidates?: Array<{
    path: string;
    present: boolean;
  }>;
};

export type KakaoInvocation = {
  payload: KakaoSkillPayload;
  event: KakaoNormalizedEvent;
  utterance: string;
  text: string;
  command?: string;
  mentioned: boolean;
  explicitInvocation: boolean;
  requireMention: boolean;
  sessionKey: string;
  userIdRaw?: string;
  userIdHash: string;
  appUserIdRaw?: string;
  plusfriendUserKeyRaw?: string;
  groupIdRaw?: string;
  groupIdHash?: string;
  botIdRaw?: string;
  botName?: string;
  callbackUrl?: string;
  actionName?: string;
  flowTriggerType?: string;
  timezone?: string;
};

export type KakaoAccessDecision =
  | { ok: true; paired?: boolean; via: "allowlist" | "group" | "open" | "pairing" }
  | {
      ok: false;
      reason:
        | "allowlist"
        | "disabled"
        | "pairing-required"
        | "pairing-invalid"
        | "pairing-unavailable"
        | "group-allowlist"
        | "group-unverified";
    };

export type KakaoSkillSimpleTextOutput = {
  simpleText: {
    text: string;
  };
};

export type KakaoSkillMessageQuickReply = {
  label: string;
  action: "message";
  messageText: string;
};

export type KakaoSkillBlockQuickReply = {
  label: string;
  action: "block";
  blockId: string;
};

export type KakaoSkillQuickReply = KakaoSkillMessageQuickReply | KakaoSkillBlockQuickReply;

export type KakaoSkillResponse = {
  version: "2.0";
  useCallback?: true;
  template?: {
    outputs: KakaoSkillSimpleTextOutput[];
    quickReplies?: KakaoSkillQuickReply[];
  };
};
