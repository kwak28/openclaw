import type {
  OpenClawPluginApi,
  OpenClawPluginCommandDefinition,
  PluginCommandContext,
} from "openclaw/plugin-sdk/core";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { describe, expect, it, vi } from "vitest";
import grillMePlugin from "./index.js";

type TestHookHandler = (
  event: Record<string, unknown>,
  context: Record<string, unknown>,
) => unknown;

function createCommandContext(args: string, sessionKey = "agent:main:test:direct:one") {
  return {
    channel: "test",
    isAuthorizedSender: true,
    commandBody: `/grill-me ${args}`.trim(),
    args,
    sessionKey,
    config: {},
    requestConversationBinding: async () => ({ status: "error", message: "unsupported" }),
    detachConversationBinding: async () => ({ removed: false }),
    getCurrentConversationBinding: async () => null,
  } satisfies PluginCommandContext;
}

function registerPlugin() {
  const values = new Map<string, unknown>();
  const store: PluginStateKeyedStore<unknown> = {
    register: vi.fn(async (key, value) => {
      values.set(key, structuredClone(value));
    }),
    registerIfAbsent: vi.fn(async () => true),
    update: vi.fn(async () => true),
    lookup: vi.fn(async (key) => structuredClone(values.get(key))),
    consume: vi.fn(async (key) => {
      const value = values.get(key);
      values.delete(key);
      return structuredClone(value);
    }),
    delete: vi.fn(async (key) => values.delete(key)),
    entries: vi.fn(async () => []),
    clear: vi.fn(async () => values.clear()),
  };
  let command: OpenClawPluginCommandDefinition | undefined;
  let beforePromptBuild: TestHookHandler | undefined;
  let replyPayloadSending: TestHookHandler | undefined;
  const api = createTestPluginApi({
    id: "grill-me",
    runtime: {
      state: {
        openKeyedStore: <T>() => store as PluginStateKeyedStore<T>,
      },
    } as unknown as OpenClawPluginApi["runtime"],
    registerCommand: (nextCommand) => {
      command = nextCommand;
    },
    on: ((hookName, handler) => {
      if (hookName === "before_prompt_build") {
        beforePromptBuild = handler as unknown as TestHookHandler;
      }
      if (hookName === "reply_payload_sending") {
        replyPayloadSending = handler as unknown as TestHookHandler;
      }
    }) as OpenClawPluginApi["on"],
  });
  grillMePlugin.register(api);
  if (!command || !beforePromptBuild || !replyPayloadSending) {
    throw new Error("grill-me plugin did not register all expected surfaces");
  }
  return { command, beforePromptBuild, replyPayloadSending, store };
}

describe("grill-me plugin", () => {
  it("persists session-scoped mode and injects prompt guidance only while enabled", async () => {
    const { command, beforePromptBuild } = registerPlugin();
    const sessionKey = "agent:main:test:direct:one";

    const offResult = await beforePromptBuild(
      { prompt: "test", messages: [] },
      { sessionKey, runId: "run-off" },
    );
    expect(offResult).toBeUndefined();

    expect(await command.handler(createCommandContext("on", sessionKey))).toEqual({
      text: "Grill-me mode is on. Which assumption should we examine first?",
    });
    const onResult = await beforePromptBuild(
      { prompt: "이 결정 검토", messages: [] },
      { sessionKey, runId: "run-on" },
    );
    expect(onResult).toEqual({
      appendSystemContext: expect.stringContaining("exactly one focused question"),
    });

    expect(await command.handler(createCommandContext("off", sessionKey))).toEqual({
      text: "Grill-me mode is off.",
    });
    expect(
      await beforePromptBuild(
        { prompt: "test", messages: [] },
        { sessionKey, runId: "run-after-off" },
      ),
    ).toBeUndefined();
  });

  it("suppresses intermediate text and normalizes the final reply for the same session", async () => {
    const { command, beforePromptBuild, replyPayloadSending } = registerPlugin();
    const sessionKey = "agent:main:test:direct:one";
    await command.handler(createCommandContext("on", sessionKey));
    await beforePromptBuild(
      { prompt: "리스크를 검토해", messages: [] },
      { sessionKey, runId: "run-one" },
    );

    expect(
      await replyPayloadSending(
        { payload: { text: "intermediate" }, kind: "block", sessionKey, runId: "run-one" },
        { sessionKey },
      ),
    ).toEqual({ cancel: true, reason: "grill-me suppresses intermediate text blocks" });

    const final = await replyPayloadSending(
      {
        payload: {
          text: "첫 질문인가요? 두 번째 질문인가요?",
          presentation: { kind: "card", title: "extra" },
        },
        kind: "final",
        sessionKey,
        runId: "run-one",
      },
      { sessionKey },
    );
    expect(final).toEqual({
      payload: {
        text: "지금 검토 중인 결정에서 실패를 판정할 첫 관측 신호는 무엇인가요?",
      },
    });
  });

  it("does not rewrite another session or operational notices", async () => {
    const { command, replyPayloadSending } = registerPlugin();
    const enabledSession = "agent:main:test:direct:one";
    await command.handler(createCommandContext("on", enabledSession));

    expect(
      await replyPayloadSending(
        {
          payload: { text: "two? questions?" },
          kind: "final",
          sessionKey: "agent:main:test:direct:two",
        },
        { sessionKey: "agent:main:test:direct:two" },
      ),
    ).toBeUndefined();
    expect(
      await replyPayloadSending(
        {
          payload: { text: "provider unavailable", isError: true },
          kind: "final",
          sessionKey: enabledSession,
        },
        { sessionKey: enabledSession },
      ),
    ).toBeUndefined();
  });
});
