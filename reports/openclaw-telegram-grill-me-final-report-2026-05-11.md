# OpenClaw Telegram Grill-me 최종 보고서

작성일: 2026-05-11

## 요약

OpenClaw의 기존 Telegram 채널에 `grill-me` 모드를 연결하고, 실제 Telegram 봇을 통해 라이브 smoke test를 완료했다. BotFather에서 생성한 봇은 `OpenClaw Grill`이며 Telegram username은 `@openclaw_grill_5100_bot`이다.

토큰 값은 보고서와 zip에 포함하지 않았다. 로컬 토큰은 `~/.openclaw/secrets/telegram-bot-token`에 저장했고 파일 권한은 `600`으로 설정했다.

## 로컬 설정 결과

- Telegram account id: `openclaw-grill`
- Token source: `tokenFile`
- Token file: `~/.openclaw/secrets/telegram-bot-token`
- DM policy: `pairing`
- Group policy: `disabled`
- Gateway bind: `127.0.0.1`
- Gateway port: `18789`
- Gateway status: `RPC probe: ok`

## Pairing 결과

Telegram DM의 첫 메시지로 pairing code가 생성되었고, 다음 형식의 명령으로 승인했다.

```bash
openclaw pairing approve telegram <PAIRING_CODE> --account openclaw-grill
```

승인 결과는 Telegram sender가 allowlist에 추가되는 방식이었다. 실제 sender id는 보고서에 포함하지 않았다.

## Grill-me 동작 확인

확인한 Telegram 명령:

```text
/grill_me status
/grill_me on <topic>
/grill_me off
```

최종 라이브 smoke test:

```text
/grill_me off
/grill_me on 가격 정책을 무료 체험으로 갈지 바로 유료로 갈지 결정하고 싶어
/grill_me off
```

확인 결과:

- `/grill_me off`는 `Chat mode reset.` 응답과 함께 모드를 해제했다.
- `/grill_me on <topic>`은 별도 enable ack만 보내는 대신 같은 턴에 바로 agent 실행으로 이어졌다.
- 응답은 한국어를 유지했다.
- 응답은 현재 working assumption을 먼저 밝혔다.
- 응답은 recommended default position과 이유를 포함했다.
- 응답은 마지막 문장이 하나의 focused question으로 끝났다.

## 발견한 mismatch와 조치

라이브 smoke test 중 두 가지 mismatch를 발견했다.

1. `/grill_me on <topic>`이 같은 턴에 grill-me 답변으로 이어지지 않고 enable ack만 보내는 경로가 있었다.
2. 한 grill-me 응답이 마지막 질문 뒤에 번호 목록을 붙여, "질문으로 끝나야 한다"는 요구와 어긋났다.

이에 대해 최소 패치를 적용했다.

변경 파일:

- `src/auto-reply/reply/get-reply-inline-actions.ts`
- `src/auto-reply/reply/get-reply-inline-actions.skip-when-config-empty.test.ts`
- `src/auto-reply/chat-mode.ts`
- `src/auto-reply/chat-mode.test.ts`

## 테스트 결과

처음 시도한 명령:

```bash
node scripts/run-vitest.mjs run --config test/vitest/vitest.unit.config.ts src/auto-reply/reply/get-reply-inline-actions.skip-when-config-empty.test.ts src/auto-reply/reply/directive-handling.mixed-inline.test.ts src/auto-reply/reply.directive.parse.test.ts src/auto-reply/chat-mode.test.ts extensions/telegram/src/bot.create-telegram-bot.test.ts src/auto-reply/commands-registry.test.ts
```

결과:

- `pnpm` 실행 파일을 찾지 못해 실패했다.

대체 실행 명령:

```bash
node --no-maglev node_modules/vitest/vitest.mjs run src/auto-reply/reply/get-reply-inline-actions.skip-when-config-empty.test.ts src/auto-reply/reply/directive-handling.mixed-inline.test.ts src/auto-reply/reply.directive.parse.test.ts src/auto-reply/chat-mode.test.ts extensions/telegram/src/bot.create-telegram-bot.test.ts src/auto-reply/commands-registry.test.ts
```

결과:

- Test files: `6 passed`
- Tests: `127 passed`

추가 검사:

```bash
git diff --check -- src ui extensions docs
```

결과:

- 통과

## 배포/실행 상태

로컬 repo build 산출물을 설치된 OpenClaw package 경로에 반영했다.

설치 package dist 백업:

```text
~/.openclaw/lib/node_modules/openclaw/dist.backup.grill-20260511-185937
```

현재 LaunchAgent command:

```text
~/.openclaw/tools/node-v22.22.0/bin/node ~/.openclaw/lib/node_modules/openclaw/dist/entry.js gateway --port 18789
```

현재 gateway 상태:

```text
Runtime: running
RPC probe: ok
Listening: 127.0.0.1:18789
```

## 보안 주의

- Bot token은 보고서, zip, git diff에 포함하지 않았다.
- Token file은 `~/.openclaw/secrets/telegram-bot-token`에 두었다.
- Token file 권한은 `600`으로 설정했다.
- BotFather에서 받은 토큰은 검증 후 clipboard에서 제거했다.
- DM pairing 방식이므로 승인되지 않은 sender는 사용할 수 없다.
- 그룹 사용은 `groupPolicy: disabled` 상태다.

## 남은 제한

- persistent decision-map storage는 구현하지 않았다.
- grill-me의 decision tree는 현재 prompt-level/session behavior다.
- LLM 응답은 prompt로 강하게 제한했지만, 생성 모델 특성상 운영 중 간헐적 형식 이탈 가능성은 남아 있다.

## 결론

현재 상태는 Telegram 수동 smoke test 기준으로 사용 가능하다. `/grill_me`는 Telegram native command 형식으로 쓰고, `/grill`은 short text alias로 사용할 수 있다. `/grill-me`는 web/internal alias로 유지하되 Telegram 사용자 문서의 primary command로 권장하지 않는다.
