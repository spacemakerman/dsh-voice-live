# Project Status

**Plugin:** `dsh-voice-live` (`1.0.0-alpha.1`, unreleased)
**Runtime:** Node.js >= 22, zero runtime dependencies, verified on DSH Desktop 0.4.0-rc.1 (`std:timer`).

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
- GPU-friendly ambient glow & halftone dot grid: pre-feathered gradients animated via `transform: translate3d(...) scale(...)` (zero full-screen `filter: blur(...)`), `20`-bucket smooth alpha batching at `20 FPS`, `250 ms` layout rect cache, exact dot-row centering in the dock↔composer gap, and complete `rAF` stop when set to `off`.
- Multi-provider TTS with automatic fallback (**`Cartesia → Gemini → Edge TTS → Silero`**): Gemini REST TTS (`gemini-3.8-flash-lite-tts` default, default voice `Aoede`), Cartesia Sonic (`sonic-3.6` default, paginated catalog + filters), optional free Edge TTS via warm Python daemon (unofficial Microsoft endpoint), and optional local offline Russian Silero TTS (`silero:v4_ru`, official `models.silero.ai` only, CC BY-NC 4.0).
- Source-aware speech arbitration (`SpeakQueue` + `VoiceChat` + `ThreadManager`): task completions wait cleanly behind active dialog, never overwrite in-flight speech, deduplicate identical summaries, and add a brief transition lead-in (see [ADR 0004](./adr/0004-speech-arbitration-chat-vs-task.md)).
- Atomic settings persistence (`~/.dsh/voice-live-settings.json`, silent fallback read from legacy `~/.dsh/voice-mode-settings.json`).
- Soft pause-and-verify barge-in, non-speech filtering, pitch-preserving speed control (0.5x–2.5x), speaker mute, neutral model-switch status bar with auto-reconnect.
- Dock aligned to working chat column width (`--dsh-chat-content-width`), crisp Lucide-style `24×24` icons, double-click glow settings popover (4 modes + brightness slider, slim rails), synchronized flowing left↔right glow & dot grid visible through translucent dock gradient.
- Call summaries saved to `~/.dsh/voice-calls/call-*.md`, pinned chronologically in chat (`name: 'voice-call'`), viewable in DSH Right Sidebar.

## Known limitations / next tasks

- Cartesia `<select>` renders all ~1037 voices without search/virtualization.
- Optional UX polish: mark `Edge TTS` as `(не установлен)` in the model selector when `edge_tts` is absent from Python.
- Live DSH Desktop check needed for Edge TTS fallback and speech arbitration after restart.
