import type { SessionChatMode } from "../config/sessions/types.js";
import { normalizeLowercaseStringOrEmpty } from "../shared/string-coerce.js";

export type ChatModeDirectiveState =
  | { kind: "status" }
  | { kind: "set"; mode: SessionChatMode }
  | { kind: "clear" };

export function normalizeChatMode(raw: unknown): SessionChatMode | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const value = normalizeLowercaseStringOrEmpty(raw);
  return value === "grill-me" ? "grill-me" : undefined;
}

export function parseChatModeDirectiveState(raw?: string): ChatModeDirectiveState | undefined {
  const value = normalizeLowercaseStringOrEmpty(raw ?? "");
  if (!value || value === "status") {
    return { kind: "status" };
  }
  if (value === "on" || value === "grill-me" || value === "grill") {
    return { kind: "set", mode: "grill-me" };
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

export function buildGrillMePromptHint(mode?: SessionChatMode): string | undefined {
  if (mode !== "grill-me") {
    return undefined;
  }
  return [
    "## Current Chat Mode: grill-me",
    "The user has explicitly enabled an interview loop, not a generic critique mode.",
    "While this mode is active, ask exactly one focused question per assistant turn and end every grilling turn with that question.",
    "The final sentence must be that single question. Do not add examples, menus, numbered options, bullets, summaries, or any other text after it.",
    "If useful, fold answer choices into the one final question instead of listing them after the question.",
    "Before the question, state the current working assumption in 1-2 sentences.",
    "Before the question, give the recommended default answer or position and briefly explain why.",
    "If the user's answer is vague, incomplete, or contradictory, ask a sharper follow-up question instead of broadening the review.",
    "Do not provide broad review, implementation plans, code, or final summaries while active unless the user explicitly asks to stop, asks for a summary, asks for an implementation plan, asks for code changes, or the decision tree is sufficiently resolved.",
    "Continue the interview loop until one of those stop conditions is met.",
    "Preserve the user's language where practical. If the user writes Korean, respond in Korean.",
  ].join("\n");
}
