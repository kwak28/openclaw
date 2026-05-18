import { Type } from "@sinclair/typebox";
import type { AnyAgentTool, OpenClawPluginToolContext } from "../api.js";
import { performFeedbackApproval } from "./approval-bridge.js";
import type { FeedbackLoopStoreApi } from "./store.js";
import {
  buildToolResult,
  readOptionalBoolean,
  readOptionalInteger,
  readOptionalRevisionCategories,
  readOptionalReviewVerdict,
  readOptionalString,
  readOptionalStringArray,
  readRequiredString,
  requestIdSchema,
  resolveSnapshotOrThrow,
} from "./tool-shared.js";

const FeedbackResultToolSchema = Type.Object(
  {
    action: Type.Union(
      [
        Type.Literal("start-review"),
        Type.Literal("publish"),
        Type.Literal("approve"),
        Type.Literal("reject"),
        Type.Literal("request-approval"),
      ],
      { description: "Result action to perform." },
    ),
    requestId: requestIdSchema(),
    renderedText: Type.Optional(Type.String({ description: "Human-readable result text ready for user review." })),
    content: Type.Optional(Type.Unknown({ description: "Optional structured result payload." })),
    reviewSummary: Type.Optional(Type.String({ description: "Optional internal review summary." })),
    reviewVerdict: Type.Optional(
      Type.Union(
        [Type.Literal("pass"), Type.Literal("fail"), Type.Literal("needs_revision")],
        { description: "Optional internal review verdict." },
      ),
    ),
    issues: Type.Optional(Type.Array(Type.String(), { description: "Optional review issues." })),
    reason: Type.Optional(Type.String({ description: "Approval or rejection reason." })),
    revisionScope: Type.Optional(Type.String({ description: "Scope for the requested revision." })),
    revisionCategories: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Optional structured revision categories such as scope, tone, structure, missing_content, or factual_issue.",
      }),
    ),
    decidedBy: Type.Optional(Type.String({ description: "Decision actor identifier." })),
    approvalTitle: Type.Optional(Type.String({ description: "Optional title for the OpenClaw approval prompt." })),
    approvalDescription: Type.Optional(
      Type.String({ description: "Optional description for the OpenClaw approval prompt." }),
    ),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1, description: "Optional approval timeout in milliseconds." })),
    waitForDecision: Type.Optional(
      Type.Boolean({ description: "When true (default), waits for the approval decision before returning." }),
    ),
  },
  { additionalProperties: false },
);

type FeedbackResultToolParams = {
  action?: unknown;
  requestId?: unknown;
  renderedText?: unknown;
  content?: unknown;
  reviewSummary?: unknown;
  reviewVerdict?: unknown;
  issues?: unknown;
  reason?: unknown;
  revisionScope?: unknown;
  revisionCategories?: unknown;
  decidedBy?: unknown;
  approvalTitle?: unknown;
  approvalDescription?: unknown;
  timeoutMs?: unknown;
  waitForDecision?: unknown;
};

export function createFeedbackResultTool(params: {
  store: FeedbackLoopStoreApi;
  context?: OpenClawPluginToolContext;
}): AnyAgentTool {
  return {
    name: "feedback-result",
    label: "Feedback Result",
    description:
      "Move an executing request into review, publish a result for approval, or approve or reject the latest result.",
    parameters: FeedbackResultToolSchema,
    execute: async (_toolCallId, rawParams: FeedbackResultToolParams, signal) => {
      const action = readRequiredString(rawParams.action, "action");
      if (
        action !== "start-review" &&
        action !== "publish" &&
        action !== "approve" &&
        action !== "reject" &&
        action !== "request-approval"
      ) {
        throw new Error(
          "action must be one of: start-review, publish, approve, reject, request-approval",
        );
      }
      const snapshot = await resolveSnapshotOrThrow({
        store: params.store,
        context: params.context,
        requestId: readOptionalString(rawParams.requestId),
      });
      const revisionCategories = readOptionalRevisionCategories(
        rawParams.revisionCategories,
        "revisionCategories",
      );

      if (action === "start-review") {
        const updated = await params.store.startReview({ requestId: snapshot.request.id });
        return buildToolResult("Marked the current execution as internal review.", updated);
      }

      if (action === "publish") {
        const updated = await params.store.publishResult({
          requestId: snapshot.request.id,
          renderedText: readRequiredString(rawParams.renderedText, "renderedText"),
          content: rawParams.content,
          ...(readOptionalString(rawParams.reviewSummary)
            ? { reviewSummary: readOptionalString(rawParams.reviewSummary) }
            : {}),
          ...(readOptionalReviewVerdict(rawParams.reviewVerdict)
            ? { reviewVerdict: readOptionalReviewVerdict(rawParams.reviewVerdict) }
            : {}),
          issues: readOptionalStringArray(rawParams.issues, "issues"),
        });
        return buildToolResult(
          "Published a result and moved the request to final result approval.",
          updated,
        );
      }

      if (action === "request-approval") {
        const approval = await performFeedbackApproval({
          store: params.store,
          snapshot,
          phase: "result",
          context: params.context,
          toolName: "feedback-result",
          toolCallId: _toolCallId,
          signal,
          timeoutMs: readOptionalInteger(rawParams.timeoutMs, "timeoutMs"),
          waitForDecision: readOptionalBoolean(rawParams.waitForDecision, "waitForDecision"),
          title: readOptionalString(rawParams.approvalTitle),
          description: readOptionalString(rawParams.approvalDescription),
        });
        if (approval.outcome === "approved") {
          const updated = await params.store.decideResult({
            requestId: approval.snapshot.request.id,
            decision: "approve",
            reason: "Approved via plugin approval.",
            decidedBy: readOptionalString(rawParams.decidedBy) ?? "plugin-approval",
          });
          return buildToolResult("Result approval granted and the request was closed.", updated);
        }
        if (approval.outcome === "denied") {
          const updated = await params.store.decideResult({
            requestId: approval.snapshot.request.id,
            decision: "reject",
            reason: readOptionalString(rawParams.reason) ?? "Rejected via plugin approval.",
            ...(readOptionalString(rawParams.revisionScope)
              ? { revisionScope: readOptionalString(rawParams.revisionScope) }
              : {}),
            ...(revisionCategories ? { revisionCategories } : {}),
            decidedBy: readOptionalString(rawParams.decidedBy) ?? "plugin-approval",
          });
          return buildToolResult(
            "Result approval was denied and the request moved into revision mode.",
            updated,
          );
        }
        return buildToolResult(
          approval.outcome === "pending"
            ? "Sent a result approval request and left the workflow waiting for the user's decision."
            : approval.outcome === "timed_out"
              ? "Result approval timed out. The workflow is still waiting for result approval."
              : approval.outcome === "cancelled"
                ? "Result approval was cancelled before a decision arrived."
                : "Result approval could not be routed. The workflow remains in result approval.",
          approval.snapshot,
        );
      }

      const decision = action === "approve" ? "approve" : "reject";
      const updated = await params.store.decideResult({
        requestId: snapshot.request.id,
        decision,
        ...(readOptionalString(rawParams.reason) ? { reason: readOptionalString(rawParams.reason) } : {}),
        ...(readOptionalString(rawParams.revisionScope)
          ? { revisionScope: readOptionalString(rawParams.revisionScope) }
          : {}),
        ...(revisionCategories ? { revisionCategories } : {}),
        ...(readOptionalString(rawParams.decidedBy)
          ? { decidedBy: readOptionalString(rawParams.decidedBy) }
          : {}),
      });
      return buildToolResult(
        action === "approve"
          ? "Approved the current result and closed the request."
          : "Rejected the current result and moved the request into revision mode.",
        updated,
      );
    },
  };
}
