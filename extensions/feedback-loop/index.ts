import { definePluginEntry } from "./api.js";
import { registerFeedbackLoopPlugin } from "./src/plugin.js";

export default definePluginEntry({
  id: "feedback-loop",
  name: "Feedback Loop",
  description: "Stateful human-in-the-loop workflow tools for approval-driven execution loops.",
  register: registerFeedbackLoopPlugin,
});

