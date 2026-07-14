import { readFileSync } from "node:fs";
import type {
  OpenClawPluginApi,
  OpenClawPluginToolFactory,
} from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { describe, expect, it, vi } from "vitest";
import feedbackLoopPlugin from "./index.js";

type OpenClawPluginToolOptions = Parameters<OpenClawPluginApi["registerTool"]>[1];

describe("feedback-loop plugin registration", () => {
  it("registers exactly the five optional workflow tools", () => {
    let factory: OpenClawPluginToolFactory | undefined;
    let options: OpenClawPluginToolOptions | undefined;
    const api = createTestPluginApi({
      id: "feedback-loop",
      runtime: {
        tasks: {
          managedFlows: {
            fromToolContext: vi.fn(),
          },
        },
      } as unknown as OpenClawPluginApi["runtime"],
      registerTool: (registered, registeredOptions) => {
        if (typeof registered !== "function") {
          throw new Error("feedback-loop must register a session-bound tool factory");
        }
        factory = registered;
        options = registeredOptions;
      },
    });

    feedbackLoopPlugin.register(api);

    expect(options?.names).toEqual([
      "feedback-request",
      "feedback-direction",
      "feedback-result",
      "feedback-revision",
      "feedback-document",
    ]);
    if (!factory) {
      throw new Error("feedback-loop tool factory was not registered");
    }
    const tools = factory({ sessionKey: "agent:main:test:direct:one" });
    expect(Array.isArray(tools) ? tools.map((tool) => tool.name) : []).toEqual(options?.names);
  });

  it("is disabled by default and declares the same tool contract", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf8"),
    ) as {
      enabledByDefault?: boolean;
      contracts?: { tools?: string[] };
      configSchema?: { properties?: Record<string, unknown> };
    };
    expect(manifest.enabledByDefault).toBe(false);
    expect(manifest.contracts?.tools).toEqual([
      "feedback-request",
      "feedback-direction",
      "feedback-result",
      "feedback-revision",
      "feedback-document",
    ]);
    expect(manifest.configSchema?.properties).toEqual({});
  });
});
