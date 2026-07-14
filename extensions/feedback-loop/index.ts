import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createFeedbackTools } from "./src/tools.js";

const TOOL_NAMES = [
  "feedback-request",
  "feedback-direction",
  "feedback-result",
  "feedback-revision",
  "feedback-document",
];

export default definePluginEntry({
  id: "feedback-loop",
  name: "Feedback Loop",
  description:
    "Session-owned TaskFlow tools for revision-checked direction and result approval workflows.",
  register(api) {
    api.registerTool((context) => createFeedbackTools(api, context), { names: TOOL_NAMES });
  },
});
