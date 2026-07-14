import crypto from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  appendHistory,
  assertFeedbackStateSize,
  type BoundTaskFlow,
  boundedStringArray,
  boundedText,
  type FeedbackFlow,
  type FeedbackResult,
  type FeedbackReviewVerdict,
  type FeedbackState,
  parseFeedbackState,
  requireApplied,
} from "./state.js";

const DOCUMENT_DEADLINE_MS = 120_000;

type DraftPayload = {
  renderedText: string;
};

type ReviewPayload = {
  reviewVerdict: FeedbackReviewVerdict;
  reviewSummary?: string;
  issues: string[];
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
  if (!isObject(parsed)) {
    throw new Error(`${label} returned an invalid object`);
  }
  return parsed;
}

function parseDraft(text: string): DraftPayload {
  const parsed = parseJsonObject(text, "document draft worker");
  if (!hasOnlyKeys(parsed, ["renderedText"])) {
    throw new Error("document draft worker returned an invalid object");
  }
  return {
    renderedText: boundedText(parsed.renderedText, "renderedText", 32_000),
  };
}

function parseReview(text: string): ReviewPayload {
  const parsed = parseJsonObject(text, "document review worker");
  if (!hasOnlyKeys(parsed, ["reviewVerdict", "reviewSummary", "issues"])) {
    throw new Error("document review worker returned an invalid object");
  }
  if (
    parsed.reviewVerdict !== "pass" &&
    parsed.reviewVerdict !== "fail" &&
    parsed.reviewVerdict !== "needs_revision"
  ) {
    throw new Error("document review worker returned an invalid verdict");
  }
  if (!Array.isArray(parsed.issues)) {
    throw new Error("document review worker returned invalid issues");
  }
  const reviewSummary =
    parsed.reviewSummary === undefined
      ? undefined
      : boundedText(parsed.reviewSummary, "reviewSummary", 4_000);
  return {
    reviewVerdict: parsed.reviewVerdict,
    ...(reviewSummary ? { reviewSummary } : {}),
    issues: boundedStringArray(parsed.issues, "issues", { maxItems: 40, maxLength: 500 }),
  };
}

function buildDraftPrompt(state: FeedbackState): string {
  const input = {
    question: state.question,
    title: state.title,
    approvedDirection: state.direction,
    previousResult: state.result?.renderedText,
    revisionRequest: state.revision,
  };
  return [
    "Create the requested document from the approved direction.",
    'Return only strict JSON with exactly this shape: {"renderedText": string}.',
    "Do not include markdown fences or commentary outside the JSON object.",
    "INPUT_JSON:",
    JSON.stringify(input),
  ].join("\n");
}

function buildReviewPrompt(state: FeedbackState, draft: DraftPayload): string {
  const input = {
    question: state.question,
    approvedDirection: state.direction,
    revisionRequest: state.revision,
    renderedText: draft.renderedText,
  };
  return [
    "Review the draft strictly against the approved direction.",
    "Return only strict JSON with exactly this shape:",
    '{"reviewVerdict":"pass"|"fail"|"needs_revision","reviewSummary"?:string,"issues":string[]}.',
    "A missing requirement must not receive pass.",
    "Do not include markdown fences or commentary outside the JSON object.",
    "INPUT_JSON:",
    JSON.stringify(input),
  ].join("\n");
}

function createDeadlineSignal(parent?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parent?.reason ?? new Error("document worker cancelled"));
  if (parent?.aborted) {
    onAbort();
  } else {
    parent?.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new Error("document worker deadline exceeded"));
  }, DOCUMENT_DEADLINE_MS);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

function ensureNotAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }
  throw signal.reason instanceof Error ? signal.reason : new Error("document worker cancelled");
}

function restoreExecutingAfterFailure(params: {
  taskFlow: BoundTaskFlow;
  flowId: string;
  documentRunId: string;
}): void {
  const current = params.taskFlow.get(params.flowId);
  if (!current || current.controllerId !== "feedback-loop") {
    return;
  }
  let state: FeedbackState;
  try {
    state = parseFeedbackState(current.stateJson);
  } catch {
    return;
  }
  if (state.phase !== "document_running" || state.documentRunId !== params.documentRunId) {
    return;
  }
  const next = appendHistory(
    {
      ...state,
      phase: "executing",
      documentRunId: undefined,
    },
    {
      type: "document_failed",
      summary: "Document worker failed; execution was restored for a safe retry.",
    },
  );
  params.taskFlow.resume({
    flowId: current.flowId,
    expectedRevision: current.revision,
    status: "running",
    currentStep: "executing approved direction",
    stateJson: next,
  });
}

export async function runFeedbackDocument(params: {
  api: OpenClawPluginApi;
  taskFlow: BoundTaskFlow;
  flow: FeedbackFlow;
  state: FeedbackState;
  signal?: AbortSignal;
}): Promise<{ flow: FeedbackFlow; state: FeedbackState }> {
  ensureNotAborted(params.signal);
  if (params.state.phase !== "executing" || !params.state.direction) {
    throw new Error("document worker requires an approved direction in execution");
  }
  const documentRunId = crypto.randomUUID();
  const admittedState = appendHistory(
    assertFeedbackStateSize({
      ...params.state,
      phase: "document_running",
      documentRunId,
    }),
    {
      type: "document_started",
      summary: "Document worker admitted under the current flow revision.",
    },
  );
  const admittedFlow = requireApplied(
    params.taskFlow.resume({
      flowId: params.flow.flowId,
      expectedRevision: params.flow.revision,
      status: "running",
      currentStep: "running bounded document worker",
      stateJson: admittedState,
    }),
    "document worker admission",
  );

  const deadline = createDeadlineSignal(params.signal);
  try {
    const draftCompletion = await params.api.runtime.llm.complete({
      messages: [{ role: "user", content: buildDraftPrompt(params.state) }],
      purpose: "feedback-loop.document.draft",
      maxTokens: 5_000,
      signal: deadline.signal,
    });
    ensureNotAborted(deadline.signal);
    const draft = parseDraft(draftCompletion.text);

    const reviewCompletion = await params.api.runtime.llm.complete({
      messages: [{ role: "user", content: buildReviewPrompt(params.state, draft) }],
      purpose: "feedback-loop.document.review",
      maxTokens: 1_500,
      signal: deadline.signal,
    });
    ensureNotAborted(deadline.signal);
    const review = parseReview(reviewCompletion.text);
    const now = Date.now();
    const result: FeedbackResult = {
      version: params.state.resultVersion + 1,
      renderedText: draft.renderedText,
      reviewVerdict: review.reviewVerdict,
      ...(review.reviewSummary ? { reviewSummary: review.reviewSummary } : {}),
      issues: review.issues,
      createdAtMs: now,
    };
    const baseState: FeedbackState = {
      ...params.state,
      resultVersion: result.version,
      result,
      documentRunId: undefined,
    };
    if (review.reviewVerdict === "pass") {
      const nextState = appendHistory(
        { ...baseState, phase: "result_approval" },
        {
          type: "result_published",
          summary: "Document worker review passed; result approval is required.",
          version: result.version,
        },
      );
      const flow = requireApplied(
        params.taskFlow.setWaiting({
          flowId: admittedFlow.flowId,
          expectedRevision: admittedFlow.revision,
          currentStep: "waiting for result approval",
          stateJson: nextState,
          waitJson: {
            kind: "feedback-loop-proposal",
            phase: "result",
            targetVersion: result.version,
          },
        }),
        "document result publication",
      );
      return { flow, state: nextState };
    }

    const revisionIndex = params.state.revisionCount + 1;
    const nextState = appendHistory(
      {
        ...baseState,
        phase: "revision_required",
        revisionCount: revisionIndex,
        revision: {
          index: revisionIndex,
          reason: review.reviewSummary ?? "Document review did not pass.",
          categories: ["missing_content"],
          sourceResultVersion: result.version,
          createdAtMs: now,
        },
      },
      {
        type: "review_failed",
        summary: "Document review requires revision; final approval was not opened.",
        version: result.version,
      },
    );
    const flow = requireApplied(
      params.taskFlow.resume({
        flowId: admittedFlow.flowId,
        expectedRevision: admittedFlow.revision,
        status: "running",
        currentStep: "revision required",
        stateJson: nextState,
      }),
      "document review failure",
    );
    return { flow, state: nextState };
  } catch (error) {
    restoreExecutingAfterFailure({
      taskFlow: params.taskFlow,
      flowId: admittedFlow.flowId,
      documentRunId,
    });
    throw error;
  } finally {
    deadline.cleanup();
  }
}
