import crypto from "node:crypto";
import { definePluginEntry, type OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  buildGrillMePromptHint,
  normalizeGrillMeAssistantReplyText,
  resolveGrillMeFallbackQuestion,
} from "./grill-me.js";

const STATE_NAMESPACE = "session-mode";
const MAX_SESSION_ENTRIES = 10_000;
const RUN_FALLBACK_TTL_MS = 5 * 60_000;
const MAX_RUN_FALLBACKS = 512;
const FINAL_ENFORCEMENT_PRIORITY = -1000;

type GrillMeSessionState = {
  enabled: true;
  updatedAt: number;
};

type RunFallback = {
  question: string;
  createdAt: number;
};

function sessionStateKey(sessionKey: string): string {
  return crypto.createHash("sha256").update(sessionKey, "utf8").digest("hex");
}

function hasMedia(payload: { mediaUrl?: string; mediaUrls?: string[] }): boolean {
  return Boolean(payload.mediaUrl?.trim() || payload.mediaUrls?.some((url) => url.trim()));
}

function isOperationalNotice(payload: {
  isError?: boolean;
  isStatusNotice?: boolean;
  isFallbackNotice?: boolean;
  isCompactionNotice?: boolean;
}): boolean {
  return (
    payload.isError === true ||
    payload.isStatusNotice === true ||
    payload.isFallbackNotice === true ||
    payload.isCompactionNotice === true
  );
}

export default definePluginEntry({
  id: "grill-me",
  name: "Grill Me",
  description: "Runs a session-scoped one-question interview loop with final-output guardrails.",
  register(api: OpenClawPluginApi) {
    const store = api.runtime.state.openKeyedStore<GrillMeSessionState>({
      namespace: STATE_NAMESPACE,
      maxEntries: MAX_SESSION_ENTRIES,
    });
    const enabledCache = new Set<string>();
    const runFallbacks = new Map<string, RunFallback>();

    const isEnabled = async (sessionKey: string): Promise<boolean> => {
      const key = sessionStateKey(sessionKey);
      try {
        const enabled = (await store.lookup(key))?.enabled === true;
        if (enabled) {
          enabledCache.add(key);
        } else {
          enabledCache.delete(key);
        }
        return enabled;
      } catch (error) {
        api.logger.warn?.(
          `grill-me: failed to read session mode (${error instanceof Error ? error.message : String(error)})`,
        );
        return enabledCache.has(key);
      }
    };

    const rememberRunFallback = (runId: string | undefined, prompt: string) => {
      if (!runId) {
        return;
      }
      const now = Date.now();
      for (const [key, entry] of runFallbacks) {
        if (now - entry.createdAt >= RUN_FALLBACK_TTL_MS) {
          runFallbacks.delete(key);
        }
      }
      while (runFallbacks.size >= MAX_RUN_FALLBACKS) {
        const oldest = runFallbacks.keys().next().value;
        if (typeof oldest !== "string") {
          break;
        }
        runFallbacks.delete(oldest);
      }
      runFallbacks.set(runId, {
        question: resolveGrillMeFallbackQuestion(prompt),
        createdAt: now,
      });
    };

    api.registerCommand({
      name: "grill-me",
      description: "Enable, disable, or inspect the one-question interview loop for this session.",
      acceptsArgs: true,
      handler: async (ctx) => {
        const sessionKey = ctx.sessionKey?.trim();
        if (!sessionKey) {
          return {
            text: "Grill-me mode is unavailable because this command has no session context.",
          };
        }
        const tokens = ctx.args?.trim().toLowerCase().split(/\s+/u).filter(Boolean) ?? [];
        const action = tokens.length === 0 ? "status" : tokens.length === 1 ? tokens[0] : "invalid";
        const key = sessionStateKey(sessionKey);
        try {
          if (action === "on" || action === "enable" || action === "enabled") {
            await store.register(key, { enabled: true, updatedAt: Date.now() });
            enabledCache.add(key);
            return {
              text: "Grill-me mode is on. Which assumption should we examine first?",
            };
          }
          if (action === "off" || action === "disable" || action === "disabled") {
            await store.delete(key);
            enabledCache.delete(key);
            return { text: "Grill-me mode is off." };
          }
          if (action === "status") {
            return (await isEnabled(sessionKey))
              ? { text: "Grill-me mode is on. Which assumption should we examine next?" }
              : { text: "Grill-me mode is off." };
          }
          return {
            text: "Usage: /grill-me [on|off|status]. Which action should I apply?",
          };
        } catch (error) {
          api.logger.warn?.(
            `grill-me: failed to update session mode (${error instanceof Error ? error.message : String(error)})`,
          );
          return {
            text: "Grill-me state could not be updated. Should I keep the current mode unchanged?",
          };
        }
      },
    });

    api.on("before_prompt_build", async (event, ctx) => {
      const sessionKey = ctx.sessionKey?.trim();
      if (!sessionKey || !(await isEnabled(sessionKey))) {
        return undefined;
      }
      rememberRunFallback(ctx.runId, event.prompt);
      return { appendSystemContext: buildGrillMePromptHint() };
    });

    api.on(
      "reply_payload_sending",
      async (event, ctx) => {
        const sessionKey = (event.sessionKey ?? ctx.sessionKey)?.trim();
        if (!sessionKey || !(await isEnabled(sessionKey))) {
          return undefined;
        }
        if (event.kind === "block") {
          if (event.payload.text?.trim() && !hasMedia(event.payload)) {
            return { cancel: true, reason: "grill-me suppresses intermediate text blocks" };
          }
          return undefined;
        }
        if (event.kind !== "final" || isOperationalNotice(event.payload)) {
          return undefined;
        }

        const fallbackQuestion =
          (event.runId ? runFallbacks.get(event.runId)?.question : undefined) ??
          resolveGrillMeFallbackQuestion(event.payload.text);
        const normalizedText = normalizeGrillMeAssistantReplyText({
          text: event.payload.text,
          fallbackQuestion,
        });
        const {
          presentation: _presentation,
          interactive: _interactive,
          btw: _btw,
          ...payloadWithoutRichContent
        } = event.payload;
        const shouldDropStaleTts =
          normalizedText !== event.payload.text && event.payload.ttsSupplement !== undefined;
        if (shouldDropStaleTts) {
          const {
            mediaUrl: _mediaUrl,
            mediaUrls: _mediaUrls,
            audioAsVoice: _audioAsVoice,
            spokenText: _spokenText,
            ttsSupplement: _ttsSupplement,
            ...safePayload
          } = payloadWithoutRichContent;
          return { payload: { ...safePayload, text: normalizedText } };
        }
        return {
          payload: {
            ...payloadWithoutRichContent,
            text: normalizedText,
            ...(payloadWithoutRichContent.spokenText !== undefined
              ? { spokenText: normalizedText }
              : {}),
            ...(payloadWithoutRichContent.ttsSupplement
              ? {
                  ttsSupplement: {
                    ...payloadWithoutRichContent.ttsSupplement,
                    spokenText: normalizedText,
                  },
                }
              : {}),
          },
        };
      },
      { priority: FINAL_ENFORCEMENT_PRIORITY },
    );
  },
});
