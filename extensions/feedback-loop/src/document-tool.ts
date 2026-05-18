import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Type } from "@sinclair/typebox";
import { normalizeOptionalString } from "openclaw/plugin-sdk/text-runtime";
import type { AnyAgentTool, OpenClawPluginApi, OpenClawPluginToolContext } from "../api.js";
import type { FeedbackLoopStoreApi } from "./store.js";
import {
  readOptionalBoolean,
  readOptionalInteger,
  readOptionalString,
  requestIdSchema,
  resolveSnapshotOrThrow,
  summarizeSnapshot,
} from "./tool-shared.js";
import type { FeedbackRequestSnapshot, FeedbackReviewVerdict } from "./types.js";

type EmbeddedRunPayload = {
  text?: string;
  isError?: boolean;
};

type EmbeddedRunResult = {
  payloads?: EmbeddedRunPayload[];
};

export type DocumentSection = {
  heading: string;
  body: string;
};

export type DocumentDraft = {
  title: string;
  summary?: string;
  audience?: string;
  tone?: string;
  sections: DocumentSection[];
};

export type DocumentReview = {
  reviewVerdict: FeedbackReviewVerdict;
  reviewSummary: string;
  issues: string[];
};

type FeedbackDocumentToolParams = {
  action?: unknown;
  requestId?: unknown;
  provider?: unknown;
  model?: unknown;
  authProfileId?: unknown;
  timeoutMs?: unknown;
  maxTokens?: unknown;
  reviewProvider?: unknown;
  reviewModel?: unknown;
  reviewAuthProfileId?: unknown;
  reviewTimeoutMs?: unknown;
  reviewMaxTokens?: unknown;
  publishResult?: unknown;
};

const FeedbackDocumentToolSchema = Type.Object(
  {
    action: Type.Literal("run", {
      description:
        "Generate a document or planning draft from the approved direction, run an internal review, and optionally publish the result.",
    }),
    requestId: requestIdSchema(),
    provider: Type.Optional(Type.String({ description: "Optional provider override for the draft run." })),
    model: Type.Optional(Type.String({ description: "Optional model override for the draft run." })),
    authProfileId: Type.Optional(
      Type.String({ description: "Optional auth profile override for the draft run." }),
    ),
    timeoutMs: Type.Optional(
      Type.Integer({ minimum: 1, description: "Optional timeout for the draft run in milliseconds." }),
    ),
    maxTokens: Type.Optional(
      Type.Integer({ minimum: 1, description: "Optional maxTokens override for the draft run." }),
    ),
    reviewProvider: Type.Optional(
      Type.String({ description: "Optional provider override for the review run." }),
    ),
    reviewModel: Type.Optional(Type.String({ description: "Optional model override for the review run." })),
    reviewAuthProfileId: Type.Optional(
      Type.String({ description: "Optional auth profile override for the review run." }),
    ),
    reviewTimeoutMs: Type.Optional(
      Type.Integer({ minimum: 1, description: "Optional timeout for the review run in milliseconds." }),
    ),
    reviewMaxTokens: Type.Optional(
      Type.Integer({ minimum: 1, description: "Optional maxTokens override for the review run." }),
    ),
    publishResult: Type.Optional(
      Type.Boolean({
        description:
          "When true (default), stores the generated draft as the next result version and moves the workflow to result approval.",
      }),
    ),
  },
  { additionalProperties: false },
);

function stripCodeFences(s: string): string {
  const trimmed = s.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (match) {
    return (match[1] ?? "").trim();
  }
  return trimmed;
}

function collectText(payloads: EmbeddedRunPayload[] | undefined): string {
  return (payloads ?? [])
    .filter((payload) => !payload.isError && typeof payload.text === "string")
    .map((payload) => payload.text ?? "")
    .join("\n")
    .trim();
}

function toRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function parseDraftOutput(value: unknown): DocumentDraft {
  const record = toRecord(value, "document draft");
  const title = normalizeOptionalString(record.title);
  const sectionsRaw = record.sections;
  if (!Array.isArray(sectionsRaw) || sectionsRaw.length === 0) {
    throw new Error("document draft must include at least one section");
  }
  const sections: DocumentSection[] = [];
  for (const section of sectionsRaw) {
    const sectionRecord = toRecord(section, "document section");
    const heading = normalizeOptionalString(sectionRecord.heading);
    const body = normalizeOptionalString(sectionRecord.body);
    if (!heading || !body) {
      throw new Error("each document section must include heading and body");
    }
    sections.push({ heading, body });
  }
  if (!title) {
    throw new Error("document draft must include a title");
  }
  return {
    title,
    ...(normalizeOptionalString(record.summary) ? { summary: normalizeOptionalString(record.summary) } : {}),
    ...(normalizeOptionalString(record.audience)
      ? { audience: normalizeOptionalString(record.audience) }
      : {}),
    ...(normalizeOptionalString(record.tone) ? { tone: normalizeOptionalString(record.tone) } : {}),
    sections,
  };
}

function parseReviewOutput(value: unknown): DocumentReview {
  const record = toRecord(value, "document review");
  const reviewVerdict = normalizeOptionalString(record.reviewVerdict);
  if (reviewVerdict !== "pass" && reviewVerdict !== "fail" && reviewVerdict !== "needs_revision") {
    throw new Error("document review must include reviewVerdict of pass, fail, or needs_revision");
  }
  const reviewSummary = normalizeOptionalString(record.reviewSummary);
  if (!reviewSummary) {
    throw new Error("document review must include reviewSummary");
  }
  const issuesRaw = Array.isArray(record.issues) ? record.issues : [];
  const issues = issuesRaw
    .filter((issue) => typeof issue === "string")
    .map((issue) => issue.trim())
    .filter(Boolean);
  return {
    reviewVerdict,
    reviewSummary,
    issues,
  };
}

function resolveProviderModel(api: OpenClawPluginApi, overrides: {
  provider?: string;
  model?: string;
}) {
  const defaultsModel = api.config?.agents?.defaults?.model;
  const primary =
    typeof defaultsModel === "string"
      ? normalizeOptionalString(defaultsModel)
      : normalizeOptionalString(defaultsModel?.primary);
  const defaultProvider =
    typeof primary === "string" ? normalizeOptionalString(primary.split("/")[0]) : undefined;
  const defaultModel =
    typeof primary === "string"
      ? normalizeOptionalString(primary.split("/").slice(1).join("/"))
      : undefined;
  const provider = normalizeOptionalString(overrides.provider) ?? defaultProvider;
  const model = normalizeOptionalString(overrides.model) ?? defaultModel;
  if (!provider || !model) {
    throw new Error(
      `provider/model could not be resolved (provider=${provider ?? ""}, model=${model ?? ""})`,
    );
  }
  return { provider, model };
}

async function runEmbeddedJsonTask(params: {
  api: OpenClawPluginApi;
  context?: OpenClawPluginToolContext;
  prompt: string;
  input: unknown;
  provider?: string;
  model?: string;
  authProfileId?: string;
  timeoutMs?: number;
  maxTokens?: number;
  runLabel: string;
}): Promise<{ json: unknown; provider: string; model: string }> {
  let inputJson: string;
  try {
    inputJson = JSON.stringify(params.input ?? null, null, 2);
  } catch {
    throw new Error("document task input must be JSON-serializable");
  }

  const { provider, model } = resolveProviderModel(params.api, {
    provider: params.provider,
    model: params.model,
  });
  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? Math.trunc(params.timeoutMs)
      : 30_000;
  const maxTokens =
    typeof params.maxTokens === "number" && Number.isFinite(params.maxTokens) && params.maxTokens > 0
      ? Math.trunc(params.maxTokens)
      : undefined;

  const fullPrompt = [
    "You are a JSON-only function.",
    "Return ONLY valid JSON.",
    "Do not wrap the JSON in markdown fences.",
    "Do not include commentary.",
    "Do not call tools.",
    "",
    "TASK:",
    params.prompt,
    "",
    "INPUT_JSON:",
    inputJson,
  ].join("\n");

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-feedback-document-"));
  try {
    const sessionId = `${params.runLabel}-${randomUUID()}`;
    const sessionFile = path.join(tmpDir, "session.json");
    const result = (await params.api.runtime.agent.runEmbeddedPiAgent({
      sessionId,
      sessionFile,
      workspaceDir:
        params.context?.workspaceDir ?? params.api.config?.agents?.defaults?.workspace ?? process.cwd(),
      config: params.api.config,
      prompt: fullPrompt,
      timeoutMs,
      runId: `${params.runLabel}-${Date.now()}`,
      provider,
      model,
      ...(normalizeOptionalString(params.authProfileId)
        ? {
            authProfileId: normalizeOptionalString(params.authProfileId),
            authProfileIdSource: "user" as const,
          }
        : {}),
      ...(maxTokens ? { streamParams: { maxTokens } } : {}),
      disableTools: true,
    })) as EmbeddedRunResult;
    const text = collectText(result.payloads);
    if (!text) {
      throw new Error("embedded document task returned empty output");
    }
    let json: unknown;
    try {
      json = JSON.parse(stripCodeFences(text));
    } catch {
      throw new Error("embedded document task returned invalid JSON");
    }
    return { json, provider, model };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function buildDraftPrompt(): string {
  return [
    "Draft a user-facing document or planning artifact from the approved direction.",
    "Use the approved direction as the source of truth.",
    "If previousResult is present, treat it as the base draft instead of starting from scratch.",
    "If there is revision feedback, preserve unaffected parts and only change what the revision requires.",
    "Make the draft specific, usable, and cleanly structured.",
    "Return a JSON object with this shape:",
    '{ "title": string, "summary": string?, "audience": string?, "tone": string?, "sections": [{ "heading": string, "body": string }] }',
    "The sections should be in presentation order.",
    "Do not return markdown fences.",
  ].join(" ");
}

function buildReviewPrompt(): string {
  return [
    "Review the draft against the approved direction and any revision notes.",
    "Be strict about completeness, structure, audience fit, and tone.",
    "Return a JSON object with this shape:",
    '{ "reviewVerdict": "pass" | "needs_revision" | "fail", "reviewSummary": string, "issues": string[] }',
    "Keep issues short and actionable.",
  ].join(" ");
}

function buildRenderedText(draft: DocumentDraft): string {
  const lines: string[] = [`# ${draft.title}`];
  if (draft.summary) {
    lines.push("", draft.summary);
  }
  for (const section of draft.sections) {
    lines.push("", `## ${section.heading}`, "", section.body);
  }
  return lines.join("\n");
}

function buildDraftInput(snapshot: FeedbackRequestSnapshot) {
  const currentDirection =
    snapshot.directions.find(
      (direction) => direction.version === snapshot.request.currentDirectionVersion,
      ) ?? snapshot.directions.at(-1);
  if (!currentDirection) {
    throw new Error("no approved direction found for document execution");
  }
  const latestRevision = snapshot.revisions.at(-1);
  const latestResult =
    snapshot.results.find((result) => result.version === snapshot.request.currentResultVersion) ??
    snapshot.results.at(-1);
  const latestResultDecision =
    snapshot.resultDecisions
      .toReversed()
      .find(
        (decision) =>
          decision.resultVersion === snapshot.request.currentResultVersion &&
          decision.decision === "reject",
      ) ?? snapshot.resultDecisions.toReversed().find((decision) => decision.decision === "reject");
  return {
    requestId: snapshot.request.id,
    title: snapshot.request.title ?? null,
    originalQuestion: snapshot.request.originalQuestion,
    direction: {
      version: currentDirection.version,
      summary: currentDirection.summary,
      outline: currentDirection.outline,
      assumptions: currentDirection.assumptions,
      openQuestions: currentDirection.openQuestions,
    },
    latestRevision: latestRevision
      ? {
          index: latestRevision.index,
          summary: latestRevision.summary ?? null,
          reason: latestRevision.reason ?? null,
          scope: latestRevision.scope ?? null,
          categories: latestRevision.categories,
          sourceResultVersion: latestRevision.sourceResultVersion ?? null,
        }
      : null,
    previousResult: latestResult
      ? {
          version: latestResult.version,
          renderedText: latestResult.renderedText,
          content: latestResult.content ?? null,
          reviewSummary: latestResult.reviewSummary ?? null,
          reviewVerdict: latestResult.reviewVerdict ?? null,
          issues: latestResult.issues,
        }
      : null,
    latestResultDecision: latestResultDecision
      ? {
          resultVersion: latestResultDecision.resultVersion,
          reason: latestResultDecision.reason ?? null,
          revisionScope: latestResultDecision.revisionScope ?? null,
          revisionCategories: latestResultDecision.revisionCategories,
        }
      : null,
    existingResultCount: snapshot.results.length,
  };
}

function buildReviewInput(snapshot: FeedbackRequestSnapshot, draft: DocumentDraft, renderedText: string) {
  const currentDirection =
    snapshot.directions.find(
      (direction) => direction.version === snapshot.request.currentDirectionVersion,
    ) ?? snapshot.directions.at(-1);
  const latestRevision = snapshot.revisions.at(-1);
  return {
    requestId: snapshot.request.id,
    originalQuestion: snapshot.request.originalQuestion,
    direction: currentDirection
      ? {
          summary: currentDirection.summary,
          outline: currentDirection.outline,
          assumptions: currentDirection.assumptions,
          openQuestions: currentDirection.openQuestions,
        }
      : null,
    latestRevision: latestRevision
      ? {
          summary: latestRevision.summary ?? null,
          reason: latestRevision.reason ?? null,
          scope: latestRevision.scope ?? null,
          categories: latestRevision.categories,
        }
      : null,
    draft,
    renderedText,
  };
}

function buildResultContent(params: {
  snapshot: FeedbackRequestSnapshot;
  draft: DocumentDraft;
}) {
  return {
    kind: "document_draft",
    title: params.draft.title,
    ...(params.draft.summary ? { summary: params.draft.summary } : {}),
    ...(params.draft.audience ? { audience: params.draft.audience } : {}),
    ...(params.draft.tone ? { tone: params.draft.tone } : {}),
    sections: params.draft.sections,
    metadata: {
      requestId: params.snapshot.request.id,
      directionVersion: params.snapshot.request.currentDirectionVersion,
      revisionIndex: params.snapshot.revisions.at(-1)?.index ?? 0,
    },
  };
}

export type FeedbackDocumentRunResult = {
  snapshot: FeedbackRequestSnapshot;
  draft: DocumentDraft;
  review: DocumentReview;
  renderedText: string;
  draftModel: { provider: string; model: string };
  reviewModel: { provider: string; model: string };
  published: boolean;
};

export function buildFeedbackDocumentToolResult(params: {
  message: string;
  result: FeedbackDocumentRunResult;
}) {
  return {
    content: [
      {
        type: "text" as const,
        text: `${params.message}\n\n${JSON.stringify(
          {
            ...summarizeSnapshot(params.result.snapshot),
            generatedDocument: {
              title: params.result.draft.title,
              sectionCount: params.result.draft.sections.length,
              reviewVerdict: params.result.review.reviewVerdict,
            },
          },
          null,
          2,
        )}`,
      },
    ],
    details: {
      request: params.result.snapshot.request,
      directions: params.result.snapshot.directions,
      directionDecisions: params.result.snapshot.directionDecisions,
      revisions: params.result.snapshot.revisions,
      results: params.result.snapshot.results,
      resultDecisions: params.result.snapshot.resultDecisions,
      approvals: params.result.snapshot.approvals,
      document: {
        draft: params.result.draft,
        renderedText: params.result.renderedText,
        review: params.result.review,
        draftModel: params.result.draftModel,
        reviewModel: params.result.reviewModel,
      },
    },
  };
}

export async function runFeedbackDocumentWorkflow(params: {
  api: OpenClawPluginApi;
  store: FeedbackLoopStoreApi;
  context?: OpenClawPluginToolContext;
  snapshot: FeedbackRequestSnapshot;
  provider?: string;
  model?: string;
  authProfileId?: string;
  timeoutMs?: number;
  maxTokens?: number;
  reviewProvider?: string;
  reviewModel?: string;
  reviewAuthProfileId?: string;
  reviewTimeoutMs?: number;
  reviewMaxTokens?: number;
  publishResult?: boolean;
}): Promise<FeedbackDocumentRunResult> {
  if (
    params.snapshot.request.status !== "EXECUTING" &&
    params.snapshot.request.status !== "INTERNAL_REVIEW"
  ) {
    throw new Error(
      `feedback-document run requires request status EXECUTING or INTERNAL_REVIEW (got ${params.snapshot.request.status})`,
    );
  }

  const draftRun = await runEmbeddedJsonTask({
    api: params.api,
    context: params.context,
    prompt: buildDraftPrompt(),
    input: buildDraftInput(params.snapshot),
    provider: params.provider,
    model: params.model,
    authProfileId: params.authProfileId,
    timeoutMs: params.timeoutMs,
    maxTokens: params.maxTokens,
    runLabel: "feedback-document-draft",
  });
  const draft = parseDraftOutput(draftRun.json);
  const renderedText = buildRenderedText(draft);

  const reviewRun = await runEmbeddedJsonTask({
    api: params.api,
    context: params.context,
    prompt: buildReviewPrompt(),
    input: buildReviewInput(params.snapshot, draft, renderedText),
    provider: params.reviewProvider ?? params.provider,
    model: params.reviewModel ?? params.model,
    authProfileId: params.reviewAuthProfileId ?? params.authProfileId,
    timeoutMs: params.reviewTimeoutMs ?? params.timeoutMs,
    maxTokens: params.reviewMaxTokens ?? params.maxTokens,
    runLabel: "feedback-document-review",
  });
  const review = parseReviewOutput(reviewRun.json);

  const publishResult = params.publishResult !== false;
  let updatedSnapshot = params.snapshot;
  if (publishResult) {
    if (updatedSnapshot.request.status === "EXECUTING") {
      updatedSnapshot = await params.store.startReview({ requestId: updatedSnapshot.request.id });
    }
    updatedSnapshot = await params.store.publishResult({
      requestId: updatedSnapshot.request.id,
      renderedText,
      content: buildResultContent({ snapshot: updatedSnapshot, draft }),
      reviewSummary: review.reviewSummary,
      reviewVerdict: review.reviewVerdict,
      issues: review.issues,
    });
  }

  return {
    snapshot: updatedSnapshot,
    draft,
    review,
    renderedText,
    draftModel: { provider: draftRun.provider, model: draftRun.model },
    reviewModel: { provider: reviewRun.provider, model: reviewRun.model },
    published: publishResult,
  };
}

export function createFeedbackDocumentTool(params: {
  api: OpenClawPluginApi;
  store: FeedbackLoopStoreApi;
  context?: OpenClawPluginToolContext;
}): AnyAgentTool {
  return {
    name: "feedback-document",
    label: "Feedback Document",
    description:
      "Run the document/planning draft worker for an approved feedback-loop request, perform internal review, and publish the result.",
    parameters: FeedbackDocumentToolSchema,
    execute: async (_toolCallId, rawParams: FeedbackDocumentToolParams) => {
      const action = readOptionalString(rawParams.action) ?? "run";
      if (action !== "run") {
        throw new Error("action must be run");
      }
      const snapshot = await resolveSnapshotOrThrow({
        store: params.store,
        context: params.context,
        requestId: readOptionalString(rawParams.requestId),
      });
      const result = await runFeedbackDocumentWorkflow({
        api: params.api,
        store: params.store,
        context: params.context,
        snapshot,
        provider: readOptionalString(rawParams.provider),
        model: readOptionalString(rawParams.model),
        authProfileId: readOptionalString(rawParams.authProfileId),
        timeoutMs: readOptionalInteger(rawParams.timeoutMs, "timeoutMs"),
        maxTokens: readOptionalInteger(rawParams.maxTokens, "maxTokens"),
        reviewProvider: readOptionalString(rawParams.reviewProvider),
        reviewModel: readOptionalString(rawParams.reviewModel),
        reviewAuthProfileId: readOptionalString(rawParams.reviewAuthProfileId),
        reviewTimeoutMs: readOptionalInteger(rawParams.reviewTimeoutMs, "reviewTimeoutMs"),
        reviewMaxTokens: readOptionalInteger(rawParams.reviewMaxTokens, "reviewMaxTokens"),
        publishResult: readOptionalBoolean(rawParams.publishResult, "publishResult"),
      });

      return buildFeedbackDocumentToolResult({
        message: result.published
          ? "Generated, reviewed, and published the document draft for result approval."
          : "Generated and reviewed the document draft without publishing it to the workflow state.",
        result,
      });
    },
  };
}
