import { describe, expect, it } from "vitest";
import {
  buildGrillMePromptHint,
  normalizeGrillMeAssistantReplyText,
  normalizeChatModePatch,
  parseChatModeDirectiveState,
  shouldSuppressGrillMeBlockReply,
} from "./chat-mode.js";

describe("chat mode helpers", () => {
  it("normalizes grill-me directive modes", () => {
    expect(parseChatModeDirectiveState("on")).toEqual({ kind: "set", mode: "grill-me" });
    expect(parseChatModeDirectiveState("off")).toEqual({ kind: "clear" });
    expect(parseChatModeDirectiveState("status")).toEqual({ kind: "status" });
    expect(parseChatModeDirectiveState(undefined)).toEqual({ kind: "status" });
    expect(parseChatModeDirectiveState("maybe")).toBeUndefined();
  });

  it("normalizes gateway patch values", () => {
    expect(normalizeChatModePatch("grill-me")).toEqual({
      ok: true,
      clear: false,
      mode: "grill-me",
    });
    expect(normalizeChatModePatch("off")).toEqual({ ok: true, clear: true });
    expect(normalizeChatModePatch(null)).toEqual({ ok: true, clear: true });
    expect(normalizeChatModePatch("status")).toEqual({ ok: false });
  });

  it("builds the interview-loop prompt only for grill-me", () => {
    expect(buildGrillMePromptHint()).toBeUndefined();
    const prompt = buildGrillMePromptHint("grill-me");
    expect(prompt).toContain("interview loop");
    expect(prompt).toContain("not a generic critique mode");
    expect(prompt).toContain("ask exactly one focused question");
    expect(prompt).toContain("The final sentence must be that single question.");
    expect(prompt).toContain("Do not add examples, menus, numbered options, bullets");
    expect(prompt).toContain("Keep the whole reply compact");
    expect(prompt).toContain("Do not quote, copy, or imitate channel envelope metadata");
    expect(prompt).toContain("If the user writes Korean, respond in Korean.");
  });

  it("fills empty grill-me assistant replies with one fallback question", () => {
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: "\n\n",
        inboundText: "35B 상시 운영 리스크를 보고 싶어",
      }),
    ).toBe(
      "지금 말한 '35B 상시 운영 리스크를 보고 싶어'에서 실패를 판정할 첫 관측 신호는 무엇인가요?",
    );
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: "What breaks first?",
      }),
    ).toBe("What breaks first?");
    expect(normalizeGrillMeAssistantReplyText({ text: "\n\n" })).toBe("\n\n");
  });

  it("keeps grill-me delivery free of leaked metadata, thinking tags, and non-question endings", () => {
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: [
          "브서버 35B는 VRAM 12GB에 상시 준비",
          "",
          "Conversation info (untrusted metadata):",
          "```json",
          '{"message_id":"32"}',
          "```",
          "",
          "VRAM 부족으로 인한 스와핑 발생으로 인한 응답 지연이 가장 큰 리스크입니다.",
        ].join("\n"),
        inboundText: "12GB VRAM에 35B 모델이 상시 준비일 때 가장 큰 리스크는?",
      }),
    ).toBe(
      "지금 말한 '12GB VRAM에 35B 모델이 상시 준비일 때'에서 실패를 판정할 첫 관측 신호는 무엇인가요?",
    );
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: "<think>\n\n</think>\n\n12GB VRAM이면 CPU/RAM 오프로딩을 전제로 한 지연을 감당할 수 있나요?",
      }),
    ).toBe("12GB VRAM이면 CPU/RAM 오프로딩을 전제로 한 지연을 감당할 수 있나요?");
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: "첫 질문인가요? 두 번째 질문인가요?",
        inboundText: "하나만 물어봐",
      }),
    ).toBe("지금 말한 '이 결정'에서 실패를 판정할 첫 관측 신호는 무엇인가요?");
    for (const leaked of [
      "- [message_id: 123]\n무엇인가요?",
      "* Conversation info (untrusted metadata):\n무엇인가요?",
      "[sender_id: 123]\n무엇인가요?",
    ]) {
      expect(
        normalizeGrillMeAssistantReplyText({
          mode: "grill-me",
          text: leaked,
          inboundText: "식별자 없이 질문해",
        }),
      ).toBe("지금 말한 '이 결정'에서 실패를 판정할 첫 관측 신호는 무엇인가요?");
    }
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: "> [Wed 2026-03-11 23:51 PDT] Conversation info (UNTRUSTED METADATA):\n무엇인가요?",
        inboundText: "메타데이터 없이 질문해",
      }),
    ).toBe("지금 말한 '이 결정'에서 실패를 판정할 첫 관측 신호는 무엇인가요?");
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: "[message_id: 123]\n무엇인가요?",
        inboundText: "메시지 식별자 없이 질문해",
      }),
    ).toBe("지금 말한 '이 결정'에서 실패를 판정할 첫 관측 신호는 무엇인가요?");
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: "[Wed 2026-03-11 23:51 PDT] conversation info (UNTRUSTED METADATA):\n무엇인가요?",
        inboundText: "메타데이터 없이 질문해",
      }),
    ).toBe("지금 말한 '이 결정'에서 실패를 판정할 첫 관측 신호는 무엇인가요?");
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: "VRAM 부족으로 인한 스와핑이 가장 큰 리스크입니다.",
        inboundText: "리스크 하나만 질문으로",
      }),
    ).toBe("지금 말한 '이 결정'에서 실패를 판정할 첫 관측 신호는 무엇인가요?");
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: "35B는 VRAM 12GB에 상시 준비입니다.",
        inboundText:
          "스모크 테스트: timestamp, metadata, 반복 없이 질문 하나만. 35B 로컬 grill-me 상시운영에서 제일 먼저 깨질 가정은?",
      }),
    ).toBe("지금 말한 '35B 로컬 grill-me 상시운영'에서 실패를 판정할 첫 관측 신호는 무엇인가요?");
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: "좋은 선택입니다.",
        inboundText:
          "사적 상담용 텔레그램 봇을 별도 계정으로 분리했다. 가장 약한 가정 하나만 찔러봐.",
      }),
    ).toBe(
      "지금 말한 '사적 상담용 텔레그램 봇을 별도 계정으로 분리했다'에서 실패를 판정할 첫 관측 신호는 무엇인가요?",
    );
    expect(
      normalizeGrillMeAssistantReplyText({
        mode: "grill-me",
        text: "문제 없습니다.",
        inboundText: "35B 모델이 5분 유휴 후 자동 언로드되는 운영안에서 가장 먼저 깨질 가정은?",
      }),
    ).toBe(
      "지금 말한 '35B 모델이 5분 유휴 후 자동 언로드되는 운영안'에서 실패를 판정할 첫 관측 신호는 무엇인가요?",
    );
  });

  it("suppresses text block delivery while grill-me waits for the normalized final reply", () => {
    expect(
      shouldSuppressGrillMeBlockReply({
        mode: "grill-me",
        text: "로컬 메모리 추가 저장",
      }),
    ).toBe(true);
    expect(
      shouldSuppressGrillMeBlockReply({
        mode: "grill-me",
        text: "로컬 메모리 추가 저장",
        hasMedia: true,
      }),
    ).toBe(false);
    expect(shouldSuppressGrillMeBlockReply({ mode: "grill-me", text: "  " })).toBe(false);
    expect(shouldSuppressGrillMeBlockReply({ text: "normal block" })).toBe(false);
  });
});
