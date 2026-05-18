import { createChatChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { getChatChannelMeta } from "openclaw/plugin-sdk/channel-plugin-common";
import {
  listKakaoAccountIds,
  resolveDefaultKakaoAccountId,
  resolveKakaoAccount,
} from "./accounts.js";
import { KakaoChannelConfigSchema } from "./config-schema.js";
import { startKakaoGatewayAccount } from "./gateway.js";
import { kakaoStatus } from "./status.js";
import { KAKAO_CHANNEL_ID, type CoreConfig, type ResolvedKakaoAccount } from "./types.js";
import type { ChannelPlugin } from "../runtime-api.js";

const meta = {
  ...getChatChannelMeta(KAKAO_CHANNEL_ID),
  label: "Kakao",
  selectionLabel: "KakaoTalk (Chatbot Skill)",
  detailLabel: "Kakao Chatbot Skill",
  docsPath: "/channels/kakao",
  docsLabel: "kakao",
  blurb: "KakaoTalk official chatbot skill ingress.",
  quickstartAllowFrom: true,
};

export const kakaoPlugin: ChannelPlugin<ResolvedKakaoAccount> = createChatChannelPlugin({
  base: {
    id: KAKAO_CHANNEL_ID,
    meta,
    capabilities: {
      chatTypes: ["direct", "group"],
      reactions: false,
      threads: false,
      media: false,
      nativeCommands: true,
      blockStreaming: true,
    },
    reload: { configPrefixes: ["channels.kakao"] },
    configSchema: KakaoChannelConfigSchema,
    config: {
      listAccountIds: (cfg) => listKakaoAccountIds(cfg as CoreConfig),
      resolveAccount: (cfg, accountId) =>
        resolveKakaoAccount({ cfg: cfg as CoreConfig, accountId, env: process.env }),
      defaultAccountId: (cfg) => resolveDefaultKakaoAccountId(cfg as CoreConfig),
      isConfigured: (account) => account.configured,
      resolveAllowFrom: ({ cfg, accountId }) =>
        resolveKakaoAccount({ cfg: cfg as CoreConfig, accountId, env: process.env }).config
          .allowFrom,
    },
    messaging: {
      normalizeTarget: (target) => target.trim().replace(/^kakao:/iu, ""),
      targetResolver: {
        looksLikeId: (raw) => /^kakao:/iu.test(raw.trim()) || raw.trim().length > 0,
        hint: "<kakao user/group opaque id>",
      },
    },
    status: kakaoStatus,
    gateway: {
      startAccount: startKakaoGatewayAccount,
    },
    agentPrompt: {
      messageToolHints: () => [
        "",
        "### Kakao Skill Response Limits",
        "Kakao simpleText replies are capped at 1000 chars each. Keep Kakao answers short and conclusion-first.",
        "Never echo token, secret, cookie, session, webhook, callbackUrl, or raw user identifiers.",
      ],
    },
  },
});
