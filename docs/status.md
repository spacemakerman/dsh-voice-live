# Project Status

**Plugin:** `dsh-voice-live` (`1.0.0-alpha.1`, unreleased)
**Runtime:** Node.js >= 22, zero runtime dependencies, verified on DSH Desktop 0.3.0-rc.5.

## Working

- Fast `VoiceChat` live conversational lane + delegation to bound agent thread with unified persona.
- Gemini Live STT + automatic failover to local Faster-Whisper (`auto`, `large-v3`/`small`/`base`/`tiny`) with optional local Silero VAD (`silero-vad` + `onnxruntime`).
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
