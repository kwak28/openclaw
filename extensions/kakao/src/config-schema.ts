import { buildChannelConfigSchema } from "openclaw/plugin-sdk/channel-config-schema";
import { z } from "openclaw/plugin-sdk/zod";
import { KAKAO_ADAPTER_ID } from "./types.js";

const DmPolicySchema = z.enum(["open", "allowlist", "pairing", "disabled"]);
const GroupPolicySchema = z.enum(["open", "allowlist", "disabled"]);
const CallbackModeSchema = z.enum(["disabled", "optional", "enabled"]);
const NonMentionBehaviorSchema = z.enum(["silent", "reject-message"]);

const KakaoGroupConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    requireMention: z.boolean().optional(),
    mentionAliases: z.array(z.string()).optional(),
  })
  .strict();

const KakaoCapabilitiesSchema = z
  .object({
    simpleText: z.boolean().optional(),
    quickReplies: z.boolean().optional(),
    callback: CallbackModeSchema.optional(),
  })
  .strict();

const KakaoSecuritySchema = z
  .object({
    redactPayloadLogs: z.boolean().optional(),
    hashExternalUserIds: z.boolean().optional(),
    denySecretEcho: z.boolean().optional(),
  })
  .strict();

const KakaoCommonConfigSchema = z.object({
  enabled: z.boolean().optional(),
  adapter: z.literal(KAKAO_ADAPTER_ID).optional(),
  name: z.string().optional(),
  agentId: z.string().optional(),
  allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
  dmPolicy: DmPolicySchema.optional().default("pairing"),
  groupPolicy: GroupPolicySchema.optional().default("allowlist"),
  groupAllowFrom: z.array(z.union([z.string(), z.number()])).optional(),
  groupAllowlistVerified: z.boolean().optional(),
  groupAllowFromRequired: z.boolean().optional(),
  allowWildcardAllowlistInProduction: z.boolean().optional(),
  nonMentionBehavior: NonMentionBehaviorSchema.optional().default("silent"),
  continuationBlockId: z.string().optional(),
  groups: z.record(z.string(), KakaoGroupConfigSchema.optional()).optional(),
  historyLimit: z.number().int().nonnegative().optional(),
  dmHistoryLimit: z.number().int().nonnegative().optional(),
  textChunkLimit: z.number().int().positive().max(1000).optional(),
  pairingCodes: z.array(z.string()).optional(),
  skillPath: z.string().optional(),
  healthPath: z.string().optional(),
  syncTimeoutMs: z.number().positive().optional(),
  callbackTimeoutMs: z.number().positive().optional(),
  callbackTurnTimeoutMs: z.number().positive().max(50_000).optional(),
  callbackPostTimeoutMs: z.number().positive().max(5_000).optional(),
  callbackOverallDeadlineMs: z.number().positive().max(55_000).optional(),
  callbackAllowedHosts: z.array(z.string()).optional(),
  capabilities: KakaoCapabilitiesSchema.optional(),
  security: KakaoSecuritySchema.optional(),
});

const KakaoAccountConfigSchema = KakaoCommonConfigSchema.strict();

export const KakaoConfigSchema = KakaoCommonConfigSchema.extend({
  accounts: z.record(z.string(), KakaoAccountConfigSchema.optional()).optional(),
  defaultAccount: z.string().optional(),
}).strict();

export const KakaoChannelConfigSchema = buildChannelConfigSchema(KakaoConfigSchema);
export type KakaoConfigSchemaType = z.infer<typeof KakaoConfigSchema>;
