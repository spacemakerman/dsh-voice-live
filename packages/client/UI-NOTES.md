# Voice client — integration notes (Antigravity live UI)

## Component tree
- `conversation.input.right` `dsh-voice-call` (order 10): 32×32 composer live call button
  matching DSH's InputBar trailing toolbar. One click starts a live call (auto-powers on
  the engine if off, connects WS, acquires mic, binds active `sessionId`, starts continuous
  listening) or cleanly ends the active call.
- `conversation.input.dock` `dsh-voice-dock` (order 50): docked live voice panel directly
  above the composer card in monochrome white / DeepSeek brand blue with directional
  background glow (left white = user speech, right blue = AI speech), word-by-word synced
  caption, inline Mute (pauses upstream STT cleanly), Interrupt, History/Models drawer
  (includes engine power toggle), and Stop pill. Hidden while idle.
- `shell.overlay` `dsh-voice-pill` (order 50): compact fallback pill rendered ONLY when
  a live call/error is active and no composer dock is currently mounted (e.g. non-chat pages).
  The legacy `sidebar.footer.action` mic button has been removed.

## States & protocol
- Host FSM: `disconnected | ready | listening | thinking | speaking` (+ client `connecting`
  and `userMuted`). Continuous `liveMode` stays open across turns and resumes listening
  immediately when TTS playback ends or is interrupted.
- Host RPC: `voice.handshake`, `voice.state.get`, `voice.listen.start` (accepts
  `mode:'live'`, `sessionId`), `voice.listen.stop`, `voice.call.stop`, `voice.session.bind`,
  `voice.error.clear`, `voice.config.get/set`, `voice.threads.list`, `voice.thread.interrupt`.
- `tts.start` carries `{ id, text }` so the dock highlights spoken words in sync with
  `AudioContext.currentTime` and decoded buffer durations.
- Saying a standalone goodbye phrase ("пока", "до свидания", "заверши разговор", "bye",
  "goodbye") during `liveMode` ends the call cleanly via `call.ended` without forwarding
  it to the agent.
- Microphone input remains suppressed (`mic.suppress = true`) during TTS playback to prevent
  acoustic feedback; the inline Interrupt button cancels TTS and immediately reopens the mic.

## Transport
HTTP RPC `POST /__dsh-voice/rpc/<method>`; WS `/__dsh-voice/ws?t=<token>` (using
`globalThis.__DSH_TRANSPORT__.streamBaseUrl` on DSH Desktop), binary out = Int16LE 16 kHz
mono PCM (~4096-sample chunks from AudioWorklet).
