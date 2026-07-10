import type {
  FeedbackRequestSnapshot,
  FeedbackRevisionCategory,
  FeedbackResultDecisionRecord,
  FeedbackResultVersionRecord,
} from "./types.js";

const CATEGORY_GUIDANCE: Record<FeedbackRevisionCategory, string> = {
  scope: "Keep the document goal stable unless the feedback explicitly changes scope or length.",
  tone: "Adjust the tone and audience fit without rewriting unrelated content.",
  structure:
    "Preserve unaffected sections, but change ordering, headings, or format where requested.",
  missing_content: "Add the missing content without dropping material that already works.",
  factual_issue: "Correct inaccurate statements and keep verified parts intact.",
};

const CATEGORY_LABELS: Record<FeedbackRevisionCategory, string> = {
  scope: "scope",
  tone: "tone",
  structure: "structure",
  missing_content: "missing content",
  factual_issue: "factual accuracy",
};

function trimToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function truncateForSummary(value: string, maxLength = 120): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function uniqCategories(values: FeedbackRevisionCategory[]): FeedbackRevisionCategory[] {
  const out: FeedbackRevisionCategory[] = [];
  const seen = new Set<FeedbackRevisionCategory>();
  for (const value of values) {
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    out.push(value);
  }
  return out;
}

function inferCategoriesFromText(text: string | undefined): FeedbackRevisionCategory[] {
  const normalized = text?.trim().toLowerCase();
  if (!normalized) {
    return [];
  }
  const inferred: FeedbackRevisionCategory[] = [];
  if (
    /\b(tone|voice|formal|casual|executive|friendlier|leadership|customer|audience)\b/.test(
      normalized,
    )
  ) {
    inferred.push("tone");
  }
  if (
    /\b(structure|outline|order|reorder|section|heading|format|bullet|table|layout)\b/.test(
      normalized,
    )
  ) {
    inferred.push("structure");
  }
  if (
    /\b(add|include|missing|expand|more detail|rollback|appendix|example|clarify)\b/.test(
      normalized,
    )
  ) {
    inferred.push("missing_content");
  }
  if (
    /\b(wrong|incorrect|inaccurate|fact|factual|date|number|pricing|metric|typo)\b/.test(normalized)
  ) {
    inferred.push("factual_issue");
  }
  if (
    /\b(scope|shorter|shorten|longer|length|one page|too long|too short|narrow|broader)\b/.test(
      normalized,
    )
  ) {
    inferred.push("scope");
  }
  return inferred;
}

function selectLatestRejectedDecision(
  snapshot: FeedbackRequestSnapshot,
): FeedbackResultDecisionRecord | undefined {
  const currentVersion = snapshot.request.currentResultVersion;
  return (
    snapshot.resultDecisions
      .toReversed()
      .find(
        (decision) => decision.decision === "reject" && decision.resultVersion === currentVersion,
      ) ?? snapshot.resultDecisions.toReversed().find((decision) => decision.decision === "reject")
  );
}

function selectLatestResult(
  snapshot: FeedbackRequestSnapshot,
  resultVersion?: number,
): FeedbackResultVersionRecord | undefined {
  if (typeof resultVersion === "number" && resultVersion > 0) {
    const matched = snapshot.results.find((result) => result.version === resultVersion);
    if (matched) {
      return matched;
    }
  }
  return (
    snapshot.results.find((result) => result.version === snapshot.request.currentResultVersion) ??
    snapshot.results.at(-1)
  );
}

function buildSummary(params: {
  summary?: string;
  revisionScope?: string;
  reason?: string;
  categories: FeedbackRevisionCategory[];
  latestResult?: FeedbackResultVersionRecord;
}): string {
  const explicitSummary = trimToUndefined(params.summary);
  if (explicitSummary) {
    return explicitSummary;
  }
  const scope = trimToUndefined(params.revisionScope);
  if (scope) {
    return truncateForSummary(scope);
  }
  const explicitReason = trimToUndefined(params.reason);
  if (explicitReason) {
    return truncateForSummary(explicitReason);
  }
  if (params.categories.length > 0) {
    return `Revise the current draft for ${params.categories
      .map((category) => CATEGORY_LABELS[category])
      .join(", ")}`;
  }
  if (params.latestResult?.issues[0]) {
    return truncateForSummary(`Address: ${params.latestResult.issues[0]}`);
  }
  return "Revise the current draft based on the latest result feedback";
}

export function buildRevisionApplication(params: {
  snapshot: FeedbackRequestSnapshot;
  summary?: string;
  reason?: string;
  revisionScope?: string;
  categories?: FeedbackRevisionCategory[];
}): {
  summary: string;
  reason: string;
  scope?: string;
  categories: FeedbackRevisionCategory[];
  sourceResultVersion?: number;
} {
  const latestRejectedDecision = selectLatestRejectedDecision(params.snapshot);
  const latestResult = selectLatestResult(params.snapshot, latestRejectedDecision?.resultVersion);
  const inferredFromIssues = (latestResult?.issues ?? []).flatMap((issue) =>
    inferCategoriesFromText(issue),
  );

  const scope =
    trimToUndefined(params.revisionScope) ?? trimToUndefined(latestRejectedDecision?.revisionScope);
  const recordedCategories = latestRejectedDecision?.revisionCategories ?? [];
  const categories = uniqCategories(
    params.categories?.length
      ? params.categories
      : recordedCategories.length > 0
        ? recordedCategories
        : [
            ...inferCategoriesFromText(scope),
            ...inferCategoriesFromText(trimToUndefined(params.reason)),
            ...inferCategoriesFromText(trimToUndefined(latestRejectedDecision?.reason)),
            ...inferCategoriesFromText(latestResult?.reviewSummary),
            ...inferredFromIssues,
          ],
  );

  const summary = buildSummary({
    summary: params.summary,
    revisionScope: scope,
    reason: params.reason,
    categories,
    latestResult,
  });

  const lines = [
    "Apply a surgical revision to the latest draft.",
    scope ? `Revision scope: ${scope}` : undefined,
    trimToUndefined(params.reason)
      ? `New user feedback: ${trimToUndefined(params.reason)}`
      : undefined,
    trimToUndefined(latestRejectedDecision?.reason) &&
    trimToUndefined(latestRejectedDecision?.reason) !== trimToUndefined(params.reason)
      ? `Stored rejection reason: ${trimToUndefined(latestRejectedDecision?.reason)}`
      : undefined,
    categories.length > 0
      ? `Revision categories: ${categories.map((category) => CATEGORY_LABELS[category]).join(", ")}`
      : undefined,
    ...categories.map((category) => CATEGORY_GUIDANCE[category]),
    latestResult?.reviewSummary
      ? `Internal review summary: ${latestResult.reviewSummary}`
      : undefined,
    latestResult && latestResult.issues.length > 0
      ? `Internal review issues: ${latestResult.issues.join("; ")}`
      : undefined,
    "Preserve unaffected sections, structure, and wording unless the requested revision explicitly changes them.",
  ].filter((line): line is string => Boolean(line));

  return {
    summary,
    reason: lines.join("\n"),
    ...(scope ? { scope } : {}),
    categories,
    ...(latestRejectedDecision?.resultVersion
      ? { sourceResultVersion: latestRejectedDecision.resultVersion }
      : latestResult?.version
        ? { sourceResultVersion: latestResult.version }
        : {}),
  };
}
