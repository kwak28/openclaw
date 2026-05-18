import {
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "../runtime-api.js";
import { DEFAULT_ACCOUNT_ID } from "./accounts.js";
import type { ResolvedKakaoAccount } from "./types.js";

export const kakaoStatus = createComputedAccountStatusAdapter<ResolvedKakaoAccount>({
  defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID, {
    mode: "skill-webhook",
  }),
  buildChannelSummary: ({ snapshot }) => ({
    mode: snapshot.mode ?? "skill-webhook",
    skillPath: snapshot.webhookPath ?? "/channels/kakao/skill",
  }),
  resolveAccountSnapshot: ({ account }) => ({
    accountId: account.accountId,
    name: account.name,
    enabled: account.enabled,
    configured: account.configured,
    extra: {
      mode: "skill-webhook",
      adapter: account.config.adapter,
      webhookPath: account.skillPath,
      healthPath: account.healthPath,
      agentId: account.agentId,
      callback: account.config.capabilities?.callback ?? "optional",
      callbackTurnTimeoutMs: account.config.callbackTurnTimeoutMs,
      callbackPostTimeoutMs: account.config.callbackPostTimeoutMs,
      callbackOverallDeadlineMs: account.config.callbackOverallDeadlineMs,
      nonMentionBehavior: account.config.nonMentionBehavior,
      continuationQuickReply: account.config.continuationBlockId ? "block" : "message",
    },
  }),
});
