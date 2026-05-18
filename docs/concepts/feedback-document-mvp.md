---
summary: "MVP spec for a document and planning draft assistant built on the feedback approval loop"
read_when:
  - You want the first feedback-loop workflow to produce document or planning drafts
  - You need a concrete input/output contract before building execution and review workers
  - You want a low-risk first vertical before adding operational actions
title: "Feedback Document MVP"
status: active
---

# Feedback Document MVP

This is the recommended **first vertical** for the feedback-loop architecture:
a document and planning draft assistant.

The assistant should help with requests such as:

- write a project plan
- draft a launch checklist
- turn rough notes into a memo
- rewrite a proposal for a specific audience
- produce a one-page strategy brief

This is a good MVP because:

- the output is visible and easy for the user to approve or reject
- revisions are naturally scoped
- mistakes are lower risk than live operational actions
- the same workflow later generalizes to research and execution tasks

## Product goal

Turn a rough user request into a usable draft through a closed loop:

1. understand the writing goal
2. propose the direction
3. wait for approval
4. generate a draft
5. review the draft internally
6. ask for final approval or revision

The primary success metric is not "one-shot brilliance". It is:

- fewer misunderstandings before drafting
- fewer full restarts after drafting
- higher approval rate after each revision cycle

## Scope for MVP

Include:

- document and planning draft generation
- tone-sensitive rewriting
- structured outputs such as sections, bullets, and summaries
- scoped revisions based on user feedback

Exclude for now:

- live system mutations
- external side effects like sending messages or creating tickets
- multi-source web research as a hard dependency
- deep domain-specific validation

## Visible agent shape

The user does **not** need to see a single assistant if quality is better with a
more explicit specialist flow.

For the MVP, two presentation shapes are acceptable:

- **one visible assistant**
  - simplest UX
  - easiest to explain
- **visible specialist stages**
  - planner, drafter, reviewer, reviser
  - acceptable if the channel UX stays understandable

The implementation should still keep workflow truth in one store, regardless of
how many specialist prompts or workers sit behind it.

## Recommended internal roles

Even if only one assistant is exposed, split the work internally into these
roles:

- **direction planner**
  - converts the user ask into a concise writing plan
- **drafter**
  - produces the first version of the output
- **reviewer**
  - checks whether the draft actually satisfies the plan
- **reviser**
  - applies targeted user feedback without restarting everything

This can start as one orchestrator calling one LLM with different prompts. It
does not need to be a true multi-agent runtime on day one.

## Workflow mapping

For this vertical, the generic feedback states map like this:

- `QUESTION_RECEIVED`
  - raw writing request captured
- `WAITING_DIRECTION_APPROVAL`
  - proposed outline, audience, tone, and constraints waiting for user approval
- `EXECUTING`
  - drafter is generating or revising the document
- `INTERNAL_REVIEW`
  - reviewer is checking structure, completeness, and tone
- `WAITING_RESULT_APPROVAL`
  - user is reviewing the draft
- `REVISION_REQUESTED`
  - user requested changes to scope, tone, structure, or completeness
- `DONE`
  - user accepted the draft

## Input contract

The MVP should normalize user input into a request record with these fields:

```json
{
  "requestId": "feedback_xxx",
  "taskType": "document_draft",
  "goal": "Write a launch plan for the internal beta",
  "docType": "plan",
  "audience": "internal leadership",
  "tone": "clear and concise",
  "constraints": [
    "Must fit in one page",
    "Include risks and rollback"
  ],
  "sourceNotes": [
    "Beta starts next month",
    "Three teams involved"
  ]
}
```

Minimum required fields:

- `goal`

Optional but valuable:

- `docType`
- `audience`
- `tone`
- `constraints`
- `sourceNotes`

## Direction output contract

The direction planner should produce a compact structure before any draft is
generated.

```json
{
  "summary": "Draft a one-page internal beta launch plan for leadership.",
  "deliverable": "one-page plan",
  "audience": "internal leadership",
  "tone": "clear and concise",
  "outline": [
    "Goal",
    "Scope",
    "Timeline",
    "Risks and rollback",
    "Owner map"
  ],
  "assumptions": [
    "The beta is internal-only",
    "Leadership needs decision-ready detail, not narrative prose"
  ],
  "openQuestions": [
    "Should the plan include staffing estimates?"
  ]
}
```

This is what the user should approve first.

## Draft output contract

The drafter should generate two parallel outputs:

1. a user-facing draft
2. a structured machine-readable payload

Example:

```json
{
  "renderedText": "## Internal Beta Launch Plan\n\n...",
  "content": {
    "title": "Internal Beta Launch Plan",
    "sections": [
      {
        "heading": "Goal",
        "body": "..."
      },
      {
        "heading": "Timeline",
        "body": "..."
      }
    ],
    "audience": "internal leadership",
    "tone": "clear and concise"
  }
}
```

`renderedText` is what the user sees.

`content` is what later review, revision, export, or rendering pipelines can
use.

## Review contract

The reviewer should return:

```json
{
  "reviewVerdict": "pass",
  "reviewSummary": "The draft matches the approved outline and audience.",
  "issues": []
}
```

Allowed verdicts:

- `pass`
- `needs_revision`
- `fail`

Review should check these dimensions:

- **goal fit**
  - does the draft solve the actual user request
- **approved direction fit**
  - does it follow the approved outline and constraints
- **completeness**
  - are key sections missing
- **tone and audience**
  - is it pitched correctly
- **clarity**
  - is the structure easy to read

## User approval rubric

Direction approval should ask:

- is this the right document
- is the audience right
- is the structure right
- are any important sections missing

Result approval should ask:

- is this usable now
- what is wrong if not
- is the issue about scope, tone, format, or missing content

Recommended rejection categories:

- `scope`
- `tone`
- `structure`
- `missing_content`
- `factual_issue`

These categories should be stored alongside `revisionScope` so the revision
adapter can preserve structure and only rewrite the requested areas.

## Revision model

For the MVP, revisions should be **surgical**.

Examples:

- "keep the structure, but make it more executive"
- "add a rollback section only"
- "shorten this to half the length"
- "rewrite for customers instead of leadership"

Do not force a full regenerate unless the direction itself was wrong.

## Suggested tool sequence

Using the feedback-loop extension already in the repo, the target sequence is:

```text
feedback-request action=create
feedback-direction action=propose
feedback-direction action=request-approval
feedback-document action=run
feedback-result action=request-approval
feedback-revision action=apply
feedback-document action=run
feedback-result action=request-approval
```

When `feedback-direction` is called with `autoRunDocument: true`, or the plugin config enables
`autoRunDocumentWorker`, the manual `feedback-document action=run` step immediately after
direction approval is skipped because the worker runs automatically.

## What to build next in code

The document MVP now has a bundled worker, an approval-to-execution auto-run path, a
revision adapter that turns rejected result feedback into a targeted rewrite brief, and
optional SQLite persistence. The next concrete components are:

1. **evaluation harness**
   - collect a fixed set of document requests and expected outcomes
   - measure whether approval loops improve final quality
2. **approval UX enrichment**
   - surface revision categories and scope explicitly in the approval UI
   - reduce reliance on free-form rejection text
3. **production database path**
   - add migration/export from file snapshots into SQLite or Postgres
   - introduce stricter locking and operational observability

Use [Feedback Smoke Test](/concepts/feedback-smoke-test) to verify the current
end-to-end behavior before expanding the eval set.

## Prompt responsibilities

The direction planner prompt should optimize for:

- accurate interpretation
- explicit assumptions
- minimal but useful outline

The draft prompt should optimize for:

- clear structure
- audience fit
- concrete, editable language

The review prompt should optimize for:

- finding missing sections
- catching mismatch with the approved direction
- keeping feedback specific and actionable

## Evaluation set

Before expanding scope, build an eval set of about 20 to 30 requests:

- 10 first-draft requests
- 10 revision requests
- 5 deliberately ambiguous requests
- 5 tone-sensitive requests

Track:

- direction approval rate
- final approval rate
- average revision count
- most common rejection category
- time to accepted draft

## Exit criteria for MVP

This vertical is ready to expand when:

- users usually approve the direction without major rewrite
- most tasks reach approval in 0 to 2 revision cycles
- reviewer issues are useful and not noisy
- revisions are usually scoped instead of full restarts

Related docs:

- [Feedback Approval Loop](/concepts/feedback-approval-loop)
- [Agent Loop](/concepts/agent-loop)
- [Queue](/concepts/queue)
