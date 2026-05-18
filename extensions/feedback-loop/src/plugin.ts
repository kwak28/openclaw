import type { OpenClawPluginApi } from "../api.js";
import { createFeedbackDocumentTool } from "./document-tool.js";
import { createFeedbackDirectionTool } from "./direction-tool.js";
import { FEEDBACK_LOOP_AGENT_GUIDANCE } from "./prompt-guidance.js";
import { createFeedbackRequestTool } from "./request-tool.js";
import { createFeedbackResultTool } from "./result-tool.js";
import { createFeedbackRevisionTool } from "./revision-tool.js";
import { resolveFeedbackLoopStore } from "./tool-shared.js";

function shouldInjectPromptGuidance(pluginConfig: Record<string, unknown> | undefined): boolean {
  if (pluginConfig?.injectPromptGuidance === false) {
    return false;
  }
  return true;
}

export function registerFeedbackLoopPlugin(api: OpenClawPluginApi): void {
  const store = resolveFeedbackLoopStore(api);

  api.registerTool((ctx) => createFeedbackRequestTool({ store, context: ctx }), {
    name: "feedback-request",
  });
  api.registerTool((ctx) => createFeedbackDirectionTool({ api, store, context: ctx }), {
    name: "feedback-direction",
  });
  api.registerTool((ctx) => createFeedbackResultTool({ store, context: ctx }), {
    name: "feedback-result",
  });
  api.registerTool((ctx) => createFeedbackRevisionTool({ store, context: ctx }), {
    name: "feedback-revision",
  });
  api.registerTool((ctx) => createFeedbackDocumentTool({ api, store, context: ctx }), {
    name: "feedback-document",
  });

  if (shouldInjectPromptGuidance(api.pluginConfig)) {
    api.registerHook(
      "before_prompt_build",
      async () => ({
        prependSystemContext: FEEDBACK_LOOP_AGENT_GUIDANCE,
      }),
      { name: "feedback-loop-prompt-guidance" },
    );
  }
}
