---
summary: "KakaoTalk official chatbot skill channel"
read_when:
  - You want to connect OpenClaw through KakaoTalk official chatbot skills
  - You need Kakao group/team chat safety and payload inspection guidance
title: "Kakao"
---

# Kakao

OpenClaw's Kakao channel uses the official Kakao Chatbot Skill ingress. It does not use KakaoTalk personal-account automation, unofficial protocols, or the KakaoTalk Message API to subscribe to full group chat history.

## Recommended Builder Routing

In Kakao Builder, connect only explicit invocation blocks to the skill server:

- mention-style blocks such as `@dc-chat`
- command blocks such as `/ask`, `/질문`, `/분석`, `/요약`
- a direct call phrase such as `클로야`
- continuation blocks or utterances for `계속`, `/계속`, `continue`, and `/continue`

Do not connect a broad fallback block to the skill server for normal room conversation. If a fallback block is connected anyway, `channels.kakao.nonMentionBehavior` controls the development behavior:

- `silent`: do not dispatch to OpenClaw and return HTTP 204 from the handler. Treat this as a dev/test behavior until a live Kakao Builder test proves that 204 is accepted as a silent response.
- `reject-message`: reply with a short "call me with a mention/command" message.

In production mode, OpenClaw resolves the default non-mention behavior to `reject-message` unless you explicitly configure otherwise after live testing. The recommended production setup is still to avoid routing fallback blocks to this skill server.

## Security

Use one of these ingress secrets before production:

- `KAKAO_SKILL_SECRET`: accepted via `x-kakao-skill-secret` or `Authorization: Bearer ...` if Kakao Builder/custom proxy can send it.
- `KAKAO_SKILL_PATH_SECRET`: accepts `/channels/kakao/skill/<secret-path>` for setups where custom headers are unavailable.

In production mode (`NODE_ENV=production`, `KAKAO_ENV=production`, or `KAKAO_PRODUCTION=1`), gateway startup fails unless an ingress secret and `KAKAO_ID_HASH_SECRET` are set.

`KAKAO_ID_HASH_SECRET` is used for HMAC-SHA256 hashing of Kakao external ids. Raw Kakao user ids, appUserIds, plusfriendUserKeys, botUserKeys, callback URLs, tokens, cookies, sessions, and authorization values must not be logged or stored.

Do not store raw Kakao user ids, appUserIds, plusfriendUserKeys, botUserKeys, group ids, room ids, or chatroom ids in `allowFrom`, `groupAllowFrom`, config files, docs, or reports. In production, allowlists match only:

- `hmac-sha256:<hash>`
- `<hash>`
- `*` only when `channels.kakao.allowWildcardAllowlistInProduction` is explicitly enabled

## Callback

`channels.kakao.capabilities.callback` supports `disabled`, `optional`, and `enabled`.

When the mode is `optional` or `enabled` and Kakao provides `userRequest.callbackUrl`, OpenClaw immediately returns:

```json
{ "version": "2.0", "useCallback": true }
```

The final response is posted to the one-time callback URL. Callback URLs are treated as secrets and are not logged.

Callback delivery accepts HTTPS URLs only and uses pinned DNS/SSRF checks. Configure
`channels.kakao.callbackAllowedHosts` with DNS suffixes such as `callback.kakao.com`; each entry
allows that host and its subdomains. Production startup fails when callback mode is active and
this allowlist is empty.

Callback timing is bounded for the short-lived callback URL:

- `callbackTurnTimeoutMs`: default/cap 50000
- `callbackPostTimeoutMs`: default/cap 5000
- `callbackOverallDeadlineMs`: default/cap 55000

When callback is disabled or absent, the adapter does not start a Codex/OpenClaw turn in sync mode. It returns a short guidance response instead. This avoids a hidden background turn continuing after Kakao's synchronous HTTP response has already timed out.

## Continuation

Kakao `simpleText` is capped at 1000 characters and SkillTemplate outputs are capped at three outputs. Long responses store remaining chunks by `sessionKey` and add a `계속` quick reply. `계속` bypasses mention checks only while continuation state exists; otherwise the bot replies `이어갈 응답 없음.`

By default the quick reply uses `action: "message"` with `messageText: "계속"`. Kakao Builder must route `계속`, `/계속`, `continue`, or `/continue` back to the skill server, or the webhook will not receive the continuation. If you prefer block routing, set `channels.kakao.continuationBlockId`; then the quick reply uses `action: "block"` with that block id.

## Pairing

DM pairing is persisted in local state by hashed user id:

```text
~/.openclaw/state/kakao-pairing.json
```

Stored fields are `userHash`, `createdAt`, `lastSeenAt`, and `source: "kakao"`. Raw Kakao identifiers are not stored.

## Redacted Payload Inspection

To inspect whether Kakao includes group/chatroom/room/conversation identifiers in development payloads, set:

```sh
KAKAO_DEBUG_CAPTURE_REDACTED_PAYLOAD=1
```

Only one redacted sample is captured at:

```text
~/.openclaw/state/kakao-redacted-payload-sample.json
```

The capture stores redacted payload data, group id candidate path presence, and hashed id candidates. It never stores callback URLs, tokens, cookies, sessions, authorization values, or raw external user ids.

Group allowlist enforcement is complete only if a live development-channel payload contains a stable group/chatroom identifier. Until then, use user allowlist or pairing as the verified access control.
