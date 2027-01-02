# Changelog

All notable changes to **dsh-voice-live** are documented in this file.

## [1.0.0-alpha.1] — Unreleased

### Added
- Local **`tinyasr:en-ru-uk`** STT backend (`voice-link/providers/stt/tinyasr.js` + `tinyasr-worker.js`) running [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr/tree/main) INT4 Zipformer WebAssembly inside Node `worker_threads` with zero Python/Rust dependencies, built-in Silero VAD + end-of-turn detection, configurable `DSH_TINYASR_DIR` (defaults to `~/.dsh/tinyasr/`), and automatic leading (`400 ms`) / trailing (`600 ms`) silence padding so short barge-in words decode reliably.
- Host-side safe task cancellation (`TaskTracker` in `packages/orchestrator/src/core/task-tracker.js`): tracks delegated voice tasks on isolated `next-turn` turns, cancels queued items via `agent.inbox.remove`, cancels exclusive active turns with `keepInbox: true`, confirms outcomes strictly on `session/event` `turn/end`, recognizes DSH `0.4.0-rc.2` synthetic `user/message` snapshots, and refuses ambiguous/mixed turns safely.
- Natural goodbye-during-active-task flow: first goodbye warns with varied non-repeating phrases (`ru`/`en`), second goodbye ends the call while leaving the task running, stop command stops the task and ends the call, and mid-warning barge-in (`"пока"`, `"завершай задачу"`) cuts off warning TTS immediately. Includes stuck-partial `listen.commit` flushing (with echo dedup), preserving `goodbyeConfirmPending` on `ifNeeded` resume and clarifying re-asks, and guaranteed spoken confirmation + `releaseThinking()` on interrupt.
- Long-press (`550 ms`) on DSH's native square Stop button to start/re-join voice chat without stopping a running task (short click remains native Stop), with dismissible onboarding hint `stop_long_press`.
- Adaptive UI locale binding (`resolveUiLocale` + optional `ctx.inject(['locale'])`): `ru` → Russian, `en` → English, any other language → English by default. Applied to `LiveCallButton` tooltips/hint, sidebar tab title/guide, `snapshotState().uiLocale`, and recent host status/error strings; spoken replies/STT continue using `voice.language`.
- Opt-in bounded diagnostic trace (`DSH_VOICE_DIAG=1` → `voice-diag.log`, capped at 64 KB inside `~/.dsh/voice-calls/`).
- Standalone opt-in **OpenAI Realtime API** STT (`openai:gpt-live-transcribe`) and TTS (`openai:gpt-realtime-2.1-mini`) using `OPENAI_API_KEY` from `~/.dsh/.credentials.yaml` / env (host-side only, never added to the automatic fallback chain, built on GA Realtime WebSocket endpoints ahead of OpenAI's legacy `/v1/audio/speech` and `whisper-1`/`gpt-4o-transcribe` shutdowns).
- Configurable **`utterancePauseMs`** (`Пауза`, `1.0–5.0 s`, default **`1.8 s`**) and **`vadSensitivity`** (`Порог`, `0–100%`, default **`85%`**) live sliders in STT settings.
- Live mic voice-energy extension (`voice.activity.touch { speaking: true }`), `turn.sending` and `turn.merged` browser events, and client-side `bufferedUserText` accumulation so the full growing phrase stays visible without flickering or false «Формулирую ответ…» states.
- Client playback serialization queue (`play.queue`) and `3.5 s` duplicate speech suppression (both `SpeakQueue` and client `playback.js`) to prevent overlapping double-voice replies.
- Host-side `IdleWatchdog` (10 min warning + 2 min auto-disconnect) active even when muted, with guaranteed chat summary card fallback when all models fail.
- Standalone rebrand to **dsh-voice-live** (`dvl-` CSS prefix, `/__dsh-voice-live/*` routes, `voice-live-settings.json` with automatic fallback read from legacy `voice-mode-settings.json`).
- Zero-dependency deterministic bundler (`scripts/build.mjs`) and repository hygiene check (`scripts/check-hygiene.mjs`).
- Single source of truth layer (`packages/shared/`): defaults, provider/model catalog, retired ID migrations, protocol constants, and text/persona utilities.
- Multi-agent instruction chain (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `docs/`, ADRs).
- Modular decomposition of `packages/orchestrator/src/`, `packages/client/src/` (including split `src/styles/*.css`), and `voice-link/providers/`.
- Behavioral unit and integration tests plus cross-platform CI matrix (`ubuntu-latest` and `windows-latest`).

### Changed
- Reworked ambient glow & halftone dot grid to GPU-composited `transform: translate3d(...) scale(...)` + `opacity` (zero full-screen `filter: blur(...)`), `20`-bucket smooth alpha batching at `20 FPS`, `250 ms` layout rect cache, exact dock↔composer gap row centering, and full `rAF` stop when set to `off`.
- Preserved `agentProgress` and `agentContext` across model rate limits, timeouts, and unavailability so `PendingTurns` resumes the exact same agent thread from where it stopped after model recovery or model switching.
- Kept the model's spoken caption (`speakingText`) visible after audio finishes until the user starts speaking again.
- Raised `UTTERANCE_MAX_HOLD_MS` from `8 s` to `60 s` and re-merged unspoken premature `VoiceChat` turns when the user keeps speaking.
- Tuned barge-in parameters for reliable short-word interruption (`BARGE_IN_HOLD_MS: 128`, `BARGE_IN_PREROLL_MAX: 12` with `>= 800 ms` time-based floor, `BARGE_IN_VERIFY_MS: 2600`, `bargeCommitTimer: 1050 ms`, soft keepalive RMS `0.012`, `240 ms` client silence separator, `550 ms` confirm-mode partial commit delay, gentler `computeBargeInThreshold` scaling).
- Hardened ambient glow visibility suspension on DSH global panels, modals, blur, and hidden tabs; `endLiveLocal()` closes the drawer and all popovers on explicit hang-up.
- Delegated voice tasks in `ThreadManager` now default to `'next-turn'` (instead of `'next-step'`) with pre-send `callGen`/`stopRequested` guards and `prepareSend()` before `agent.send()`.
- Migrated timer service injection from `'timer'` to `'std:timer'` for DeepSeek Harness `0.4.0+` (verified on `0.4.0-rc.2`).
- Expanded goodbye phrase detection and added `action: "goodbye"` plus client audio drain (`pendingGoodbyeEnd`) so farewells finish playing before disconnecting.
- Hardened Faster-Whisper hallucination filtering in `whisper_stt.py` (`dimatorzok` and subtitle-credit variants) and fixed blank-chat `SessionFormatError` (`turn: 1` in `call-store.js`).
- Removed hardcoded personal paths and machine-specific Python paths.
- Replaced synchronous `spawnSync` Whisper probing with async `execFile`.
- Removed the unimplemented ElevenLabs placeholder option from the TTS model selector.
- Consolidated credential lookup into a single orchestrator module.

### Preserved
- Live fast-chat lane (`VoiceChat`) with unified persona and working-agent delegation.
- Gemini Live STT + automatic failover to local Faster-Whisper.
- Gemini REST TTS + Cartesia Sonic 3.6 with full paginated voice catalog and local gender/language filters.
- Soft pause-and-verify barge-in, non-speech filtering, speech rate/volume controls, ambient hybrid halftone glow.
- Chronological chat-pinned call cards (`name: 'voice-call'`) and Right Sidebar summary tab, reading existing `~/.dsh/voice-calls/call-*.md` archives without breaking prior sessions.
