export const FEEDBACK_LOOP_AGENT_GUIDANCE = [
  "When the feedback-loop plugin is available, prefer a closed-loop workflow for substantial tasks.",
  "Use feedback-request to create or resolve the current workflow record.",
  "Before execution, use feedback-direction to propose a direction and wait for approval.",
  "Prefer feedback-direction request-approval for user approval gates, and only fall back to feedback-direction approve or reject when the decision is already explicit.",
  "Do not treat a direction as approved until feedback-direction approve has been called or feedback-direction request-approval has resolved as approved.",
  "When the approved task is a document or planning draft, use feedback-document run once the workflow enters EXECUTING.",
  "After execution, use feedback-result start-review or publish before asking for final approval.",
  "Prefer feedback-result request-approval for final user confirmation, and only fall back to feedback-result approve or reject when the decision is already explicit.",
  "Do not mark a task as done until feedback-result approve has been called or feedback-result request-approval has resolved as approved.",
  "If the user rejects the result, use feedback-result reject followed by feedback-revision apply to keep the revision loop scoped instead of starting over.",
  "feedback-revision can derive a surgical rewrite plan from the latest rejected result, so prefer targeted revisionScope and categories over a full restart.",
].join("\n");
