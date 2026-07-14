import { describe, expect, it } from "vitest";
import {
  buildGrillMePromptHint,
  normalizeGrillMeAssistantReplyText,
  resolveGrillMeFallbackQuestion,
} from "./grill-me.js";

describe("grill-me response policy", () => {
  it("builds static one-question interview guidance", () => {
    const prompt = buildGrillMePromptHint();
    expect(prompt).toContain("interview loop");
    expect(prompt).toContain("exactly one focused question");
    expect(prompt).toContain("final sentence must be that single question");
    expect(prompt).toContain("Never quote or imitate channel envelope metadata");
  });

  it("keeps only replies with exactly one final question", () => {
    expect(
      normalizeGrillMeAssistantReplyText({ text: "The default is A. What breaks first?" }),
    ).toBe("The default is A. What breaks first?");
    expect(
      normalizeGrillMeAssistantReplyText({
        text: "First question? Second question?",
        fallbackQuestion: "What should we verify first?",
      }),
    ).toBe("What should we verify first?");
    expect(
      normalizeGrillMeAssistantReplyText({
        text: "What breaks first? This text came later.",
        fallbackQuestion: "What should we verify first?",
      }),
    ).toBe("What should we verify first?");
  });

  it("strips thinking tags and rejects known metadata envelope variants case-insensitively", () => {
    expect(
      normalizeGrillMeAssistantReplyText({
        text: "<think>hidden</think>Which assumption is weakest?",
      }),
    ).toBe("Which assumption is weakest?");

    for (const leaked of [
      "Conversation info (UNTRUSTED METADATA):\nWhich assumption is weakest?",
      "Sender (untrusted metadata):\nWhich assumption is weakest?",
      "[message_id: 123]\nWhich assumption is weakest?",
      "> [Wed 2026-03-11 23:51 PDT]\nWhich assumption is weakest?",
    ]) {
      expect(
        normalizeGrillMeAssistantReplyText({
          text: leaked,
          fallbackQuestion: "What should we verify first?",
        }),
      ).toBe("What should we verify first?");
    }
  });

  it("uses a generic language-matched fallback without echoing inbound metadata", () => {
    expect(resolveGrillMeFallbackQuestion("메타데이터 없이 질문해")).toBe(
      "지금 검토 중인 결정에서 실패를 판정할 첫 관측 신호는 무엇인가요?",
    );
    expect(resolveGrillMeFallbackQuestion("test this decision")).toBe(
      "What first observable signal would show that the current decision is failing?",
    );
  });
});
