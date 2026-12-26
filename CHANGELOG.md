# Changelog

All notable changes to **dsh-voice-live** are documented in this file.

## [1.0.0-alpha.1] — Unreleased

### Added
- Standalone rebrand to **dsh-voice-live** (`dvl-` CSS prefix, `/__dsh-voice-live/*` routes, `voice-live-settings.json` with automatic fallback read from legacy `voice-mode-settings.json`).
- Zero-dependency deterministic bundler (`scripts/build.mjs`) and repository hygiene check (`scripts/check-hygiene.mjs`).
- Single source of truth layer (`packages/shared/`): defaults, provider/model catalog, retired ID migrations, protocol constants, and text/persona utilities.
- Multi-agent instruction chain (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `docs/`, ADRs).
- Modular decomposition of `packages/orchestrator/src/`, `packages/client/src/` (including split `src/styles/*.css`), and `voice-link/providers/`.
- Behavioral unit and integration tests plus cross-platform CI matrix (`ubuntu-latest` and `windows-latest`).

### Changed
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
