# Dependency Priority Remediation Follow-up Implementation

## Summary

- Seed: `dependency-priority-remediation-2026-05-18`
- Branch: `chore/dependency-priority-remediation`
- Base review commit: `c9fe8e4`
- Date: `2026-05-18`
- Result: `PASS`

This follow-up fixes the single merge-blocking review finding from `002_dependency_priority_remediation_review.md`: the root manifest had a stale top-level npm `overrides.axios` value that did not match the remediated `pnpm.overrides.axios` value.

## Files Changed

- `package.json`

No lockfile changes were produced by `corepack pnpm install --lockfile-only`.

## Dependency Change

- `package.json` top-level `overrides.axios`: `1.15.0 -> 1.15.2`
- `package.json` `pnpm.overrides.axios`: unchanged at `1.15.2`

This aligns npm-style and pnpm-style override declarations without expanding the dependency upgrade scope.

## Commands Run

- `git branch --show-current`: exit `0`; branch was `chore/dependency-priority-remediation`
- `git status --short --ignored`: exit `0`; no non-ignored changes before the fix
- `corepack pnpm install --lockfile-only`: exit `0`; lockfile already up to date
- `node -e "const p=require('./package.json'); if (p.overrides.axios !== '1.15.2') throw new Error('top-level overrides.axios mismatch'); if (p.pnpm.overrides.axios !== '1.15.2') throw new Error('pnpm overrides.axios mismatch'); console.log(JSON.stringify({overrides:p.overrides.axios,pnpm:p.pnpm.overrides.axios}))"`: exit `0`
- `corepack pnpm audit --json > /tmp/openclaw-fix-audit.json`: exit `1`, expected because documented out-of-scope `openclaw` self-package advisories remain
- `corepack pnpm -r outdated --format json > /tmp/openclaw-fix-outdated.json`: exit `1`, expected because out-of-scope outdated packages remain
- `corepack pnpm install --prod --frozen-lockfile`: exit `0`
- `git diff --stat`: exit `0`; only `package.json` changed
- `git diff -- package.json pnpm-lock.yaml`: exit `0`; only the `overrides.axios` value changed

## Verification Evidence

- Override consistency check passed: `{"overrides":"1.15.2","pnpm":"1.15.2"}`
- OpenClaw audit remains unchanged from review evidence: `critical=2`, `high=7`, `moderate=27`, `low=6`
- OpenClaw recursive outdated count remains `77`
- Frozen production install passed with the existing lockfile
- `pnpm-lock.yaml` was not changed

## Acceptance Mapping

- Review blocker resolved: satisfied
- Package changes limited to Seed-allowed files: satisfied
- Dependency scope kept minimal: satisfied
- No major upgrades introduced: satisfied
- No source, test, prompt, log, state, production, Telegram, replay, or cutover paths touched: satisfied

## Remaining Notes

The remaining high and critical audit advisories are the previously documented `openclaw` self-package advisories through `extensions__bluebubbles>openclaw`, outside this dependency-only follow-up scope.
