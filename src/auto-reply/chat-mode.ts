import type { SessionChatMode } from "../config/sessions/types.js";
import { normalizeLowercaseStringOrEmpty } from "../shared/string-coerce.js";
import { GRILL_ME_CHAT_MODE } from "./grill-me-core.js";

export {
  buildGrillMePromptHint,
  normalizeGrillMeAssistantReplyText,
  shouldSuppressGrillMeBlockReply,
} from "./grill-me-core.js";

export type ChatModeDirectiveState =
  | { kind: "status" }
  | { kind: "set"; mode: SessionChatMode }
  | { kind: "clear" };

export function normalizeChatMode(raw: unknown): SessionChatMode | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const value = normalizeLowercaseStringOrEmpty(raw);
  return value === GRILL_ME_CHAT_MODE ? GRILL_ME_CHAT_MODE : undefined;
}

export function parseChatModeDirectiveState(raw?: string): ChatModeDirectiveState | undefined {
  const value = normalizeLowercaseStringOrEmpty(raw ?? "");
  if (!value || value === "status") {
    return { kind: "status" };
  }
  if (value === "on" || value === GRILL_ME_CHAT_MODE || value === "grill") {
    return { kind: "set", mode: GRILL_ME_CHAT_MODE };
  }
  if (value === "off" || value === "default" || value === "normal" || value === "none") {
    return { kind: "clear" };
  }
  return undefined;
}

export function normalizeChatModePatch(
  raw: unknown,
):
  | { ok: true; clear: true; mode?: undefined }
  | { ok: true; clear: false; mode: SessionChatMode }
  | { ok: false } {
  if (raw === null) {
    return { ok: true, clear: true };
  }
  if (typeof raw !== "string") {
    return { ok: false };
  }
  const parsed = parseChatModeDirectiveState(raw);
  if (!parsed || parsed.kind === "status") {
    return { ok: false };
  }
  if (parsed.kind === "clear") {
    return { ok: true, clear: true };
  }
  return { ok: true, clear: false, mode: parsed.mode };
}

export function formatCurrentChatMode(mode?: SessionChatMode): string {
  return `Current chat mode: ${mode ?? "default"}.`;
}
