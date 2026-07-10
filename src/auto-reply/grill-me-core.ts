import type { SessionChatMode } from "../config/sessions/types.js";

export const GRILL_ME_CHAT_MODE = "grill-me" satisfies SessionChatMode;

export const GRILL_ME_PROMPT_RULES = [
  "The user has explicitly enabled an interview loop, not a generic critique mode.",
  "While this mode is active, ask exactly one focused question per assistant turn and end every grilling turn with that question.",
  "The final sentence must be that single question. Do not add examples, menus, numbered options, bullets, summaries, or any other text after it.",
  "If useful, fold answer choices into the one final question instead of listing them after the question.",
  "Before the question, state the current working assumption in 1-2 sentences.",
  "Before the question, give the recommended default answer or position and briefly explain why.",
  "Keep the whole reply compact: do not restate the same assumption, recommendation, or question in different words.",
  "Do not quote, copy, or imitate channel envelope metadata such as timestamps, elapsed-time markers, sender headers, chat ids, message ids, or bracketed metadata prefixes unless the user explicitly asks for those details.",
  "If the user's answer is vague, incomplete, or contradictory, ask a sharper follow-up question instead of broadening the review.",
  "Do not provide broad review, implementation plans, code, or final summaries while active unless the user explicitly asks to stop, asks for a summary, asks for an implementation plan, asks for code changes, or the decision tree is sufficiently resolved.",
  "Continue the interview loop until one of those stop conditions is met.",
  "Preserve the user's language where practical. If the user writes Korean, respond in Korean.",
] as const;

const GRILL_ME_EMPTY_DECISION_LABEL_EN = "this decision";
const GRILL_ME_EMPTY_DECISION_LABEL_KO = "이 결정";

const GRILL_ME_THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;
const GRILL_ME_THINK_TAG_RE = /<\/?think>/gi;
const GRILL_ME_FINAL_QUESTION_RE = /[?？]\s*$/;
const GRILL_ME_QUESTION_MARK_RE = /[?？]/g;
const GRILL_ME_LEAKED_INBOUND_META_RE =
  /(?:^|\n)\s*(?:(?:>\s*|[-*+]\s+|#{1,6}\s+|\*{1,2}\s*|_{1,2}\s*))*?(?:\[[^\]\n]{1,160}\]\s*)?(?:Conversation info \(untrusted metadata\):|Sender \(untrusted metadata\):|Thread starter \(untrusted, for context\):|Replied message \(untrusted, for context\):|Forwarded message context \(untrusted metadata\):|Chat history since last reply \(untrusted, for context\):)/i;
const GRILL_ME_LEAKED_ENVELOPE_RE =
  /(?:^|\n)\s*(?:(?:>\s*|[-*+]\s+|#{1,6}\s+|\*{1,2}\s*|_{1,2}\s*))*?\[[^\]\n]*(?:(?:message|chat|sender|user|thread|channel)[_ -]?id|timestamp|elapsed[_ -]?time|(?:mon|tue|wed|thu|fri|sat|sun)\b|\d{4}-\d{2}-\d{2})[^\]\n]*\]\s*(?:\n|$)/i;
const GRILL_ME_COMMAND_PREFIX_RE = /^\/grill[-_]me(?:\s+(?:on|status|off))?\s*/i;
const GRILL_ME_SMOKE_PREFIX_RE = /^스모크\s*테스트\s*:\s*/;
const GRILL_ME_SOFT_INSTRUCTION_RE =
  /(?:timestamp|metadata|메타데이터|반복\s*없이|질문\s*(?:하나만|으로|만)?|하나만|한\s*문장|스모크\s*테스트)/i;
const GRILL_ME_KO_TRAILING_ASK_RE =
  /\s*(?:에서)?\s*(?:제일|가장)?\s*먼저\s*깨질\s*가정(?:은|이|을)?\s*$|(?:가장\s*큰\s*)?리스크(?:는|가|를)?\s*$|무엇인가요\s*$/g;
const GRILL_ME_EN_TRAILING_ASK_RE = /\b(?:what|which)\b[\s\S]*$|\b(?:risk|assumption)s?\??$/gi;

export function buildGrillMePromptHint(mode?: SessionChatMode): string | undefined {
  if (mode !== GRILL_ME_CHAT_MODE) {
    return undefined;
  }
  return [`## Current Chat Mode: ${GRILL_ME_CHAT_MODE}`, ...GRILL_ME_PROMPT_RULES].join("\n");
}

function compactFallbackDecisionLabel(text: string, language: "ko" | "en"): string {
  const maxLength = language === "ko" ? 36 : 48;
  const compacted = text
    .replace(/[`"'“”‘’]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.?!。！？:：,，;；]+$/g, "")
    .trim();
  if (compacted.length <= maxLength) {
    return compacted;
  }
  return `${compacted.slice(0, maxLength).trim()}...`;
}

function deriveFallbackDecisionLabel(
  inboundText: string | null | undefined,
  language: "ko" | "en",
): string {
  const fallback =
    language === "ko" ? GRILL_ME_EMPTY_DECISION_LABEL_KO : GRILL_ME_EMPTY_DECISION_LABEL_EN;
  const normalized = (inboundText ?? "")
    .replace(GRILL_ME_COMMAND_PREFIX_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) {
    return fallback;
  }

  const sentenceCandidates = normalized
    .split(/[.!?。！？]+/)
    .map((part) =>
      part
        .replace(GRILL_ME_SMOKE_PREFIX_RE, "")
        .replace(GRILL_ME_KO_TRAILING_ASK_RE, "")
        .replace(GRILL_ME_EN_TRAILING_ASK_RE, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean)
    .filter((part) => !GRILL_ME_SOFT_INSTRUCTION_RE.test(part));
  if (sentenceCandidates.length === 0 && GRILL_ME_SOFT_INSTRUCTION_RE.test(normalized)) {
    return fallback;
  }
  const candidate = sentenceCandidates.at(-1) ?? normalized.replace(GRILL_ME_SMOKE_PREFIX_RE, "");
  const label = compactFallbackDecisionLabel(candidate, language);
  return label || fallback;
}

function resolveGrillMeFallbackQuestion(inboundText?: string | null): string {
  const language = /[가-힣]/.test(inboundText ?? "") ? "ko" : "en";
  const label = deriveFallbackDecisionLabel(inboundText, language);
  if (language === "ko") {
    return `지금 말한 '${label}'에서 실패를 판정할 첫 관측 신호는 무엇인가요?`;
  }
  return `What first observable signal would prove ${label} is failing?`;
}

function cleanGrillMeAssistantReplyText(text: string): string {
  return text.replace(GRILL_ME_THINK_BLOCK_RE, "").replace(GRILL_ME_THINK_TAG_RE, "").trim();
}

function hasExactlyOneFinalQuestion(text: string): boolean {
  return (
    GRILL_ME_FINAL_QUESTION_RE.test(text) &&
    (text.match(GRILL_ME_QUESTION_MARK_RE)?.length ?? 0) === 1
  );
}

export function normalizeGrillMeAssistantReplyText(params: {
  mode?: SessionChatMode;
  text?: string | null;
  inboundText?: string | null;
}): string | undefined {
  const text = params.text ?? undefined;
  if (params.mode !== GRILL_ME_CHAT_MODE) {
    return text;
  }
  const cleaned = text ? cleanGrillMeAssistantReplyText(text) : "";
  if (
    !cleaned ||
    GRILL_ME_LEAKED_INBOUND_META_RE.test(cleaned) ||
    GRILL_ME_LEAKED_ENVELOPE_RE.test(cleaned) ||
    !hasExactlyOneFinalQuestion(cleaned)
  ) {
    return resolveGrillMeFallbackQuestion(params.inboundText);
  }
  return cleaned === text ? text : cleaned;
}

export function shouldSuppressGrillMeBlockReply(params: {
  mode?: SessionChatMode;
  text?: string | null;
  hasMedia?: boolean;
}): boolean {
  if (params.mode !== GRILL_ME_CHAT_MODE || params.hasMedia === true) {
    return false;
  }
  return Boolean(params.text?.trim());
}
