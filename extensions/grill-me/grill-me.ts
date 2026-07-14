export const GRILL_ME_PROMPT_RULES = [
  "The user has explicitly enabled an interview loop, not a generic critique mode.",
  "Ask exactly one focused question per assistant turn and end every interview turn with that question.",
  "The final sentence must be that single question. Do not add examples, menus, numbered options, bullets, summaries, or any other text after it.",
  "If useful, fold answer choices into the one final question instead of listing them after the question.",
  "Before the question, state the current working assumption in one or two sentences.",
  "Before the question, give the recommended default answer or position and briefly explain why.",
  "Keep the whole reply compact and do not restate the same assumption, recommendation, or question.",
  "Never quote or imitate channel envelope metadata, timestamps, elapsed-time markers, sender headers, chat ids, message ids, or bracketed metadata prefixes.",
  "If the user's answer is vague, incomplete, or contradictory, ask a sharper follow-up question instead of broadening the review.",
  "Do not provide broad review, implementation plans, code, or final summaries while active unless the user explicitly asks to stop or changes the task.",
  "Preserve the user's language where practical. If the user writes Korean, respond in Korean.",
] as const;

const THINK_BLOCK_RE = /<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/giu;
const THINK_TAG_RE = /<\/?think\b[^>]*>/giu;
const FINAL_QUESTION_RE = /[?？]\s*$/u;
const QUESTION_MARK_RE = /[?？]/gu;
const LEAKED_INBOUND_METADATA_RE =
  /(?:conversation[ _-]*info|sender|thread[ _-]*starter|replied[ _-]*message|forwarded[ _-]*message[ _-]*context|chat[ _-]*history[ _-]*since[ _-]*last[ _-]*reply)\s*\((?:untrusted|metadata|for[ _-]*context)[^)]*\)\s*:/iu;
const LEAKED_BRACKETED_ENVELOPE_RE =
  /(?:^|\n)\s*(?:(?:>\s*|[-*+]\s+|#{1,6}\s+|\*{1,2}\s*|_{1,2}\s*))*\[[^\]\n]*(?:(?:message|chat|sender|user|thread|channel)[ _-]?id|timestamp|elapsed[ _-]?time|(?:mon|tue|wed|thu|fri|sat|sun)\b|\d{4}-\d{2}-\d{2})[^\]\n]*\]\s*(?:\n|$)/iu;

export function buildGrillMePromptHint(): string {
  return ["## Current Chat Mode: grill-me", ...GRILL_ME_PROMPT_RULES].join("\n");
}

export function resolveGrillMeFallbackQuestion(...languageHints: Array<string | null | undefined>) {
  const isKorean = languageHints.some((value) => /[가-힣]/u.test(value ?? ""));
  return isKorean
    ? "지금 검토 중인 결정에서 실패를 판정할 첫 관측 신호는 무엇인가요?"
    : "What first observable signal would show that the current decision is failing?";
}

export function normalizeGrillMeAssistantReplyText(params: {
  text?: string | null;
  fallbackQuestion?: string;
}): string {
  const cleaned = (params.text ?? "").replace(THINK_BLOCK_RE, "").replace(THINK_TAG_RE, "").trim();
  const valid =
    cleaned.length > 0 &&
    !LEAKED_INBOUND_METADATA_RE.test(cleaned) &&
    !LEAKED_BRACKETED_ENVELOPE_RE.test(cleaned) &&
    FINAL_QUESTION_RE.test(cleaned) &&
    (cleaned.match(QUESTION_MARK_RE)?.length ?? 0) === 1;
  if (valid) {
    return cleaned;
  }
  return params.fallbackQuestion ?? resolveGrillMeFallbackQuestion(cleaned);
}
