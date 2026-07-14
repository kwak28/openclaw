---
summary: "Session-scoped one-question interview mode with final reply guardrails"
read_when:
  - You want the agent to ask one focused question at a time
  - You are enabling, disabling, or auditing Grill Me mode
  - You need to understand how final replies are normalized
title: "Grill Me plugin"
---

The Grill Me plugin provides a session-scoped interview mode. The bundled
plugin is enabled by default, but interview mode is off until a user enables
it for the current session.

## Commands

```text
/grill-me on
/grill-me off
/grill-me status
```

`on` stores mode state for the current session. `off` removes it. The stored
key is a SHA-256 digest of the session key, and the value contains only the
enabled flag and update time.

To disable the plugin itself instead of the session mode:

```bash
openclaw plugins disable grill-me
```

The plugin has no config keys and does not make additional model calls.

## Reply behavior

While mode is on, the plugin adds a short system instruction asking for one
focused question. It also applies a final delivery guard:

- intermediate text-only blocks are suppressed;
- operational errors, status notices, fallback notices, and compaction
  notices are not rewritten;
- a normal final reply passes only when it has exactly one `?` or full-width
  `？` question mark and its last sentence is that question;
- known metadata envelopes, ids, timestamps, and case variants cause the reply
  to be replaced instead of delivered;
- invalid final text is replaced with one generic Korean or English fallback
  question based on the active prompt;
- rich presentation fields and stale text-to-speech media are removed when a
  reply is normalized.

The fallback cache is process-local, bounded, and expires after five minutes.
It stores a generic question, not the original prompt.

## Scope and limitations

- Mode is isolated by session and does not affect another conversation.
- The final guard runs late in the reply pipeline so it checks the payload
  closest to delivery.
- The punctuation contract counts both `?` and the full-width `？` character.
- Delivery errors and other operational notices remain visible even when they
  do not follow the one-question format.
