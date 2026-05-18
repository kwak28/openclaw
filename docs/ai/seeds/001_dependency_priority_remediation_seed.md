# Seed 001: Dependency Priority Remediation

## Metadata

- Seed ID: `dependency-priority-remediation-2026-05-18`
- Created: `2026-05-18`
- Repository focus: `/Users/ibn.5100/Documents/Playground/openclaw`
- Secondary workspace: `/Users/ibn.5100/Documents/crypto-backtester`
- Observation-only workspace: `/Users/ibn.5100/Documents/btcusdt_futures_chart`
- Ambiguity score: `0.24`
- Current phase: implementation not started

## Goal

Remediate the currently prioritized dependency issues with the smallest practical upgrade sets, while preserving a reviewable dependency diff and avoiding broad major-version migrations.

The implementation must focus first on `openclaw` audit and workspace dependency misses, then apply low-risk `crypto-backtester` patch/minor updates. Python dependencies in `btcusdt_futures_chart` are evidence-only unless direct project dependencies become outdated during verification.

## Scope

### `Playground/openclaw`

Address dependency remediation for:

- Direct workspace misses:
  - `extensions/memory-lancedb/package.json`: `openai ^6.34.0` should be brought in line with the root approved `^6.38.0` range if compatible.
  - `extensions/codex/package.json`: `zod ^4.3.6` should be brought in line with the root approved `^4.4.3` range if compatible.
  - `extensions/webhooks/package.json`: `zod ^4.3.6` should be brought in line with the root approved `^4.4.3` range if compatible.
- High-priority audit candidates, using the smallest patch/minor changes or overrides that remove advisories:
  - `hono`
  - `dompurify`
  - `marked`
  - `protobufjs` and `@protobufjs/*` chain
  - `axios` and `follow-redirects` chain through `@larksuiteoapi/node-sdk`
  - AWS XML parser chain through `@aws-sdk/*`, `fast-xml-parser`, and `fast-xml-builder`
  - `@mariozechner/pi-agent-core`, `@mariozechner/pi-ai`, `@mariozechner/pi-coding-agent`, and `@mariozechner/pi-tui`, only if a patch/minor upgrade is sufficient and compatible
- Preserve or improve `pnpm audit` results.
- Preserve or improve `corepack pnpm -r outdated --format json` results for the scoped packages.

### `crypto-backtester`

Apply patch/minor updates only for:

- `nanoid`
- `react`
- `react-dom`
- `@types/node`
- `better-sqlite3`
- `tsx`

Keep major updates out of scope:

- `@vitejs/plugin-react 6.x`
- `lucide-react 1.x`
- `typescript 6.x`
- `vite 8.x`

### `btcusdt_futures_chart`

Do not change dependencies unless verification shows a direct project dependency from `pyproject.toml` is now outdated. Record evidence from `.venv` only.

## Non-Goals

- Do not migrate to major versions unless required to remove a critical or high advisory and no patch/minor/override path exists.
- Do not refactor application code for dependency cleanup.
- Do not change runtime behavior except where required by dependency compatibility.
- Do not update Python tooling-only packages such as `setuptools`, `idna`, `pytz`, or `pyinstaller-hooks-contrib` in this Seed.
- Do not perform production or live-message operations.
- Do not edit prompts, repo logs, repo state, or generated runtime state.
- Do not resolve unrelated existing `openclaw` feature changes.

## Current Known State

- `Playground/openclaw` is on `main` and currently has unrelated dirty changes before this Seed:
  - `docs/channels/index.md`
  - `src/config/bundled-channel-config-metadata.generated.ts`
  - `vendor/a2ui/specification/0.9/validate.sh`
  - untracked `docs/channels/kakao.md`
  - untracked feedback documents
  - untracked `extensions/feedback-loop/`
  - untracked `extensions/kakao/`
  - untracked `reports/`
- `Playground/openclaw/package.json` and `pnpm-lock.yaml` already contain earlier dependency-sweep changes and must be treated carefully.
- `crypto-backtester` is not a Git repository in the current workspace.
- `dcclone-runtime` has no direct dependency section relevant to this remediation.

## Hard Rules

- Implementation must occur only after this Seed is committed or explicitly accepted as the active Seed by the user.
- Implementation should happen on a dedicated feature branch or isolated working strategy that does not overwrite unrelated dirty `openclaw` changes.
- Before editing, inspect all target package manifests and relevant lockfile sections.
- Before editing, state the exact target files to be changed.
- Keep changes limited to package manifests, lockfiles, and required eval report files.
- If source changes are required for compatibility, stop and report instead of improvising.
- If a package requires a major upgrade to remediate a high or critical advisory, stop and report the package, advisory, and migration risk.
- If `pnpm-lock.yaml` churn cannot be attributed to scoped dependency changes, stop and report before committing.
- Never overwrite historical reports under `docs/ai/evals/`.

## Allowed Files

### `Playground/openclaw`

- `package.json`
- `pnpm-lock.yaml`
- `extensions/memory-lancedb/package.json`
- `extensions/codex/package.json`
- `extensions/webhooks/package.json`
- `extensions/amazon-bedrock/package.json`, only if needed for the AWS XML parser chain
- `extensions/feishu/package.json`, only if needed for the `axios` or `follow-redirects` chain
- `ui/package.json`, only if needed for `dompurify`, `marked`, or `postcss`
- `docs/ai/evals/<next>_dependency_priority_remediation_implementation.md`

### `crypto-backtester`

- `package.json`
- `package-lock.json`

## Forbidden Files and Paths

- Any `prompts/` path
- Any repo `logs/` path
- Any repo `state/` path
- Runtime source files unless the implementation stops and gets a new explicit Seed
- Test files unless a new explicit Seed expands scope
- Production configuration or secrets
- Any file outside the allowed list above, except read-only inspection

## Allowed Commands

Commands must be run from the exact stated directories.

### Inspection

- `git -C /Users/ibn.5100/Documents/Playground/openclaw status --short`
- `git -C /Users/ibn.5100/Documents/Playground/openclaw diff --stat`
- `git -C /Users/ibn.5100/Documents/Playground/openclaw diff -- package.json pnpm-lock.yaml extensions/memory-lancedb/package.json extensions/codex/package.json extensions/webhooks/package.json ui/package.json extensions/amazon-bedrock/package.json extensions/feishu/package.json`
- `corepack pnpm -r outdated --format json`
- `corepack pnpm audit --json`
- `npm outdated --json`
- `npm audit --json`
- `python -m pip list --outdated --format=json`
- `python -m pip list --format=json`

### `Playground/openclaw` Dependency Operations

Run only from `/Users/ibn.5100/Documents/Playground/openclaw`:

- `corepack pnpm install --lockfile-only`
- `corepack pnpm install --prod --frozen-lockfile`
- Narrow `corepack pnpm up` commands naming exact packages and exact target ranges for scoped dependencies.

Examples of acceptable command shape:

- `corepack pnpm up hono@4.12.19`
- `corepack pnpm up dompurify@3.4.3 --filter openclaw-control-ui`
- `corepack pnpm up marked@18.0.3 --filter openclaw-control-ui`

Do not use broad `corepack pnpm up --latest`, `corepack pnpm update`, or recursive upgrade commands without exact package names.

### `crypto-backtester` Dependency Operations

Run only from `/Users/ibn.5100/Documents/crypto-backtester`:

- `npm install`
- `npm update nanoid react react-dom @types/node better-sqlite3 tsx`
- `npm test`
- `npm audit --json`

### Verification

- `node` one-line import or version smoke checks for updated direct dependencies.
- Existing package-manager audit/outdated commands listed above.
- Existing package test commands only when already defined and scoped, such as `npm test` in `crypto-backtester`.

## Forbidden Commands

- `ooo run`
- `$ouroboros-run`
- Any Telegram send, dry-run, replay, or cutover command
- `npm run telegram:*`
- `npm run replay:*`
- `npm run cutover:*`
- `npm run telegram:secret`
- Any command that sends live messages or activates production integrations
- Broad dependency upgrade commands without exact packages
- Any command that writes under repo `logs/` or repo `state/`

## Evidence Requirements

The implementation report must include:

- Files changed, grouped by workspace.
- Exact dependency versions before and after for each updated package.
- Exact commands run and their exit status.
- `openclaw` audit summary before and after, including counts for critical/high/moderate/low.
- `openclaw` scoped outdated summary before and after.
- `crypto-backtester` outdated summary before and after.
- `crypto-backtester` `npm audit` result.
- `crypto-backtester` test result.
- `btcusdt_futures_chart` `.venv` outdated evidence showing whether direct `pyproject.toml` dependencies remain current.
- `git status --short` for `openclaw` before and after, with unrelated dirty files called out separately.
- A lockfile churn explanation for `pnpm-lock.yaml`.

## Acceptance Criteria

- `Playground/openclaw` direct workspace misses for `openai` and `zod` are resolved, or a blocker explains why they cannot be safely aligned.
- `Playground/openclaw` high and critical audit findings are reduced as much as possible through patch/minor changes or package-manager overrides without major migrations.
- Any unresolved high or critical finding has an explicit blocker note naming the dependency path and required migration.
- `Playground/openclaw` package changes are limited to the allowed files.
- `crypto-backtester` patch/minor dependency updates are applied and `npm test` passes.
- `crypto-backtester` `npm audit` remains clean.
- No major dependency update is applied unless a blocker report explains why it is unavoidable and the implementation stops before making it.
- No production, Telegram, replay, or cutover command is run.
- No prompt, log, or state file is edited.
- A new implementation report is created under `docs/ai/evals/` without overwriting history.

## Report Path

Use the next available path under:

- `/Users/ibn.5100/Documents/Playground/openclaw/docs/ai/evals/`

Preferred filename:

- `001_dependency_priority_remediation_implementation.md`

If that path already exists at implementation time, use the next available numbered filename.

## Pass/Fail Criteria

### PASS

- All acceptance criteria are satisfied.
- Remaining risks are documented and do not require unapproved major migration or source changes.

### READY_WITH_LIMITED_TEST_SCOPE

- Dependency updates and allowed tests pass, but full `openclaw` test coverage cannot be safely run under this Seed.
- Remaining verification gaps are explicitly documented.

### BLOCKED

- A required remediation needs a major migration.
- `pnpm-lock.yaml` churn cannot be isolated.
- Existing dirty worktree prevents safe branch/commit isolation.
- A required command would violate the forbidden command list.

### FAIL

- Allowed tests fail after scoped dependency changes.
- Audit or dependency state gets worse without a documented blocker.
- Any forbidden path or command is touched.
