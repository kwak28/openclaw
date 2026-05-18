export const FEEDBACK_REQUEST_STATUSES = [
  "QUESTION_RECEIVED",
  "WAITING_DIRECTION_APPROVAL",
  "EXECUTING",
  "INTERNAL_REVIEW",
  "WAITING_RESULT_APPROVAL",
  "REVISION_REQUESTED",
  "DONE",
  "CANCELLED",
] as const;

export const FEEDBACK_DIRECTION_DECISIONS = ["approve", "reject"] as const;
export const FEEDBACK_RESULT_DECISIONS = ["approve", "reject"] as const;
export const FEEDBACK_REVISION_CATEGORIES = [
  "scope",
  "tone",
  "structure",
  "missing_content",
  "factual_issue",
] as const;
export const FEEDBACK_REVIEW_VERDICTS = ["pass", "fail", "needs_revision"] as const;
export const FEEDBACK_APPROVAL_PHASES = ["direction", "result"] as const;
export const FEEDBACK_APPROVAL_STATUSES = [
  "pending",
  "approved",
  "denied",
  "timed_out",
  "unavailable",
  "cancelled",
] as const;
export const FEEDBACK_APPROVAL_GATEWAY_DECISIONS = [
  "allow-once",
  "allow-always",
  "deny",
] as const;

export type FeedbackRequestStatus = (typeof FEEDBACK_REQUEST_STATUSES)[number];
export type FeedbackDirectionDecision = (typeof FEEDBACK_DIRECTION_DECISIONS)[number];
export type FeedbackResultDecision = (typeof FEEDBACK_RESULT_DECISIONS)[number];
export type FeedbackRevisionCategory = (typeof FEEDBACK_REVISION_CATEGORIES)[number];
export type FeedbackReviewVerdict = (typeof FEEDBACK_REVIEW_VERDICTS)[number];
export type FeedbackApprovalPhase = (typeof FEEDBACK_APPROVAL_PHASES)[number];
export type FeedbackApprovalStatus = (typeof FEEDBACK_APPROVAL_STATUSES)[number];
export type FeedbackApprovalGatewayDecision =
  (typeof FEEDBACK_APPROVAL_GATEWAY_DECISIONS)[number];

export type FeedbackRequestRecord = {
  id: string;
  agentId: string;
  sessionKey: string;
  userId?: string;
  title?: string;
  originalQuestion: string;
  status: FeedbackRequestStatus;
  currentDirectionVersion: number;
  currentResultVersion: number;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
};

export type FeedbackDirectionVersionRecord = {
  version: number;
  summary: string;
  outline: string[];
  assumptions: string[];
  openQuestions: string[];
  createdAt: string;
};

export type FeedbackDirectionDecisionRecord = {
  directionVersion: number;
  decision: FeedbackDirectionDecision;
  reason?: string;
  decidedBy?: string;
  createdAt: string;
};

export type FeedbackRevisionRecord = {
  index: number;
  summary?: string;
  reason?: string;
  scope?: string;
  categories: FeedbackRevisionCategory[];
  sourceResultVersion?: number;
  createdAt: string;
};

export type FeedbackResultVersionRecord = {
  version: number;
  renderedText: string;
  content?: unknown;
  reviewSummary?: string;
  reviewVerdict?: FeedbackReviewVerdict;
  issues: string[];
  createdAt: string;
};

export type FeedbackResultDecisionRecord = {
  resultVersion: number;
  decision: FeedbackResultDecision;
  reason?: string;
  revisionScope?: string;
  revisionCategories: FeedbackRevisionCategory[];
  decidedBy?: string;
  createdAt: string;
};

export type FeedbackApprovalRecord = {
  id: string;
  phase: FeedbackApprovalPhase;
  targetVersion: number;
  title: string;
  description: string;
  status: FeedbackApprovalStatus;
  toolName?: string;
  toolCallId?: string;
  gatewayDecision?: FeedbackApprovalGatewayDecision;
  createdAt: string;
  resolvedAt?: string;
};

export type FeedbackRequestSnapshot = {
  request: FeedbackRequestRecord;
  directions: FeedbackDirectionVersionRecord[];
  directionDecisions: FeedbackDirectionDecisionRecord[];
  revisions: FeedbackRevisionRecord[];
  results: FeedbackResultVersionRecord[];
  resultDecisions: FeedbackResultDecisionRecord[];
  approvals: FeedbackApprovalRecord[];
};

export function isFeedbackRequestStatus(value: string): value is FeedbackRequestStatus {
  return (FEEDBACK_REQUEST_STATUSES as readonly string[]).includes(value);
}

export function isFeedbackDirectionDecision(value: string): value is FeedbackDirectionDecision {
  return (FEEDBACK_DIRECTION_DECISIONS as readonly string[]).includes(value);
}

export function isFeedbackResultDecision(value: string): value is FeedbackResultDecision {
  return (FEEDBACK_RESULT_DECISIONS as readonly string[]).includes(value);
}

export function isFeedbackRevisionCategory(value: string): value is FeedbackRevisionCategory {
  return (FEEDBACK_REVISION_CATEGORIES as readonly string[]).includes(value);
}

export function isFeedbackReviewVerdict(value: string): value is FeedbackReviewVerdict {
  return (FEEDBACK_REVIEW_VERDICTS as readonly string[]).includes(value);
}

export function isFeedbackApprovalPhase(value: string): value is FeedbackApprovalPhase {
  return (FEEDBACK_APPROVAL_PHASES as readonly string[]).includes(value);
}

export function isFeedbackApprovalStatus(value: string): value is FeedbackApprovalStatus {
  return (FEEDBACK_APPROVAL_STATUSES as readonly string[]).includes(value);
}

export function isFeedbackApprovalGatewayDecision(
  value: string,
): value is FeedbackApprovalGatewayDecision {
  return (FEEDBACK_APPROVAL_GATEWAY_DECISIONS as readonly string[]).includes(value);
}
