# Project Status

**Plugin:** `dsh-voice-live` (`1.0.0-alpha.1`, unreleased)
**Runtime:** Node.js >= 22, zero runtime dependencies, verified on DSH Desktop 0.3.0-rc.5.

## Working

- Fast `VoiceChat` live conversational lane + delegation to bound agent thread with unified persona.
- Gemini Live STT + automatic failover to local Faster-Whisper (`auto`, `large-v3`/`small`/`base`/`tiny`).
- Gemini REST TTS (`gemini-3.8-flash-lite-tts` default) + Cartesia Sonic (`sonic-3.6` default) with full paginated voice catalog and local language/gender filtering.
- Atomic settings persistence (`~/.dsh/voice-live-settings.json`, silent fallback read from legacy `~/.dsh/voice-mode-settings.json`).
- Soft pause-and-verify barge-in, non-speech filtering, pitch-preserving speed control (0.5x–2.5x), speaker mute, neutral model-switch status bar with auto-reconnect.
- Call summaries saved to `~/.dsh/voice-calls/call-*.md`, pinned chronologically in chat (`name: 'voice-call'`), viewable in DSH Right Sidebar.

## Known limitations / next tasks

- Cartesia `<select>` renders all ~1037 voices without search/virtualization.
- Fine-tune ambient glow intensity (slightly dimmer) — separate UI task in `packages/client/src/styles/glow.css` & `effects/glow.js`.
- Arbitrate overlapping task completion announcements vs active `VoiceChat` dialogue — tracked by [ADR 0004](./adr/0004-speech-arbitration-chat-vs-task.md) in `packages/orchestrator/src/core/speak-queue.js`.
- Live DSH Desktop check needed after the `dsh-voice-live` rebrand/refactor and profile link update.
