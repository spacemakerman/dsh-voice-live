# Project Status

**Plugin:** `dsh-voice-live` (`1.0.0-alpha.1`, unreleased)
**Runtime:** Node.js >= 22, zero runtime dependencies, verified on DSH Desktop 0.4.0-rc.2 (`std:timer`).

## Glow visibility (offline regression coverage)

DSH Desktop 0.4.0-rc.1 keeps shell.overlay alive when ui-layout replaces
the conversation with a global panel (e.g. Plugins or Automation). The
session IDs can still match. The bundled ui-settings-general dialog instead
uses `data-shortcut-modal="settings"` over a mounted conversation.

Watching only the dismissing click missed delayed navigation. The renderer
now requires a mounted, measured call panel, never viewport or composer-only
coordinates. The floating pill works independently. While the dock exists,
window blur, document hiding, global panels and modal dialogs suspend effects
and hints and close both small popovers without changing drawer preferences.
Return remeasures the panel and restores the selected mode and brightness.

Desktop check pending: open the glow controls with the voice drawer collapsed
and expanded. Visit Automation directly and via Plugins, including after
dismissal, then return via the pill. Check modal settings, Alt+Tab, minimize,
other chats, grid/aurora/hybrid/off and captions during playback.

## Working

- Fast `VoiceChat` live conversational lane + delegation to bound agent thread with unified persona.
- Host-side `IdleWatchdog` (10 min warning + 2 min auto-disconnect = 12 min total, even when muted or if all models fail, posting a `voice-call` card in chat).
- Expanded Russian/English goodbye recognition (`isGoodbyePhrase` + `action: "goodbye"`), waiting for active farewell audio playback to finish before tearing down the call.
- Gemini Live STT + automatic failover to local Faster-Whisper (`auto`, `large-v3`/`small`/`base`/`tiny`) with optional local Silero VAD (`silero-vad` + `onnxruntime`) and hardened hallucination filtering.
- Local **`tinyasr:en-ru-uk`** STT option ([`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr/tree/main) INT4 Zipformer WASM in Node `worker_threads`, ~34 MiB with built-in Silero VAD + end-of-turn detection; no Python/Rust/CUDA required; 1 language per session). Verified live on DSH Desktop.
- Live utterance coalescing (`utterancePauseMs`, default **`1.8 s`**, configurable `1.0–5.0 s`) with live mic voice-energy extension, `turn.sending` / `turn.merged` events (no premature «Формулирую ответ…» or flicker when continuing a thought), `60 s` safety ceiling, and cancellation/re-merging of unspoken premature `VoiceChat` requests.
- Tunable barge-in sensitivity (`vadSensitivity`, default **`85%`**) live slider in STT settings.
- Preserved agent task progress across model rate limits, timeouts, and unavailability: `PendingTurns` stores `agentContext` (`sessionId`, `step`, `tool`, original request) and resumes the exact same thread from where it stopped when the model recovers or another model is selected.
- Client playback serialization queue (`play.queue`) + `3.5 s` duplicate suppression (eliminates overlapping double-voice replies), and persistent spoken caption (`speakingText`) kept visible until the user starts speaking.
- GPU-friendly ambient glow & halftone dot grid: pre-feathered gradients animated via `transform: translate3d(...) scale(...)` (zero full-screen `filter: blur(...)` and no `backdrop-filter` behind the dock), `1.25` DPR cap, dirty-rect `clearRect`, `20`-bucket smooth alpha batching at `20 FPS` (full `tick` throttled to `20 FPS` in `grid`-only mode), `dt`-scaled drift frozen during quiet/muted pauses for 100% key-cache hits, `250 ms` layout rect cache, exact dot-row centering in the dock↔composer gap, strict `aurora`/`grid` CSS layer isolation, and complete `rAF` stop when set to `off`.
- Multi-provider TTS with automatic fallback (**`Cartesia → Gemini → Edge TTS → Silero`**): Gemini REST TTS (`gemini-3.8-flash-lite-tts` default, default voice `Aoede`), Cartesia Sonic (`sonic-3.6` default, paginated catalog + filters), optional free Edge TTS via warm Python daemon (unofficial Microsoft endpoint), and optional local offline Russian Silero TTS (`silero:v4_ru`, official `models.silero.ai` only, CC BY-NC 4.0).
- Source-aware speech arbitration (`SpeakQueue` + `VoiceChat` + `ThreadManager`): task completions wait cleanly behind active dialog, never overwrite in-flight speech, deduplicate identical summaries, and add a brief transition lead-in (see [ADR 0004](./adr/0004-speech-arbitration-chat-vs-task.md)).
- Atomic settings persistence (`~/.dsh/voice-live-settings.json`, silent fallback read from legacy `~/.dsh/voice-mode-settings.json`).
- Safe delegated task cancellation (`TaskTracker` with `next-turn` isolation, `agent.inbox.remove`, `keepInbox: true`, `turn/end` confirmation, DSH `0.4.0-rc.2` synthetic snapshot filtering, and `VoiceChat` truth reporting).
- Natural goodbye-during-active-task flow with varied non-repeating warnings, mid-warning barge-in (`"пока"`, `"завершай задачу"`), `listen.commit` flushing with `tinyasr` leading/trailing silence padding (`400 ms` / `600 ms`), echo dedup, and guaranteed confirmation + `releaseThinking()` on interrupt.
- Adaptive UI locale binding (`resolveUiLocale` reading DSH `locale`: `ru` → `ru`, `en` → `en`, others → `en`) wired into `LiveCallButton` tooltips/hint, sidebar tab title/guide, `voice.state.get`, and recent host status/error strings (`voice.language` still controls spoken replies/STT).
- Soft pause-and-verify barge-in (`BARGE_IN_HOLD_MS: 128`, `BARGE_IN_VERIFY_MS: 2600`, `1050 ms` commit wait, `>= 800 ms` pre-roll), non-speech filtering, pitch-preserving speed control (0.5x–2.5x), speaker mute, neutral model-switch status bar with auto-reconnect.
- Long-press (`550 ms`) on DSH's native square Stop button AND an animated slide-out voice capsule emerging from the left side of Stop while no voice call is active in this chat start/re-join voice chat with one tap without stopping the running task (short click on Stop keeps native Stop behavior); covered by the toggleable onboarding hints (`stop_long_press`).
- Dock aligned to working chat column width (`--dsh-chat-content-width`), crisp Lucide-style `24×24` icons, double-click glow settings popover (4 modes + brightness slider, slim rails), synchronized flowing left↔right glow & dot grid visible through translucent dock gradient.
- Call summaries saved to `~/.dsh/voice-calls/call-*.md`, pinned chronologically in chat (`name: 'voice-call'`), viewable in DSH Right Sidebar.

## Known limitations / next tasks

- Cartesia `<select>` renders all ~1037 voices without search/virtualization.
- Optional UX polish: mark `Edge TTS` as `(не установлен)` in the model selector when `edge_tts` is absent from Python.
- Live DSH Desktop check needed for Edge TTS fallback, speech arbitration after restart, and switching DSH UI locale to verify dynamic `ru`/`en` switching.
- Full UI i18n dictionary for older settings, dock, and sidebar screens (recent additions and host status/error strings are already localized for `ru`/`en`).
- GitHub Code scanning (AI Scan) hardening (all 6 open alerts addressed locally; awaiting AI Scan re-run on `main`):
  - `#3 Medium (CWE-732)` `call-store.js` & `#2 Low (CWE-494)` `silero_tts_bridge.py`: **closed as fixed** on AI Scan #2 (`c41f4b1`).
  - `#4 High (CWE-427)` `packages/orchestrator/src/stt/local-status.js`: resolved Python only from absolute `PATH` entries, stripped API keys + `PYTHONPATH`/`PYTHONHOME`, set `cwd: os.tmpdir()`, and dropped `""`/`"."` from `sys.path` before importing `json` / `importlib.util`.
  - `#1 Medium (CWE-770)` `voice-link/core/wsio.js`: enforced both cumulative `maxMessageLen` byte cap and `maxFragments = 4096` fragment count cap on continuation frames.
  - `#8 Medium (CWE-732)` `packages/orchestrator/src/transport/helper-process.js`: enforced `0o700` dir / `0o600` file permissions on `voice-diag.log` (create, rotate, append).
  - `#7 / #6 Medium (CWE-200)` `voice-link/providers/stt/faster-whisper.js` & `voice-link/providers/tts/edge-tts.js` (reused by `silero-tts.js`): removed `OPENAI_API_KEY` inside `cleanPythonEnv()`.
  - `#5 Medium (CWE-400)` `voice-link/core/bridge.js`: capped concurrent `ttsActive` utterances at `MAX_ACTIVE_TTS = 4`.
