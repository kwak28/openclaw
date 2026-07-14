import { jsonResult } from "openclaw/plugin-sdk/core";
import type {
  AnyAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { performFeedbackApproval } from "./approval.js";
import { runFeedbackDocument } from "./document.js";
import {
  appendHistory,
  asParams,
  assertExpectedRevision,
  assertFeedbackStateSize,
  boundedStringArray,
  boundedText,
  FEEDBACK_CONTROLLER_ID,
  FEEDBACK_REVISION_CATEGORIES,
  type FeedbackFlow,
  type FeedbackResult,
  type FeedbackRevisionCategory,
  type FeedbackState,
  findLatestFeedbackFlow,
  optionalBoundedText,
  publicFeedbackSnapshot,
  requiredAction,
  requiredRequestId,
  requiredRevision,
  requireApplied,
  requireBoundTaskFlow,
  resolveFeedbackFlow,
  singleLinePreview,
} from "./state.js";

type JsonSchema = Record<string, unknown>;

const requestIdProperty = {
  type: "string",
  pattern: "^[0-9a-fA-F-]{36}$",
  description: "TaskFlow request id returned by feedback-request.",
};
const expectedRevisionProperty = {
  type: "integer",
  minimum: 0,
  description: "Exact TaskFlow revision returned by the preceding feedback-loop call.",
};

function toolSchema(properties: Record<string, JsonSchema>, required: string[]) {
  return {
    type: "object",
    additionalProperties: false,
    properties,
    required,
  } as unknown as AnyAgentTool["parameters"];
}

const requestSchema = toolSchema(
  {
    action: { type: "string", enum: ["create", "get", "status", "history", "latest"] },
    requestId: requestIdProperty,
    question: { type: "string", maxLength: 8_000 },
    title: { type: "string", maxLength: 160 },
  },
  ["action"],
);

const directionSchema = toolSchema(
  {
    action: { type: "string", enum: ["propose", "request-approval"] },
    requestId: requestIdProperty,
    expectedRevision: expectedRevisionProperty,
    summary: { type: "string", maxLength: 8_000 },
    outline: { type: "array", maxItems: 40, items: { type: "string", maxLength: 500 } },
    assumptions: { type: "array", maxItems: 40, items: { type: "string", maxLength: 500 } },
    openQuestions: {
      type: "array",
      maxItems: 40,
      items: { type: "string", maxLength: 500 },
    },
    approvalTitle: { type: "string", maxLength: 80 },
    approvalDescription: { type: "string", maxLength: 512 },
    timeoutMs: { type: "integer", minimum: 1, maximum: 120_000 },
  },
  ["action", "requestId", "expectedRevision"],
);

const resultSchema = toolSchema(
  {
    action: { type: "string", enum: ["start-review", "publish", "request-approval"] },
    requestId: requestIdProperty,
    expectedRevision: expectedRevisionProperty,
    renderedText: { type: "string", maxLength: 32_000 },
    reviewVerdict: { type: "string", enum: ["pass", "fail", "needs_revision"] },
    reviewSummary: { type: "string", maxLength: 4_000 },
    issues: { type: "array", maxItems: 40, items: { type: "string", maxLength: 500 } },
    approvalTitle: { type: "string", maxLength: 80 },
    approvalDescription: { type: "string", maxLength: 512 },
    timeoutMs: { type: "integer", minimum: 1, maximum: 120_000 },
  },
  ["action", "requestId", "expectedRevision"],
);

const revisionSchema = toolSchema(
  {
    action: { type: "string", enum: ["apply"] },
    requestId: requestIdProperty,
    expectedRevision: expectedRevisionProperty,
    summary: { type: "string", maxLength: 4_000 },
    reason: { type: "string", maxLength: 4_000 },
    scope: { type: "string", maxLength: 4_000 },
    categories: {
      type: "array",
      maxItems: 10,
      items: { type: "string", enum: [...FEEDBACK_REVISION_CATEGORIES] },
    },
  },
  ["action", "requestId", "expectedRevision"],
);

const documentSchema = toolSchema(
  {
    action: { type: "string", enum: ["run"] },
    requestId: requestIdProperty,
    expectedRevision: expectedRevisionProperty,
  },
  ["action", "requestId", "expectedRevision"],
);

function ok(flow: FeedbackFlow, state: FeedbackState) {
  return jsonResult({ ok: true, request: publicFeedbackSnapshot(flow, state) });
}

function requirePhase(state: FeedbackState, phase: FeedbackState["phase"]): void {
  if (state.phase !== phase) {
    throw new Error(`feedback request must be in ${phase} phase`);
  }
}

function resolveMutation(params: {
  api: OpenClawPluginApi;
  context: OpenClawPluginToolContext;
  raw: Record<string, unknown>;
}) {
  const taskFlow = requireBoundTaskFlow(params.api, params.context);
  const requestId = requiredRequestId(params.raw.requestId);
  const expectedRevision = requiredRevision(params.raw.expectedRevision);
  const resolved = resolveFeedbackFlow({
    taskFlow,
    context: params.context,
    requestId,
  });
  assertExpectedRevision(resolved.flow, expectedRevision);
  return { taskFlow, ...resolved };
}

function readReviewVerdict(value: unknown): "pass" | "fail" | "needs_revision" {
  if (value === "pass" || value === "fail" || value === "needs_revision") {
    return value;
  }
  throw new Error("reviewVerdict must be one of: pass, fail, needs_revision");
}

function readRevisionCategories(value: unknown): FeedbackRevisionCategory[] {
  const values = boundedStringArray(value, "categories", { maxItems: 10, maxLength: 32 });
  for (const entry of values) {
    if (!(FEEDBACK_REVISION_CATEGORIES as readonly string[]).includes(entry)) {
      throw new Error("categories contains an unsupported value");
    }
  }
  return values as FeedbackRevisionCategory[];
}

function createRequestTool(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext,
): AnyAgentTool {
  return {
    name: "feedback-request",
    label: "Feedback Request",
    description:
      "Create or inspect a session-owned feedback workflow. Mutations use TaskFlow revisions.",
    parameters: requestSchema,
    execute: async (_toolCallId, rawParams) => {
      const raw = asParams(rawParams);
      const action = requiredAction(raw.action, ["create", "get", "status", "history", "latest"]);
      const taskFlow = requireBoundTaskFlow(api, context);
      if (action === "create") {
        const question = boundedText(raw.question, "question", 8_000);
        const title = optionalBoundedText(raw.title, "title", 160);
        const requesterSenderId = optionalBoundedText(
          context.requesterSenderId,
          "requesterSenderId",
          256,
        );
        const now = Date.now();
        const state = assertFeedbackStateSize({
          schemaVersion: 1,
          kind: "feedback-loop",
          ...(requesterSenderId ? { requesterSenderId } : {}),
          ...(title ? { title } : {}),
          question,
          phase: "awaiting_direction",
          directionVersion: 0,
          resultVersion: 0,
          revisionCount: 0,
          history: [
            {
              atMs: now,
              type: "request_created",
              summary: "Feedback request created in the session-owned TaskFlow registry.",
            },
          ],
        });
        const flow = taskFlow.tryCreateManaged({
          controllerId: FEEDBACK_CONTROLLER_ID,
          goal: title ? singleLinePreview(title, 160) : "Feedback request",
          status: "running",
          notifyPolicy: "silent",
          currentStep: "awaiting direction proposal",
          stateJson: state,
          createdAt: now,
          updatedAt: now,
        });
        if (!flow) {
          throw new Error("feedback request could not be persisted");
        }
        return ok(flow, state);
      }

      if (action === "latest") {
        const resolved = findLatestFeedbackFlow({ taskFlow, context });
        return ok(resolved.flow, resolved.state);
      }
      const requestId = requiredRequestId(raw.requestId);
      const resolved = resolveFeedbackFlow({
        taskFlow,
        context,
        requestId,
        includeTerminal: true,
      });
      return ok(resolved.flow, resolved.state);
    },
  };
}

function createDirectionTool(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext,
): AnyAgentTool {
  return {
    name: "feedback-direction",
    label: "Feedback Direction",
    description:
      "Propose a bounded direction or request native allow-once/deny approval for its exact version.",
    parameters: directionSchema,
    execute: async (toolCallId, rawParams, signal) => {
      const raw = asParams(rawParams);
      const action = requiredAction(raw.action, ["propose", "request-approval"]);
      const resolved = resolveMutation({ api, context, raw });
      if (action === "propose") {
        requirePhase(resolved.state, "awaiting_direction");
        const now = Date.now();
        const version = resolved.state.directionVersion + 1;
        const nextState = appendHistory(
          {
            ...resolved.state,
            phase: "direction_approval",
            directionVersion: version,
            direction: {
              version,
              summary: boundedText(raw.summary, "summary", 8_000),
              outline: boundedStringArray(raw.outline, "outline"),
              assumptions: boundedStringArray(raw.assumptions, "assumptions"),
              openQuestions: boundedStringArray(raw.openQuestions, "openQuestions"),
              createdAtMs: now,
            },
          },
          {
            atMs: now,
            type: "direction_proposed",
            summary: "Direction proposal stored; native approval is required.",
            version,
          },
        );
        const flow = requireApplied(
          resolved.taskFlow.setWaiting({
            flowId: resolved.flow.flowId,
            expectedRevision: resolved.flow.revision,
            currentStep: "waiting for direction approval",
            stateJson: nextState,
            waitJson: {
              kind: "feedback-loop-proposal",
              phase: "direction",
              targetVersion: version,
            },
          }),
          "direction proposal",
        );
        return ok(flow, nextState);
      }

      requirePhase(resolved.state, "direction_approval");
      if (!resolved.state.direction) {
        throw new Error("direction approval requires a stored direction");
      }
      const approval = await performFeedbackApproval({
        api,
        taskFlow: resolved.taskFlow,
        context,
        flow: resolved.flow,
        state: resolved.state,
        phase: "direction",
        targetVersion: resolved.state.direction.version,
        toolCallId: boundedText(toolCallId, "toolCallId", 128),
        title:
          optionalBoundedText(raw.approvalTitle, "approvalTitle", 80) ??
          "Approve feedback direction",
        description:
          optionalBoundedText(raw.approvalDescription, "approvalDescription", 512) ??
          `Approve direction v${resolved.state.direction.version}: ${singleLinePreview(resolved.state.direction.summary, 400)}`,
        timeoutMs: raw.timeoutMs,
        signal,
      });
      if (approval.outcome === "retry") {
        const flow = requireApplied(
          resolved.taskFlow.setWaiting({
            flowId: approval.flow.flowId,
            expectedRevision: approval.flow.revision,
            currentStep: "waiting for direction approval",
            stateJson: resolved.state,
            waitJson: {
              kind: "feedback-loop-proposal",
              phase: "direction",
              targetVersion: resolved.state.direction.version,
            },
          }),
          "direction approval retry",
        );
        return ok(flow, resolved.state);
      }
      const nextState = appendHistory(
        {
          ...resolved.state,
          phase: approval.outcome === "allow" ? "executing" : "awaiting_direction",
        },
        {
          type: approval.outcome === "allow" ? "direction_approved" : "direction_approval_denied",
          summary:
            approval.outcome === "allow"
              ? "Exact direction version approved once through the native approval route."
              : "Direction approval denied; a new proposal is required.",
          version: resolved.state.direction.version,
        },
      );
      const flow = requireApplied(
        resolved.taskFlow.resume({
          flowId: approval.flow.flowId,
          expectedRevision: approval.flow.revision,
          status: "running",
          currentStep:
            approval.outcome === "allow"
              ? "executing approved direction"
              : "awaiting direction proposal",
          stateJson: nextState,
        }),
        "direction approval decision",
      );
      return ok(flow, nextState);
    },
  };
}

function createResultTool(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext,
): AnyAgentTool {
  return {
    name: "feedback-result",
    label: "Feedback Result",
    description:
      "Run the result review gate, publish its verdict, or request approval for an exact passed result.",
    parameters: resultSchema,
    execute: async (toolCallId, rawParams, signal) => {
      const raw = asParams(rawParams);
      const action = requiredAction(raw.action, ["start-review", "publish", "request-approval"]);
      const resolved = resolveMutation({ api, context, raw });
      if (action === "start-review") {
        requirePhase(resolved.state, "executing");
        const nextState = appendHistory(
          { ...resolved.state, phase: "reviewing" },
          {
            type: "review_started",
            summary: "Result review started under the current flow revision.",
          },
        );
        const flow = requireApplied(
          resolved.taskFlow.resume({
            flowId: resolved.flow.flowId,
            expectedRevision: resolved.flow.revision,
            status: "running",
            currentStep: "reviewing result",
            stateJson: nextState,
          }),
          "result review admission",
        );
        return ok(flow, nextState);
      }

      if (action === "publish") {
        requirePhase(resolved.state, "reviewing");
        const now = Date.now();
        const verdict = readReviewVerdict(raw.reviewVerdict);
        const version = resolved.state.resultVersion + 1;
        const result: FeedbackResult = {
          version,
          renderedText: boundedText(raw.renderedText, "renderedText", 32_000),
          reviewVerdict: verdict,
          ...(optionalBoundedText(raw.reviewSummary, "reviewSummary", 4_000)
            ? {
                reviewSummary: optionalBoundedText(raw.reviewSummary, "reviewSummary", 4_000)!,
              }
            : {}),
          issues: boundedStringArray(raw.issues, "issues"),
          createdAtMs: now,
        };
        if (verdict === "pass") {
          const nextState = appendHistory(
            {
              ...resolved.state,
              phase: "result_approval",
              resultVersion: version,
              result,
            },
            {
              atMs: now,
              type: "result_published",
              summary: "Review passed; exact result approval is required.",
              version,
            },
          );
          const flow = requireApplied(
            resolved.taskFlow.setWaiting({
              flowId: resolved.flow.flowId,
              expectedRevision: resolved.flow.revision,
              currentStep: "waiting for result approval",
              stateJson: nextState,
              waitJson: {
                kind: "feedback-loop-proposal",
                phase: "result",
                targetVersion: version,
              },
            }),
            "result publication",
          );
          return ok(flow, nextState);
        }

        const revisionIndex = resolved.state.revisionCount + 1;
        const nextState = appendHistory(
          {
            ...resolved.state,
            phase: "revision_required",
            resultVersion: version,
            result,
            revisionCount: revisionIndex,
            revision: {
              index: revisionIndex,
              reason:
                optionalBoundedText(raw.reviewSummary, "reviewSummary", 4_000) ??
                "Result review did not pass.",
              categories: ["missing_content"],
              sourceResultVersion: version,
              createdAtMs: now,
            },
          },
          {
            atMs: now,
            type: "review_failed",
            summary: "Review did not pass; final approval was not opened.",
            version,
          },
        );
        const flow = requireApplied(
          resolved.taskFlow.resume({
            flowId: resolved.flow.flowId,
            expectedRevision: resolved.flow.revision,
            status: "running",
            currentStep: "revision required",
            stateJson: nextState,
          }),
          "result review failure",
        );
        return ok(flow, nextState);
      }

      requirePhase(resolved.state, "result_approval");
      if (!resolved.state.result || resolved.state.result.reviewVerdict !== "pass") {
        throw new Error("only a passed result can request final approval");
      }
      const approval = await performFeedbackApproval({
        api,
        taskFlow: resolved.taskFlow,
        context,
        flow: resolved.flow,
        state: resolved.state,
        phase: "result",
        targetVersion: resolved.state.result.version,
        toolCallId: boundedText(toolCallId, "toolCallId", 128),
        title:
          optionalBoundedText(raw.approvalTitle, "approvalTitle", 80) ?? "Approve feedback result",
        description:
          optionalBoundedText(raw.approvalDescription, "approvalDescription", 512) ??
          `Approve reviewed result v${resolved.state.result.version}.`,
        timeoutMs: raw.timeoutMs,
        signal,
      });
      if (approval.outcome === "retry") {
        const flow = requireApplied(
          resolved.taskFlow.setWaiting({
            flowId: approval.flow.flowId,
            expectedRevision: approval.flow.revision,
            currentStep: "waiting for result approval",
            stateJson: resolved.state,
            waitJson: {
              kind: "feedback-loop-proposal",
              phase: "result",
              targetVersion: resolved.state.result.version,
            },
          }),
          "result approval retry",
        );
        return ok(flow, resolved.state);
      }
      if (approval.outcome === "allow") {
        const nextState = appendHistory(
          { ...resolved.state, phase: "done" },
          {
            type: "result_approved",
            summary: "Exact passed result version approved once; workflow completed.",
            version: resolved.state.result.version,
          },
        );
        const flow = requireApplied(
          resolved.taskFlow.finish({
            flowId: approval.flow.flowId,
            expectedRevision: approval.flow.revision,
            stateJson: nextState,
          }),
          "result approval completion",
        );
        return ok(flow, nextState);
      }

      const now = Date.now();
      const revisionIndex = resolved.state.revisionCount + 1;
      const nextState = appendHistory(
        {
          ...resolved.state,
          phase: "revision_required",
          revisionCount: revisionIndex,
          revision: {
            index: revisionIndex,
            reason: "Final result approval was denied.",
            categories: ["scope"],
            sourceResultVersion: resolved.state.result.version,
            createdAtMs: now,
          },
        },
        {
          atMs: now,
          type: "result_approval_denied",
          summary: "Result approval denied; revision is required.",
          version: resolved.state.result.version,
        },
      );
      const flow = requireApplied(
        resolved.taskFlow.resume({
          flowId: approval.flow.flowId,
          expectedRevision: approval.flow.revision,
          status: "running",
          currentStep: "revision required",
          stateJson: nextState,
        }),
        "result approval denial",
      );
      return ok(flow, nextState);
    },
  };
}

function createRevisionTool(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext,
): AnyAgentTool {
  return {
    name: "feedback-revision",
    label: "Feedback Revision",
    description: "Apply bounded revision guidance before returning the workflow to execution.",
    parameters: revisionSchema,
    execute: async (_toolCallId, rawParams) => {
      const raw = asParams(rawParams);
      requiredAction(raw.action, ["apply"]);
      const resolved = resolveMutation({ api, context, raw });
      requirePhase(resolved.state, "revision_required");
      const summary = optionalBoundedText(raw.summary, "summary", 4_000);
      const reason = optionalBoundedText(raw.reason, "reason", 4_000);
      const scope = optionalBoundedText(raw.scope, "scope", 4_000);
      const categories = readRevisionCategories(raw.categories);
      if (!summary && !reason && !scope && categories.length === 0) {
        throw new Error("revision apply requires summary, reason, scope, or categories");
      }
      const now = Date.now();
      const nextState = appendHistory(
        {
          ...resolved.state,
          phase: "executing",
          revision: {
            index: Math.max(1, resolved.state.revisionCount),
            ...(summary ? { summary } : {}),
            ...(reason ? { reason } : {}),
            ...(scope ? { scope } : {}),
            categories,
            ...(resolved.state.resultVersion > 0
              ? { sourceResultVersion: resolved.state.resultVersion }
              : {}),
            createdAtMs: now,
          },
        },
        {
          atMs: now,
          type: "revision_applied",
          summary: "Revision guidance applied; workflow returned to execution.",
          ...(resolved.state.resultVersion > 0 ? { version: resolved.state.resultVersion } : {}),
        },
      );
      const flow = requireApplied(
        resolved.taskFlow.resume({
          flowId: resolved.flow.flowId,
          expectedRevision: resolved.flow.revision,
          status: "running",
          currentStep: "executing approved direction with revision",
          stateJson: nextState,
        }),
        "revision application",
      );
      return ok(flow, nextState);
    },
  };
}

function createDocumentTool(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext,
): AnyAgentTool {
  return {
    name: "feedback-document",
    label: "Feedback Document",
    description: "Run the session-bound two-call document worker under one 120-second deadline.",
    parameters: documentSchema,
    execute: async (_toolCallId, rawParams, signal) => {
      const raw = asParams(rawParams);
      requiredAction(raw.action, ["run"]);
      const resolved = resolveMutation({ api, context, raw });
      requirePhase(resolved.state, "executing");
      const result = await runFeedbackDocument({
        api,
        taskFlow: resolved.taskFlow,
        flow: resolved.flow,
        state: resolved.state,
        signal,
      });
      return ok(result.flow, result.state);
    },
  };
}

export function createFeedbackTools(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext,
): AnyAgentTool[] {
  return [
    createRequestTool(api, context),
    createDirectionTool(api, context),
    createResultTool(api, context),
    createRevisionTool(api, context),
    createDocumentTool(api, context),
  ];
}
