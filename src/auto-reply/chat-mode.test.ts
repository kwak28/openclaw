import { describe, expect, it } from "vitest";
import {
  buildGrillMePromptHint,
  normalizeChatModePatch,
  parseChatModeDirectiveState,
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
    expect(prompt).toContain("If the user writes Korean, respond in Korean.");
  });
});
