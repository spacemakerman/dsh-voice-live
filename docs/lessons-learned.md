# Lessons Learned — dsh-voice-live

Concise record of real bugs, regressions, and architectural pitfalls already solved in this repository so contributors and AI agents do not repeat them.

## 1. DeepSeek Harness (DSH) compatibility

- **DSH `0.4.0-rc.1` timer service rename:** `inject: ['timer', ...]` fails to activate in DSH `0.4.0+`. Both `packages/orchestrator/src/index.js` and `packages/client/src/index.js` must inject `'std:timer'`.
- **Blank chat `SessionFormatError` (`turn: 0`):** DSH session log v4 validates turn numbering starting at `1`. When materializing a call card into an empty chat (`call-store.js`), always use `turn: 1` (never `turn: 0`).
- **DSH Desktop restart safety:** never kill/restart DSH Desktop via Windows Task Scheduler with a console action (`powershell.exe`); it leaves stray terminal windows. Always ask the user to close and reopen DSH Desktop manually after rebuilding bundles.
- **Bundles are generated artifacts:** never hand-edit `packages/orchestrator/plugin.cjs` or `packages/client/lib/client.js`. Always edit source modules and run `npm run build && npm run verify`.

## 2. STT, end-of-speech & idle watchdog

- **Never cut off long utterances with a short `maxHold`:** `UTTERANCE_MAX_HOLD_MS = 8000` forcibly flushed mid-sentence during 10–15 s task descriptions. Keep the generous `60000 ms` safety cap.
- **False `«Формулирую ответ…»` on client `stt.committed`:** streaming/VAD engines (`tinyasr`, `faster-whisper`) emit `stt.committed` on short internal pauses while the host is still buffering (`utterancePauseMs`, default `1800 ms`). Never switch client UI to `phase: 'thinking'` or wipe `partial` on `stt.committed` during `liveActive` — accumulate into `bufferedUserText` and enter `thinking` strictly on the host's `turn.sending` event.
- **Restore merged text on continuation (`turn.merged`):** when the user resumes talking while `VoiceChat.pending` is still unspoken, the host cancels the premature turn and pulls its text back into `pendingUtterance`. Emit `turn.merged` immediately so the client restores `bufferedUserText` with zero flicker.
- **Live mic signal prevents mid-word flush:** STT engines emit `partial` only when decoded text changes, so send throttled `voice.activity.touch` (`{ speaking: true }`) from `mic.js` while real voice energy is present.
- **`tinyasr` early `stop()` dropped pending audio:** calling `stop()` before the WASM worker finished loading set `this.stopped = true`, causing `_flushPending()` to discard buffered audio. Use `_stopAfterReady` so buffered chunks flush before closing the worker.
- **Whisper subtitle hallucinations:** silence/noise triggers credits such as `dimatorzok` and subtitle lines; keep `HALLUCINATION_PATTERNS` in `whisper_stt.py` and `classifyNonSpeech()` in `packages/shared/text-utils.js`.
- **Host-side `IdleWatchdog`:** client-side idle timers broke when muted or stuck in `thinking`/`speaking`. Keep the authoritative `10 min warn + 2 min drop` timer on the host (`idle-watchdog.js`) with a guaranteed chat summary card even if all LLMs fail.

## 3. TTS playback, barge-in & goodbye

- **Double-voice overlapping replies:** the host marks `SpeakQueue` finished once WAV bytes leave `voice-link`, not when browser playback ends. Always serialize playback on the client (`play.queue` / `play.playingId`), suppress identical text within `3.5 s` on both host and client, guard against duplicate `done: true`, and mute/detach `<audio>` (`muted = true; pause(); src = ''`) before falling back to WebAudio.
- **Premature goodbye cutoff:** never tear down the live call immediately on `call.ended { reason: 'goodbye' }`. Wait for active farewell audio to drain (`pendingGoodbyeEnd` with a `15 s` safety timeout).
- **Persistent spoken caption:** keep `speakingText` visible after audio finishes while `liveActive` is true; clear it when the user starts speaking (`stt.partial` / `stt.committed`).
- **Hardcoded barge-in threshold was too loud:** normal speech with Chrome AEC/NS/AGC sits around RMS `0.025–0.06`. Keep `computeBargeInThreshold` wired to `vadSensitivity` (default `0.85` / `85%`, slider `0–100%`), `BARGE_IN_HOLD_MS: 128`, `BARGE_IN_VERIFY_MS: 2600`, and `>= 800 ms` time-based pre-roll.
- **`tinyasr` drops short barge-in words without silence padding:** when mic streaming is suppressed during TTS, `silero_vad` + Zipformer can silently return empty output for a ~400 ms `"Пока"` with no leading/trailing silence. Keep automatic `400 ms` leading / `600 ms` trailing silence padding in `tinyasr-worker.js`, `240 ms` pre-roll separator in `mic.js`, and host `listen.commit` fallback with echo dedup (ignoring noise partials/commits so they never reset the pending timer).
- **Preserve `goodbyeConfirmPending` across resumes & clarifying re-asks:** `voice.listen.start({ ifNeeded: true })` and clarifying `VoiceChat` `answer` turns must not clear `goodbyeConfirmPending` (caused infinite goodbye loops and silent cancels). Outside `goodbyeConfirmPending`, `IntentRouter` `interrupt` must always speak confirmation/error and call `releaseThinking()`.

## 4. Rate limits & task progress preservation

- **Never wipe `agentProgress` on rate-limit pause:** `releaseThinking` and `agent/error` previously cleared `state.agentProgress`, and `PendingTurns.probeSilently()` / `retryNow()` routed paused agent tasks back to fast-chat (`voiceChat.respond`) instead of continuing the agent thread.
- Always keep `agentContext` (`sessionId`, `step`, `tool`, `progressText`, `originalText`) inside `PendingTurns` and call `resumeAgentTask()` (`state.threads.message`) on recovery or model switch (`checkModelSwitch`).

## 5. Ambient glow & Electron GPU usage

- **Avoid full-screen `filter: blur(64px)` + `mix-blend-mode: screen`:** updating `radial-gradient` geometry under a blur filter every frame forces Chromium to re-rasterize and blur the whole viewport (14–15% GPU 3D). Use pre-feathered gradients moved strictly via GPU-composited `transform: translate3d(...) scale(...)` and `opacity`.
- **Avoid coarse alpha bucketing on dot grids:** `DOT_ALPHA_BUCKETS = 4` created visible concentric contrast rings. Keep `DOT_ALPHA_BUCKETS = 20` at `20 FPS` with skip-unchanged keys and `250 ms` cached layout rects.
- **Align dot rows to the dock↔composer gap:** use `computeGapMidY` and `computeGridOffset` (and clamp `minY`/`minX` without losing `oy`/`ox` phase) so dots stay pixel-centered in the gap.
- **Stop `rAF` when `glowStyle === 'off'`:** clear canvases once and do not keep scheduling `requestAnimationFrame` unless `speakSync` needs word-progress updates.

## 6. Git & repository hygiene

- **Never push to `upstream` (`yankihue/deepseek-harness-voice-mode`):** `upstream` push URL is set to `no_push`. Push only to `origin` (`spacemakerman/dsh-voice-live`).
- **Keep local files out of git:** machine-specific handoffs (`HANDOFF.local.md`), historical archives (`docs/local/`), settings, call transcripts, and `.bak*` files must stay gitignored. Always run `npm run verify` (`build:check` + tests + `check:hygiene`).
- **Preserve GitHub-only README sections:** the public GitHub `README.md` may contain CI/release badges and `docs/assets/*.png` screenshots; keep them intact when updating documentation.

## 7. Safe task cancellation (DSH `0.4.0-rc.2`)

- **Bind `wakeId` before `agent.send()`:** DSH may fire `agent/inbox/inserted` / `agent/inbox/claimed` synchronously inside `send()`; always call `taskTracker.prepareSend()` first.
- **Ignore synthetic `user/message` snapshots:** DSH `0.4.0-rc.2` emits `runtime-context`, `ptc-mode`, `skill-catalog`, `time-context`, `agent-instructions`, and `model-selection` messages inside the same turn; treat them as non-foreign while staying fail-closed on real foreign messages.
- **Default delegated tasks to `'next-turn'`:** `'next-step'` merges into a running turn and makes isolated cancellation impossible. Always pass `keepInbox: true` to `agent.cancel` and confirm strictly on `turn/end`.
