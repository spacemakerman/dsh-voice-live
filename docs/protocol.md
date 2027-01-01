# Wire Protocol — dsh-voice-live

Current contract across Browser ↔ Host ↔ `voice-link` helper.
(The superseded upstream ElevenLabs spec lives in [docs/archive/upstream/PROTOCOL.md](./archive/upstream/PROTOCOL.md).)

## 1. Host HTTP RPC (`POST /__dsh-voice-live/rpc/<method>`)

Security guards: loopback `remoteAddress`, loopback `Host`, `Content-Type: application/json`, same-origin `Origin` / `Sec-Fetch-Site` (with headerless Electron-forwarded exception for DSH Desktop).

Key methods:
- Session & state: `voice.handshake`, `voice.state.get` (includes `tasks` and DSH-derived `uiLocale`), `voice.session.bind`, `voice.error.clear`, `voice.diag.ping`
- Live call: `voice.listen.start` (`ifNeeded`/`resume` preserve active `goodbyeConfirmPending`), `voice.listen.stop`, `voice.listen.pause`, `voice.call.stop` (optional `{ stopTaskId }`), `voice.activity.touch` (`{ speaking?: boolean }` resets idle watchdog and extends the utterance pause buffer while mic energy is active)
- Speech & agent control: `voice.tts.say`, `voice.tts.cancel`, `voice.agent.cancel`
- Delegated tasks: `voice.tasks.list`, `voice.task.cancel`, `voice.task.dismiss`
- Threads & history: `voice.threads.list`, `voice.thread.create`, `voice.thread.message`, `voice.thread.interrupt`, `voice.history.recent`
- Config & catalogs: `voice.config.get`, `voice.config.set`, `voice.tts.voices`, `voice.stt.status`
- Call summaries: `voice.calls.list`, `voice.calls.get`, `voice.calls.dismiss`

Also exposed on dynamic Cordis runners via `harness.handle(name, ...)`.

## 2. Browser ↔ Helper WebSocket (`/__dsh-voice-live/ws?t=<one-time-token>`)

- **C → S:** `hello`, `listen.start`, `listen.stop`, `listen.commit` (flushes buffered short speech in local STT such as `tinyasr`), `tts.speak`, `tts.cancel`, `ping`, raw binary PCM16 (16 kHz mono s16le).
- **S → C:** `ready`, `session.state`, `stt.partial`, `stt.committed`, `stt.backend`, `stt.fallback`, `stt.error`, `turn.sending`, `turn.merged`, `tasks.updated`, `tts.start`, `tts.audio`, `tts.canceled`, `tts.error`, `call.idle.warning`, `call.ended`, `call.summary`, `pong`, `error`.

Note: `turn.sending` fires only when the host finishes waiting the configured silence pause (`utterancePauseMs`) and actually routes the merged phrase to the model; `turn.merged` fires if the user continues speaking while `VoiceChat` is still thinking so the client restores the full merged sentence without flickering.

Every `tts.speak` emits exactly one terminal event: `tts.audio{done:true}`, `tts.canceled`, or `tts.error`.

## 3. Host ↔ Helper stdio framing

- **JSON control lines** (first byte `0x7B` `'{'`, terminated by `\n`):
  - Host → Helper: `init`, `socket.attach`, `socket.detach`, `stop`
  - Helper → Host: `ready`, `socket.open`, `socket.close`, `log`, `stopped`, `error`
- **Binary tunnel records:** `magic(u32 BE = 0x0D510001) | connIdx(u8) | len(u32 BE) | payload(len)`
  - Bare JSON payloads starting with `'{'` are wrapped into RFC 6455 text frames on the host→browser leg (using proper 64-bit extended length for payloads >= 64 KiB).

Canonical constants live in `packages/shared/protocol.js`.
