import { Type } from "@sinclair/typebox";
import type { AnyAgentTool, OpenClawPluginToolContext } from "../api.js";
import type { FeedbackLoopStoreApi } from "./store.js";
import {
  buildToolResult,
  readOptionalString,
  readRequiredString,
  requestIdSchema,
  resolveSnapshotOrThrow,
} from "./tool-shared.js";

const FeedbackRequestToolSchema = Type.Object(
  {
    action: Type.Union(
      [
        Type.Literal("create"),
        Type.Literal("get"),
        Type.Literal("status"),
        Type.Literal("history"),
        Type.Literal("latest"),
      ],
      { description: "Request action to perform." },
    ),
    requestId: requestIdSchema(),
    question: Type.Optional(Type.String({ description: "Original user question." })),
    title: Type.Optional(Type.String({ description: "Optional short title." })),
  },
  { additionalProperties: false },
);

type FeedbackRequestToolParams = {
  action?: unknown;
  requestId?: unknown;
  question?: unknown;
  title?: unknown;
};

function requireSessionContext(context: OpenClawPluginToolContext | undefined): {
  sessionKey: string;
  agentId: string;
  userId?: string;
} {
  const sessionKey = context?.sessionKey?.trim();
  if (!sessionKey) {
    throw new Error("feedback-request requires tool context with a sessionKey");
  }
  return {
    sessionKey,
    agentId: context?.agentId?.trim() || "main",
    ...(context?.requesterSenderId ? { userId: context.requesterSenderId } : {}),
  };
}

export function createFeedbackRequestTool(params: {
  store: FeedbackLoopStoreApi;
  context?: OpenClawPluginToolContext;
}): AnyAgentTool {
  return {
    name: "feedback-request",
    label: "Feedback Request",
    description:
      "Create, inspect, and retrieve the current approval-driven workflow request for this session.",
    parameters: FeedbackRequestToolSchema,
    execute: async (_toolCallId, rawParams: FeedbackRequestToolParams) => {
      const action = readRequiredString(rawParams.action, "action");
      if (action === "create") {
        const context = requireSessionContext(params.context);
        const snapshot = await params.store.createRequest({
          agentId: context.agentId,
          sessionKey: context.sessionKey,
          ...(context.userId ? { userId: context.userId } : {}),
          question: readRequiredString(rawParams.question, "question"),
          ...(readOptionalString(rawParams.title) ? { title: readOptionalString(rawParams.title) } : {}),
        });
        return buildToolResult("Created feedback request.", snapshot);
      }

      if (action === "latest") {
        const context = requireSessionContext(params.context);
        const snapshot = await params.store.resolveRequest({ sessionKey: context.sessionKey });
        return buildToolResult("Resolved latest active feedback request.", snapshot);
      }

      if (action === "get" || action === "status" || action === "history") {
        const snapshot = await resolveSnapshotOrThrow({
          store: params.store,
          context: params.context,
          requestId: readOptionalString(rawParams.requestId),
          includeClosed: true,
        });
        return buildToolResult(
          action === "history" ? "Loaded feedback request history." : "Loaded feedback request.",
          snapshot,
        );
      }

      throw new Error("action must be one of: create, get, status, history, latest");
    },
  };
}
