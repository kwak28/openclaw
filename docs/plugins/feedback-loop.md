---
summary: "Revision-checked direction, review, and approval workflows backed by TaskFlow"
read_when:
  - You want a session-owned human approval loop for a multi-step result
  - You are enabling or operating the bundled Feedback Loop plugin
  - You need to understand its TaskFlow, approval, or model-call boundaries
title: "Feedback Loop plugin"
---

The Feedback Loop plugin provides five optional agent tools for a bounded
direction, execution, review, revision, and final-approval workflow. It is
bundled and disabled by default.

Feedback Loop does not create a plugin-specific file store or database. Each
request is a managed [TaskFlow](/plugins/sdk-runtime) owned by the active
session. TaskFlow applies revision compare-and-swap updates and retains fresh
terminal flows under the host's standard seven-day retention policy.

## Enable the plugin

```bash
openclaw plugins enable feedback-loop
```

If you use `plugins.allow`, include `feedback-loop`. The plugin has no config
keys and does not inject prompt guidance or start work automatically.

## Workflow

1. Call `feedback-request` with `action: "create"`.
2. Call `feedback-direction` with `action: "propose"`, the returned
   `requestId`, and the exact returned `revision` as `expectedRevision`.
3. Call `feedback-direction` with `action: "request-approval"`. The native
   approval route offers only **allow once** or **deny** for that exact
   direction version.
4. Produce and review a result manually with `feedback-result`, or call
   `feedback-document` to run the bounded document worker.
5. A passed review moves to result approval. A failed or needs-revision review
   moves to revision instead and cannot open final approval.
6. Call `feedback-revision` to apply revision guidance, then return to
   execution. An approved passed result completes the TaskFlow.

Every mutation requires `expectedRevision`. If two calls race, only the call
that matches the current revision can change state. Use the revision returned
by the immediately preceding successful call.

## Tools

| Tool                 | Safe actions                                   | Purpose                                                        |
| -------------------- | ---------------------------------------------- | -------------------------------------------------------------- |
| `feedback-request`   | `create`, `get`, `status`, `history`, `latest` | Create or inspect a request visible to the current sender      |
| `feedback-direction` | `propose`, `request-approval`                  | Store a direction and request native approval for its version  |
| `feedback-result`    | `start-review`, `publish`, `request-approval`  | Gate a reviewed result and request approval only after `pass`  |
| `feedback-revision`  | `apply`                                        | Apply bounded revision guidance and return to execution        |
| `feedback-document`  | `run`                                          | Draft and review through the session-bound default model route |

There are no direct `approve` or `reject` tool actions. Tool arguments cannot
name the decision actor, choose a provider or model, select an auth profile,
change storage paths, or leave an untracked asynchronous approval request.

## Approval behavior

Direction and result approvals use OpenClaw's native plugin approval route.
The plugin persists the server-generated approval id together with the flow
phase and exact target version before applying a decision. `allow-always` is
not offered and is treated as denial if an unexpected backend returns it.

An aborted approval is resolved as deny when the approval route confirms the
compensation. If compensation cannot be confirmed, the flow remains waiting
with its approval id so a later exact-version call can resume safely. A timed
out or unavailable route returns the flow to the same proposal stage for a new
approval attempt.

## Document worker

`feedback-document` is available only after direction approval. One run:

- admits work with the current TaskFlow revision;
- uses one 120-second deadline and one abort signal;
- makes at most two `api.runtime.llm.complete` calls, one draft and one review;
- uses the active session's default model and credentials without override;
- accepts strict bounded JSON output;
- opens result approval only when the review verdict is `pass`.

The approved direction, request text, previous result, and revision guidance
can be sent to the configured default model. Use a local model route if that
content must stay on the Gateway host. Invalid model output restores the flow
to execution without an automatic retry call.

## Security boundaries

- TaskFlow owner checks isolate requests by session. When inbound sender
  identity is available, the plugin also requires the same sender for later
  reads and mutations.
- State, history, arrays, and strings have explicit bounds; persisted state is
  limited to 60 KiB and invalid state fails closed.
- Approval ids, target versions, phases, and TaskFlow revisions must all match
  before a decision changes workflow state.
- The plugin assumes one OpenClaw process owns the shared TaskFlow registry, as
  required by the host TaskFlow runtime.

## Troubleshooting

### Revision conflict

Another call changed the request after the revision you supplied. Read the
request again and decide whether the new state still matches your intent. Do
not retry a mutation with a guessed revision.

### Approval gateway unavailable

The tool call did not have an active Gateway approval route. The workflow does
not self-approve. Retry from a session with the native approval route
available.

### Document review requires revision

This is a successful safety transition, not final approval. Inspect `issues`
and the stored revision request, call `feedback-revision`, and run the next
execution step explicitly.
