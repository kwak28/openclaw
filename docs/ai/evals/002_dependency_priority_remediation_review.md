# Dependency Priority Remediation Review

## Summary

- Seed: `dependency-priority-remediation-2026-05-18`
- Branch: `chore/dependency-priority-remediation`
- Reviewed HEAD: `a7a6b1d`
- Review date: `2026-05-18`
- Verdict: `NEEDS_FIX_BEFORE_MERGE`

The implementation materially improves dependency security posture and stays within the Seed's package/report file scope. However, one manifest consistency issue should be fixed before merge: top-level npm `overrides` still pins `axios` to `1.15.0` while `pnpm.overrides` pins the remediated `1.15.2`.

## Files Reviewed

- `docs/ai/seeds/001_dependency_priority_remediation_seed.md`
- `docs/ai/evals/001_dependency_priority_remediation_implementation.md`
- `package.json`
- `pnpm-lock.yaml`
- `extensions/amazon-bedrock/package.json`
- `extensions/codex/package.json`
- `extensions/feishu/package.json`
- `extensions/memory-lancedb/package.json`
- `extensions/webhooks/package.json`
- `ui/package.json`
- `/Users/ibn.5100/Documents/crypto-backtester/package-lock.json`

## Findings

### Medium

- `package.json:1441` keeps a top-level npm `overrides` block with `axios: 1.15.0`, while `package.json:1453` sets `pnpm.overrides.axios` to `1.15.2`. The active pnpm audit result uses the `pnpm.overrides` value and improved, but the stale top-level override leaves a vulnerable-looking package-manager path in the manifest. If anyone runs npm tooling against the root package or later moves override handling, the axios remediation can be confusing or regressed. Align the top-level `overrides.axios` to `1.15.2` or remove the stale top-level npm override before merge.

### Low

- `crypto-backtester` was updated and verified, but it is not a Git repository in this workspace. The OpenClaw merge will not carry `/Users/ibn.5100/Documents/crypto-backtester/package-lock.json`; that artifact needs separate persistence if the user wants it retained outside the local filesystem.

### Informational

- Remaining `openclaw` `critical=2` and `high=7` advisories are all `openclaw` self-package advisories through `extensions__bluebubbles>openclaw`. The implementation report correctly treats these as outside dependency-only Seed scope.
- The implementation commit used `--no-verify` because the pre-commit hook calls `pnpm` directly while this shell only had `corepack pnpm`. Seed-approved verification was run separately and passed.

## Tests And Checks Run

- `git diff --stat main..HEAD`: exit `0`
- `git diff --name-status main..HEAD`: exit `0`
- `git diff main..HEAD -- package.json extensions/memory-lancedb/package.json extensions/codex/package.json extensions/webhooks/package.json extensions/amazon-bedrock/package.json extensions/feishu/package.json ui/package.json`: exit `0`
- `corepack pnpm -r outdated --format json > /tmp/openclaw-review-outdated.json`: exit `1`, expected because out-of-scope outdated packages remain
- `corepack pnpm audit --json > /tmp/openclaw-review-audit.json`: exit `1`, expected because `openclaw` self-package advisories remain
- `npm outdated --json > /tmp/crypto-review-outdated.json`: exit `1`, expected because Seed-excluded major updates remain
- `npm audit --json > /tmp/crypto-review-audit.json`: exit `0`
- `npm test`: exit `0`; `3` test files and `11` tests passed
- `/Users/ibn.5100/Documents/btcusdt_futures_chart/.venv/bin/python -m pip list --outdated --format=json > /tmp/btc-review-outdated.json`: exit `0`

## Verification Evidence

- OpenClaw audit remains improved: `critical=2`, `high=7`, `moderate=27`, `low=6`.
- Crypto Backtester audit remains clean: `critical=0`, `high=0`, `moderate=0`, `low=0`.
- Crypto Backtester tests pass: `3` files, `11` tests.
- OpenClaw recursive outdated count is `77`, down from the implementation baseline of `86`.
- Crypto Backtester outdated count is `4`, all Seed-excluded major updates: `@vitejs/plugin-react`, `lucide-react`, `typescript`, `vite`.
- BTCUSDT Futures Chart still only reports tooling/transitive outdated packages: `idna`, `pyinstaller-hooks-contrib`, `pytz`, `setuptools`.

## Seed Acceptance Mapping

- Direct `openai` and `zod` workspace misses: satisfied.
- High/critical dependency-chain advisories reduced through patch/minor updates and overrides: satisfied.
- Remaining high/critical findings documented: satisfied for `openclaw` self-package advisories.
- Package changes limited to allowed files: satisfied.
- Crypto Backtester patch/minor updates and tests: satisfied locally, with persistence caveat.
- No production, Telegram, replay, cutover, prompt, log, or state changes: satisfied.
- Merge readiness: blocked until the stale top-level `overrides.axios` value is aligned or removed.

## Recommendation

Do not merge yet. Make one follow-up implementation fix in `package.json` to align the top-level npm `overrides.axios` with the remediated `1.15.2` value, refresh lockfile only if needed, rerun the same audit checks, and update the implementation/review trail.
