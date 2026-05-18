---
summary: "Step-by-step smoke test for the feedback-loop plugin in OpenClaw"
read_when:
  - You want to enable the feedback-loop plugin and verify the closed loop end to end
  - You need a concrete manual test scenario for direction approval, drafting, rejection, revision, and final approval
  - You want expected workflow states for each step before writing evals
title: "Feedback Smoke Test"
status: active
---

# Feedback Smoke Test

This document is the fastest way to verify that the feedback-loop plugin is
working in a real OpenClaw environment.

It focuses on the current MVP path:

1. request creation
2. direction proposal
3. direction approval
4. bundled document worker execution
5. result rejection
6. revision application
7. rerun and final approval

Use this before building a fuller eval harness.

## Preconditions

Before running this smoke test, make sure:

- the `feedback-loop` plugin is enabled
- OpenClaw already has a working default model/provider
- plugin approvals are available in your target channel
- you can approve or reject `plugin.approval.*` prompts from the UI

Recommended plugin config:

```json5
{
  plugins: {
    entries: {
      "feedback-loop": {
        enabled: true,
        config: {
          storageDir: "~/.openclaw/plugins/feedback-loop",
          storageBackend: "sqlite",
          sqlitePath: "~/.openclaw/plugins/feedback-loop/feedback-loop.sqlite",
          injectPromptGuidance: true,
          autoRunDocumentWorker: true
        }
      }
    }
  }
}
```

Why this config:

- `storageBackend: "sqlite"` gives durable state in one file
- `autoRunDocumentWorker: true` skips the first manual draft run after
  direction approval
- prompt guidance nudges the orchestrator toward the intended loop

## Test prompt

Use a request that makes revision quality easy to judge:

> 내부 리더십용으로 1페이지 베타 출시 계획 초안을 작성해줘. 섹션은 목표, 범위, 일정, 리스크를 포함하고 톤은 간결하고 실행 중심으로 해줘.

## Expected path

The target path is:

```text
QUESTION_RECEIVED
-> WAITING_DIRECTION_APPROVAL
-> EXECUTING
-> INTERNAL_REVIEW
-> WAITING_RESULT_APPROVAL
-> REVISION_REQUESTED
-> EXECUTING
-> INTERNAL_REVIEW
-> WAITING_RESULT_APPROVAL
-> DONE
```

## Manual scenario

### 1. Create or resolve the request

Expected tool:

```text
feedback-request action=create
```

Expected state:

- `QUESTION_RECEIVED`

Checks:

- a new `requestId` is created
- the original user question is stored

### 2. Propose the direction

Expected tool:

```text
feedback-direction action=propose
```

Expected direction content:

- short summary of the deliverable
- outline with `Goal`, `Scope`, `Timeline`, `Risks`
- assumptions or open questions if needed

Expected state:

- `WAITING_DIRECTION_APPROVAL`

Checks:

- `currentDirectionVersion` becomes `1`
- the outline is stored on the direction version

### 3. Approve the direction

Expected tool:

```text
feedback-direction action=request-approval
```

Expected state after approval:

- `WAITING_RESULT_APPROVAL`

Why it jumps this far:

- direction approval moves the request into `EXECUTING`
- `autoRunDocumentWorker: true` immediately runs the bundled document worker
- the worker performs internal review and publishes the result

Checks:

- an approval record exists for `phase = direction`
- a first result version exists
- the document details contain a draft title, sections, and review verdict

### 4. Reject the result with a scoped revision

Reject the first result for a limited reason such as:

> 구조는 유지하고, 톤을 더 임원 보고용으로 바꾸고 rollback 내용을 추가해줘.

Expected tool:

```text
feedback-result action=request-approval
```

Expected rejection metadata:

- `revisionScope = "Tone and rollback section only"`
- `revisionCategories = ["tone", "missing_content"]`

Expected state:

- `REVISION_REQUESTED`

Checks:

- an approval record exists for `phase = result`
- the latest result decision is `reject`
- the stored rejection keeps both scope text and categories

### 5. Apply the revision

Expected tool:

```text
feedback-revision action=apply
```

Expected state:

- `EXECUTING`

Checks:

- a revision record is added
- the revision record includes:
  - a summary
  - a generated surgical rewrite brief in `reason`
  - `scope`
  - `categories`
  - `sourceResultVersion`

Important current behavior:

- `feedback-revision apply` does **not** auto-run the document worker yet
- after this step, the orchestrator still needs to call `feedback-document action=run`

### 6. Rerun the document worker

Expected tool:

```text
feedback-document action=run
```

Expected state:

- `WAITING_RESULT_APPROVAL`

Checks:

- a second result version exists
- the worker input includes the previous result and latest revision metadata
- the new draft preserves unaffected structure where possible

### 7. Approve the revised result

Expected tool:

```text
feedback-result action=request-approval
```

Expected state:

- `DONE`

Checks:

- the latest result decision is `approve`
- `closedAt` is set
- the request history now shows the full loop from first draft to revised draft

## What to inspect if it fails

If direction approval succeeds but no draft appears:

- check whether `autoRunDocumentWorker` is enabled
- check the agent has a working default model/provider
- check the direction tool result for an auto-run failure note

If result rejection is stored but revision quality is poor:

- check whether `revisionScope` and `revisionCategories` were captured
- inspect the latest revision record to confirm the surgical rewrite brief was generated
- inspect the next document run to confirm `previousResult` and `latestRevision` were present

If the request cannot be resumed:

- inspect the latest request status
- confirm the store backend path is writable
- if using SQLite, confirm the runtime supports `node:sqlite`

## Suggested first smoke assertions

For a fast human pass, these five checks are usually enough:

1. the first approval produces a result without manually calling `feedback-document`
2. result rejection stores both scope and categories
3. revision apply records a surgical rewrite brief instead of a generic restart
4. the rerun keeps structure and only changes the requested parts
5. final approval closes the request with full history preserved
