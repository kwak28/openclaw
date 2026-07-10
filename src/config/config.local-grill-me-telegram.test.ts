import { readFileSync } from "node:fs";
import JSON5 from "json5";
import { describe, expect, it } from "vitest";
import {
  resolveAgentEffectiveModelPrimary,
  resolveAgentModelFallbacksOverride,
} from "../agents/agent-scope.js";
import { createOpenClawCodingTools } from "../agents/pi-tools.js";
import { GRILL_ME_CHAT_MODE, buildGrillMePromptHint } from "../auto-reply/grill-me-core.js";
import {
  resolveChannelPreviewStreamMode,
  resolveChannelStreamingBlockEnabled,
} from "../plugin-sdk/channel-streaming.js";
import { resolveAgentRoute } from "../routing/resolve-route.js";
import type { OpenClawConfig } from "./config.js";
import { OpenClawSchema } from "./zod-schema.js";

const scaffoldUrl = new URL(
  "../../docs/channels/examples/local-grill-me-telegram.openclaw.json5",
  import.meta.url,
);
const localGrillModelId = "ollama/openclaw-qwen35b-hauhaucs-aggressive:latest";
const localGrillOllamaModelId = "openclaw-qwen35b-hauhaucs-aggressive:latest";

function loadScaffold() {
  return JSON5.parse(readFileSync(scaffoldUrl, "utf8"));
}

describe("local grill-me Telegram scaffold", () => {
  it("validates as activation-ready local-only routing config", () => {
    const parsed = loadScaffold();
    const res = OpenClawSchema.safeParse(parsed);

    expect(res.success).toBe(true);
    if (!res.success) {
      return;
    }

    const cfg = res.data as OpenClawConfig;
    const localProvider = cfg.models?.providers?.ollama;
    expect(cfg.gateway?.mode).toBe("local");
    expect(cfg.agents?.defaults).toMatchObject({
      envelopeTimestamp: "off",
      envelopeElapsed: "off",
    });
    expect(cfg.models?.mode).toBe("replace");
    expect(Object.keys(cfg.models?.providers ?? {})).toEqual(["ollama"]);
    expect(localProvider).toMatchObject({
      baseUrl: "http://127.0.0.1:11434",
      apiKey: "ollama-local",
      api: "ollama",
    });
    expect(localProvider?.models).toEqual([
      expect.objectContaining({
        id: localGrillOllamaModelId,
        input: ["text"],
        contextWindow: 262144,
        contextTokens: 32768,
        maxTokens: 1024,
      }),
    ]);
    expect(cfg.agents?.list).toContainEqual(
      expect.objectContaining({
        id: "local-grill-me",
        skills: [],
        tools: { deny: ["*"] },
        thinkingDefault: "off",
        model: {
          primary: localGrillModelId,
          fallbacks: [],
        },
      }),
    );
    expect(resolveAgentEffectiveModelPrimary(cfg, "local-grill-me")).toBe(localGrillModelId);
    expect(resolveAgentModelFallbacksOverride(cfg, "local-grill-me")).toEqual([]);
    const localTelegramAccount = cfg.channels?.telegram?.accounts?.["openclaw-grill-local"];
    expect(localTelegramAccount).toMatchObject({
      enabled: true,
      commands: { native: true },
      streaming: {
        mode: "off",
        block: { enabled: false },
      },
      dmPolicy: "pairing",
      groupPolicy: "disabled",
      botToken: {
        source: "env",
        provider: "default",
        id: "OPENCLAW_GRILL_LOCAL_TELEGRAM_BOT_TOKEN",
      },
    });
    expect(resolveChannelPreviewStreamMode(localTelegramAccount, "partial")).toBe("off");
    expect(resolveChannelStreamingBlockEnabled(localTelegramAccount)).toBe(false);
    expect(cfg.bindings).toEqual([
      expect.objectContaining({
        type: "route",
        agentId: "local-grill-me",
        match: { channel: "telegram", accountId: "openclaw-grill-local" },
      }),
    ]);

    const route = resolveAgentRoute({
      cfg,
      channel: "telegram",
      accountId: "openclaw-grill-local",
      peer: { kind: "direct", id: "123456789" },
    });
    expect(route).toMatchObject({
      agentId: "local-grill-me",
      accountId: "openclaw-grill-local",
      matchedBy: "binding.account",
    });

    const localTools = createOpenClawCodingTools({
      config: cfg,
      sessionKey: "agent:local-grill-me:telegram:direct:123456789",
      modelProvider: "ollama",
      modelId: localGrillOllamaModelId,
    });
    expect(localTools.map((tool) => tool.name)).toEqual([]);
  });

  it("uses the shared grill-me prompt core", () => {
    const prompt = buildGrillMePromptHint(GRILL_ME_CHAT_MODE);

    expect(prompt).toContain("interview loop");
    expect(prompt).toContain("ask exactly one focused question");
    expect(prompt).toContain("Keep the whole reply compact");
    expect(prompt).toContain("Do not quote, copy, or imitate channel envelope metadata");
    expect(prompt).toContain("If the user writes Korean, respond in Korean.");
  });
});
