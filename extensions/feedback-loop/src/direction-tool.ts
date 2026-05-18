import { Type } from "@sinclair/typebox";
import type { AnyAgentTool, OpenClawPluginApi, OpenClawPluginToolContext } from "../api.js";
import { performFeedbackApproval } from "./approval-bridge.js";
import { buildFeedbackDocumentToolResult, runFeedbackDocumentWorkflow } from "./document-tool.js";
import type { FeedbackLoopStoreApi } from "./store.js";
import type { FeedbackRequestSnapshot } from "./types.js";
import {
  buildToolResult,
  readOptionalBoolean,
  readOptionalInteger,
  readOptionalString,
  readOptionalStringArray,
  readRequiredString,
  requestIdSchema,
  resolveSnapshotOrThrow,
} from "./tool-shared.js";

const FeedbackDirectionToolSchema = Type.Object(
  {
    action: Type.Union(
      [
        Type.Literal("propose"),
        Type.Literal("approve"),
        Type.Literal("reject"),
        Type.Literal("request-approval"),
      ],
      { description: "Direction action to perform." },
    ),
    requestId: requestIdSchema(),
    summary: Type.Optional(Type.String({ description: "Direction summary for the next proposed plan." })),
    outline: Type.Optional(
      Type.Array(Type.String(), {
        description: "Optional ordered outline or section headings for the planned deliverable.",
      }),
    ),
    assumptions: Type.Optional(
      Type.Array(Type.String(), { description: "Assumptions that should be visible before execution." }),
    ),
    openQuestions: Type.Optional(
      Type.Array(Type.String(), { description: "Questions or uncertainties still open." }),
    ),
    reason: Type.Optional(Type.String({ description: "Optional approval or rejection reason." })),
    decidedBy: Type.Optional(Type.String({ description: "Decision actor identifier." })),
    approvalTitle: Type.Optional(Type.String({ description: "Optional title for the OpenClaw approval prompt." })),
    approvalDescription: Type.Optional(
      Type.String({ description: "Optional description for the OpenClaw approval prompt." }),
    ),
    autoRunDocument: Type.Optional(
      Type.Boolean({
        description:
          "When true, automatically runs the bundled document worker after approval. Defaults to the plugin config when unset.",
      }),
    ),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1, description: "Optional approval timeout in milliseconds." })),
    waitForDecision: Type.Optional(
      Type.Boolean({ description: "When true (default), waits for the approval decision before returning." }),
    ),
  },
  { additionalProperties: false },
);

type FeedbackDirectionToolParams = {
  action?: unknown;
  requestId?: unknown;
  summary?: unknown;
  outline?: unknown;
  assumptions?: unknown;
  openQuestions?: unknown;
  reason?: unknown;
  decidedBy?: unknown;
  approvalTitle?: unknown;
  approvalDescription?: unknown;
  autoRunDocument?: unknown;
  timeoutMs?: unknown;
  waitForDecision?: unknown;
};

export function createFeedbackDirectionTool(params: {
  api?: OpenClawPluginApi;
  store: FeedbackLoopStoreApi;
  context?: OpenClawPluginToolContext;
}): AnyAgentTool {
  function shouldAutoRunDocument(rawValue: unknown): boolean {
    const explicit = readOptionalBoolean(rawValue, "autoRunDocument");
    if (explicit !== undefined) {
      return explicit;
    }
    return params.api?.pluginConfig?.autoRunDocumentWorker === true;
  }

  async function autoRunDocumentIfNeeded(
    snapshot: FeedbackRequestSnapshot,
    rawParams: FeedbackDirectionToolParams,
  ) {
    if (!shouldAutoRunDocument(rawParams.autoRunDocument) || !params.api) {
      return null;
    }
    return await runFeedbackDocumentWorkflow({
      api: params.api,
      store: params.store,
      context: params.context,
      snapshot,
      publishResult: true,
    });
  }

  return {
    name: "feedback-direction",
    label: "Feedback Direction",
    description:
      "Propose a direction for the current request, or approve or reject the latest direction proposal.",
    parameters: FeedbackDirectionToolSchema,
    execute: async (_toolCallId, rawParams: FeedbackDirectionToolParams, signal) => {
      const action = readRequiredString(rawParams.action, "action");
      if (
        action !== "propose" &&
        action !== "approve" &&
        action !== "reject" &&
        action !== "request-approval"
      ) {
        throw new Error("action must be one of: propose, approve, reject, request-approval");
      }
      const requestId = readOptionalString(rawParams.requestId);
      const snapshot = await resolveSnapshotOrThrow({
        store: params.store,
        context: params.context,
        requestId,
      });

      if (action === "propose") {
        const updated = await params.store.proposeDirection({
          requestId: snapshot.request.id,
          summary: readRequiredString(rawParams.summary, "summary"),
          outline: readOptionalStringArray(rawParams.outline, "outline"),
          assumptions: readOptionalStringArray(rawParams.assumptions, "assumptions"),
          openQuestions: readOptionalStringArray(rawParams.openQuestions, "openQuestions"),
        });
        return buildToolResult("Proposed a new direction and moved the request to direction approval.", updated);
      }

      if (action === "request-approval") {
        const approval = await performFeedbackApproval({
          store: params.store,
          snapshot,
          phase: "direction",
          context: params.context,
          toolName: "feedback-direction",
          toolCallId: _toolCallId,
          signal,
          timeoutMs: readOptionalInteger(rawParams.timeoutMs, "timeoutMs"),
          waitForDecision: readOptionalBoolean(rawParams.waitForDecision, "waitForDecision"),
          title: readOptionalString(rawParams.approvalTitle),
          description: readOptionalString(rawParams.approvalDescription),
        });
        if (approval.outcome === "approved") {
          const updated = await params.store.decideDirection({
            requestId: approval.snapshot.request.id,
            decision: "approve",
            reason: "Approved via plugin approval.",
            decidedBy: readOptionalString(rawParams.decidedBy) ?? "plugin-approval",
          });
          try {
            const autoRun = await autoRunDocumentIfNeeded(updated, rawParams);
            if (autoRun) {
              return buildFeedbackDocumentToolResult({
                message:
                  "Direction approval granted, auto-ran the document worker, and published the draft for result approval.",
                result: autoRun,
              });
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const latest = await params.store.getRequest(updated.request.id);
            return buildToolResult(
              `Direction approval granted and the request moved into execution.\n\nAuto-run document worker failed: ${message}`,
              latest,
            );
          }
          return buildToolResult(
            "Direction approval granted and the request moved into execution.",
            updated,
          );
        }
        if (approval.outcome === "denied") {
          const updated = await params.store.decideDirection({
            requestId: approval.snapshot.request.id,
            decision: "reject",
            reason: readOptionalString(rawParams.reason) ?? "Rejected via plugin approval.",
            decidedBy: readOptionalString(rawParams.decidedBy) ?? "plugin-approval",
          });
          return buildToolResult(
            "Direction approval was denied and the request returned to question intake.",
            updated,
          );
        }
        return buildToolResult(
          approval.outcome === "pending"
            ? "Sent a direction approval request and left the workflow waiting for the user's decision."
            : approval.outcome === "timed_out"
              ? "Direction approval timed out. The workflow is still waiting for direction approval."
              : approval.outcome === "cancelled"
                ? "Direction approval was cancelled before a decision arrived."
                : "Direction approval could not be routed. The workflow remains in direction approval.",
          approval.snapshot,
        );
      }

      const decision = action === "approve" ? "approve" : "reject";
      const updated = await params.store.decideDirection({
        requestId: snapshot.request.id,
        decision,
        ...(readOptionalString(rawParams.reason) ? { reason: readOptionalString(rawParams.reason) } : {}),
        ...(readOptionalString(rawParams.decidedBy)
          ? { decidedBy: readOptionalString(rawParams.decidedBy) }
          : {}),
      });
      if (action === "approve") {
        try {
          const autoRun = await autoRunDocumentIfNeeded(updated, rawParams);
          if (autoRun) {
            return buildFeedbackDocumentToolResult({
              message:
                "Approved the current direction, auto-ran the document worker, and published the draft for result approval.",
              result: autoRun,
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const latest = await params.store.getRequest(updated.request.id);
          return buildToolResult(
            `Approved the current direction and moved the request into execution.\n\nAuto-run document worker failed: ${message}`,
            latest,
          );
        }
      }
      return buildToolResult(
        action === "approve"
          ? "Approved the current direction and moved the request into execution."
          : "Rejected the current direction and returned the request to question intake.",
        updated,
      );
    },
  };
}
