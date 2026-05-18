# Feedback Loop

Optional OpenClaw plugin for approval-driven workflows.

This plugin adds five tools:

- `feedback-request`
- `feedback-direction`
- `feedback-result`
- `feedback-revision`
- `feedback-document`

Use it when you want one user-facing agent to operate as a closed loop:

1. create or resolve a request
2. propose a direction
3. request direction approval
4. execute a draft worker
5. publish the reviewed result
6. request final approval
7. revise without losing request history

## Config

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

`storageDir` is optional. By default the plugin stores request state under:

```text
<stateDir>/plugins/feedback-loop
```

`storageBackend` defaults to `file`. When set to `sqlite`, the plugin stores the same workflow snapshots in a SQLite database instead of per-request JSON files.

`sqlitePath` is optional and only applies when `storageBackend` is `sqlite`. If omitted, the plugin uses:

```text
<storageDir>/feedback-loop.sqlite
```

For a full manual verification flow, see [Feedback Smoke Test](../../docs/concepts/feedback-smoke-test.md).

## Suggested tool flow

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

If `autoRunDocumentWorker` is enabled or `feedback-direction` is called with `autoRunDocument: true`, the manual `feedback-document action=run` step after direction approval is skipped because the worker runs automatically.
If the user rejects a result, `feedback-revision action=apply` can now derive a surgical rewrite brief from the latest rejected result even when you do not pass a fresh summary.
After `feedback-revision action=apply`, the orchestrator still needs to call `feedback-document action=run` to produce the revised draft.

## Notes

- This plugin stores durable workflow state and includes one bundled document-draft worker, but it is not yet a generic execution framework for every task type.
- `feedback-document` is the bundled MVP execution worker for document and planning drafts.
- You can still pair the workflow with your own execution worker or agent logic for other task types.
- Result publishing expects JSON-serializable structured content when `content` is provided.
- `request-approval` uses OpenClaw's `plugin.approval` gateway so the user can approve or deny from the native approval UI.
- Manual `approve` and `reject` actions still exist as a fallback when the user's decision is already explicit in the conversation.
