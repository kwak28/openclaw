import { Type } from "@sinclair/typebox";
import type { AnyAgentTool, OpenClawPluginToolContext } from "../api.js";
import { buildRevisionApplication } from "./revision-adapter.js";
import type { FeedbackLoopStoreApi } from "./store.js";
import {
  buildToolResult,
  readOptionalRevisionCategories,
  readOptionalString,
  readRequiredString,
  requestIdSchema,
  resolveSnapshotOrThrow,
} from "./tool-shared.js";

const FeedbackRevisionToolSchema = Type.Object(
  {
    action: Type.Literal("apply", { description: "Apply a revision request and re-enter execution." }),
    requestId: requestIdSchema(),
    summary: Type.Optional(Type.String({ description: "Short summary of what will change in the revision." })),
    reason: Type.Optional(Type.String({ description: "Optional detailed revision reason." })),
    revisionScope: Type.Optional(
      Type.String({ description: "Optional targeted revision scope, usually copied from result rejection." }),
    ),
    categories: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Optional structured revision categories such as scope, tone, structure, missing_content, or factual_issue.",
      }),
    ),
  },
  { additionalProperties: false },
);

type FeedbackRevisionToolParams = {
  action?: unknown;
  requestId?: unknown;
  summary?: unknown;
  reason?: unknown;
  revisionScope?: unknown;
  categories?: unknown;
};

export function createFeedbackRevisionTool(params: {
  store: FeedbackLoopStoreApi;
  context?: OpenClawPluginToolContext;
}): AnyAgentTool {
  return {
    name: "feedback-revision",
    label: "Feedback Revision",
    description:
      "Record a requested revision and move the current request back into execution without resetting history.",
    parameters: FeedbackRevisionToolSchema,
    execute: async (_toolCallId, rawParams: FeedbackRevisionToolParams) => {
      const action = readRequiredString(rawParams.action, "action");
      if (action !== "apply") {
        throw new Error("action must be apply");
      }
      const snapshot = await resolveSnapshotOrThrow({
        store: params.store,
        context: params.context,
        requestId: readOptionalString(rawParams.requestId),
      });
      const revision = buildRevisionApplication({
        snapshot,
        summary: readOptionalString(rawParams.summary),
        reason: readOptionalString(rawParams.reason),
        revisionScope: readOptionalString(rawParams.revisionScope),
        categories: readOptionalRevisionCategories(rawParams.categories, "categories"),
      });
      const updated = await params.store.applyRevision({
        requestId: snapshot.request.id,
        summary: revision.summary,
        reason: revision.reason,
        ...(revision.scope ? { scope: revision.scope } : {}),
        categories: revision.categories,
        ...(revision.sourceResultVersion
          ? { sourceResultVersion: revision.sourceResultVersion }
          : {}),
      });
      return buildToolResult("Applied the revision request and moved the workflow back into execution.", updated);
    },
  };
}
