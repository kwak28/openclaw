---
summary: "Human-in-the-loop workflow design for direction approval, execution, review, and revision"
read_when:
  - You want a ChatGPT-connected OpenClaw app to confirm direction before acting
  - You want result approval and revision loops instead of one-shot execution
  - You are deciding between one orchestrator agent vs many visible agents
title: "Feedback Approval Loop"
status: active
---

# Feedback Approval Loop

This pattern is for flows where the user should not jump straight from a prompt
to execution. Instead, the assistant first proposes a direction, waits for
approval, runs the task, reviews the result, and then asks for final approval
before closing the loop.

Typical shape:

1. user asks for something
2. assistant proposes direction
3. user approves or rejects that direction
4. assistant executes
5. assistant performs an internal review
6. user approves the result or requests revision

For OpenClaw, the recommended design is:

- one user-facing orchestrator agent
- one authoritative workflow store
- internal execution/review workers behind that orchestrator
- approval delivery through existing OpenClaw approval surfaces when possible

## Recommendation

Prefer **one visible agent** over multiple visible agents.

Why:

- the user has one conversation partner and one source of truth
- session context stays coherent
- approval responsibility is easy to audit
- retries and revisions stay scoped to one request
- OAuth, bindings, and MCP exposure stay simpler

If you want specialized behavior, keep it behind the scenes:

- **orchestrator**: talks to the user and decides the next workflow step
- **execution worker**: performs the requested task
- **review worker**: checks completeness, safety, and formatting
- **approval transport**: sends approve/reject prompts and records decisions

OpenClaw already has approval families in the gateway protocol:

- `exec.approval.*` for host command execution
- `plugin.approval.*` for plugin-defined approval flows

For this feedback-loop workflow, use **plugin approvals** or a dedicated
workflow UI surface for the human decision. Do **not** overload exec approvals
to represent business workflow state.

## Where OAuth fits

If OpenClaw is exposed to ChatGPT as an MCP app, the recommended split is:

- **ChatGPT** acts as the OAuth client
- **OpenClaw auth server** acts as the authorization server
- **OpenClaw MCP server** acts as the resource server

See [OAuth](/concepts/oauth) for OpenClaw's provider-side auth model.

Important distinction:

- OAuth answers **who is calling**
- the feedback loop answers **whether this workflow step is approved**

Keep those two concerns separate.

## State model

Treat each user request as one durable workflow record with explicit states.

Recommended states:

- `QUESTION_RECEIVED`
- `WAITING_DIRECTION_APPROVAL`
- `EXECUTING`
- `INTERNAL_REVIEW`
- `WAITING_RESULT_APPROVAL`
- `REVISION_REQUESTED`
- `DONE`
- `CANCELLED`

Recommended transitions:

1. `QUESTION_RECEIVED -> WAITING_DIRECTION_APPROVAL`
2. `WAITING_DIRECTION_APPROVAL -> EXECUTING` when the user approves direction
3. `WAITING_DIRECTION_APPROVAL -> QUESTION_RECEIVED` when the user rejects direction
4. `EXECUTING -> INTERNAL_REVIEW`
5. `INTERNAL_REVIEW -> WAITING_RESULT_APPROVAL`
6. `WAITING_RESULT_APPROVAL -> DONE` when the user approves the result
7. `WAITING_RESULT_APPROVAL -> REVISION_REQUESTED` when the user requests changes
8. `REVISION_REQUESTED -> EXECUTING`

Two rules matter most:

- never execute before direction approval
- never mark done before result approval

## What should be versioned

Do not mutate one blob in place. Keep versioned records for:

- direction proposals
- execution runs
- review runs
- result versions
- approval decisions

That lets the system answer:

- which direction the user approved
- which result they rejected
- what changed in each revision cycle

## OpenClaw architecture

Use one agent session as the conversation front door, but move workflow truth
into durable storage owned by the gateway or plugin backend.

Suggested responsibilities:

- **agent loop**: handles the conversation turn and calls workflow tools
- **workflow service**: owns state transitions and validation
- **execution queue**: runs the actual work asynchronously
- **review queue**: evaluates the produced result
- **approval delivery**: sends approve/reject requests through `plugin.approval.*`,
  channel-native buttons, or a ChatGPT app widget

This fits OpenClaw's existing model well:

- the agent loop stays serialized per session
- long-running execution can happen out of band
- approvals stay explicit and auditable

Related docs:

- [Agent Loop](/concepts/agent-loop)
- [Multi-Agent Routing](/concepts/multi-agent)
- [Exec Approvals](/tools/exec-approvals)
- [Feedback Document MVP](/concepts/feedback-document-mvp)
- [Feedback Smoke Test](/concepts/feedback-smoke-test)

## Approval boundaries

There are two approval gates in this design:

### 1. Direction approval

Prompt example:

> I understand the task as A, with assumptions B and C. Proceed with this direction?

The decision should capture:

- `decision`: `approve` or `reject`
- `reason`
- optional scope notes such as "change tone only" or "narrow the plan"

### 2. Result approval

Prompt example:

> The execution result is ready. Approve this result, or request revision?

The decision should capture:

- `decision`: `approve` or `reject`
- `reason`
- `revision_scope`

Do not collapse all rejection paths into "start over". Preserve whether the
user rejected:

- the plan
- the result quality
- the format
- the scope

That is what creates the feedback loop instead of a reset loop.

## Tool surface

If you expose this flow through MCP tools, keep the public tool surface narrow.

Recommended read-style tools:

- `feedback.request.get_or_create`
- `feedback.request.status`
- `feedback.request.history`
- `feedback.result.preview`

Recommended write-style tools:

- `feedback.direction.propose`
- `feedback.direction.approve`
- `feedback.direction.reject`
- `feedback.execution.start`
- `feedback.result.approve`
- `feedback.result.reject`
- `feedback.revision.apply`

If this is connected through ChatGPT, remember that MCP write tools can already
trigger a manual confirmation prompt in ChatGPT. That is useful, but it should
be treated as an outer UX layer, not as the source of workflow truth. The
workflow state still needs to be stored inside OpenClaw.

## Plugin approval integration

OpenClaw's plugin approval family is a good fit for the human decision hop.

Suggested split:

- store request state in workflow tables
- use `plugin.approval.request` to deliver "approve / reject" actions
- wait with `plugin.approval.waitDecision` when the current run must pause
- resolve through `plugin.approval.resolve`

That keeps approval transport reusable across:

- chat channels with native buttons
- web or mobile approval clients
- ChatGPT-connected app surfaces

## Data model

One practical schema looks like this:

```sql
create table feedback_requests (
  id text primary key,
  agent_id text not null,
  session_key text not null,
  user_id text,
  status text not null check (
    status in (
      'QUESTION_RECEIVED',
      'WAITING_DIRECTION_APPROVAL',
      'EXECUTING',
      'INTERNAL_REVIEW',
      'WAITING_RESULT_APPROVAL',
      'REVISION_REQUESTED',
      'DONE',
      'CANCELLED'
    )
  ),
  title text,
  original_question text not null,
  current_direction_version integer not null default 0,
  current_result_version integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz
);

create table feedback_direction_versions (
  id bigserial primary key,
  request_id text not null references feedback_requests(id) on delete cascade,
  version integer not null,
  summary text not null,
  assumptions_json jsonb not null default '[]'::jsonb,
  open_questions_json jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  unique (request_id, version)
);

create table feedback_direction_decisions (
  id bigserial primary key,
  request_id text not null references feedback_requests(id) on delete cascade,
  direction_version integer not null,
  decision text not null check (decision in ('approve', 'reject')),
  reason text,
  decided_by text,
  created_at timestamptz not null default now()
);

create table feedback_execution_runs (
  id bigserial primary key,
  request_id text not null references feedback_requests(id) on delete cascade,
  direction_version integer not null,
  status text not null check (status in ('queued', 'running', 'completed', 'failed', 'cancelled')),
  input_snapshot_json jsonb not null default '{}'::jsonb,
  output_snapshot_json jsonb,
  started_at timestamptz,
  finished_at timestamptz
);

create table feedback_review_runs (
  id bigserial primary key,
  request_id text not null references feedback_requests(id) on delete cascade,
  execution_run_id bigint not null references feedback_execution_runs(id) on delete cascade,
  verdict text not null check (verdict in ('pass', 'fail', 'needs_revision')),
  summary text not null,
  issues_json jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create table feedback_result_versions (
  id bigserial primary key,
  request_id text not null references feedback_requests(id) on delete cascade,
  version integer not null,
  execution_run_id bigint not null references feedback_execution_runs(id) on delete cascade,
  review_run_id bigint references feedback_review_runs(id) on delete set null,
  rendered_text text not null,
  content_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (request_id, version)
);

create table feedback_result_decisions (
  id bigserial primary key,
  request_id text not null references feedback_requests(id) on delete cascade,
  result_version integer not null,
  decision text not null check (decision in ('approve', 'reject')),
  reason text,
  revision_scope text,
  decided_by text,
  created_at timestamptz not null default now()
);

create table feedback_audit_log (
  id bigserial primary key,
  request_id text not null references feedback_requests(id) on delete cascade,
  actor_type text not null,
  actor_id text,
  action text not null,
  payload_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
```

Operational rules:

- only one active execution run per request
- every approve/reject action writes an audit row
- result approval is always tied to a concrete result version

## Suggested orchestrator policy

The user-facing agent should follow strict workflow rules:

1. always fetch current request status before acting
2. if no direction exists, propose one
3. if status is `WAITING_DIRECTION_APPROVAL`, do not execute
4. if status is `EXECUTING` or `INTERNAL_REVIEW`, report progress instead of re-running
5. if status is `WAITING_RESULT_APPROVAL`, ask for approve or revision
6. if status is `REVISION_REQUESTED`, revise only the requested scope

This keeps the agent from accidentally skipping the human step.

## When to split into multiple visible agents

Start with one visible orchestrator. Split only when one of these becomes true:

- you need parallel exploration from truly independent specialists
- execution and review must be isolated for compliance reasons
- one step needs a different workspace or auth boundary
- latency is dominated by independent side work that can run in parallel

Even then, keep one front-door agent and treat the others as internal workers.

## MVP checklist

- one orchestrator agent bound to the user-facing session
- one workflow store with explicit states
- one approval delivery path using plugin approvals or a dedicated widget
- one execution queue
- one review queue
- versioned direction and result records
- audit log for every decision

This is enough to ship a closed-loop workflow without committing early to a
full multi-agent UX.

## Related

- [OAuth](/concepts/oauth)
- [Agent Loop](/concepts/agent-loop)
- [Multi-Agent Routing](/concepts/multi-agent)
- [Exec Approvals](/tools/exec-approvals)
- [Gateway Protocol](/gateway/protocol)
