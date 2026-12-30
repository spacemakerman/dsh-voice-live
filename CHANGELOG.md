# Changelog

All notable changes to **dsh-voice-live** are documented in this file.

## [1.0.0-alpha.1] — Unreleased

### Added
- Local **`tinyasr:en-ru-uk`** STT backend (`voice-link/providers/stt/tinyasr.js` + `tinyasr-worker.js`) running `dkaraush/tinyasr` INT4 Zipformer WebAssembly inside Node `worker_threads` with zero Python/Rust dependencies, built-in Silero VAD + end-of-turn detection, and configurable `DSH_TINYASR_DIR` (defaults to `~/.dsh/tinyasr/`).
- Host-side `IdleWatchdog` (10 min warning + 2 min auto-disconnect) active even when muted, with guaranteed chat summary card fallback when all models fail.
- Standalone rebrand to **dsh-voice-live** (`dvl-` CSS prefix, `/__dsh-voice-live/*` routes, `voice-live-settings.json` with automatic fallback read from legacy `voice-mode-settings.json`).
- Zero-dependency deterministic bundler (`scripts/build.mjs`) and repository hygiene check (`scripts/check-hygiene.mjs`).
- Single source of truth layer (`packages/shared/`): defaults, provider/model catalog, retired ID migrations, protocol constants, and text/persona utilities.
- Multi-agent instruction chain (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `docs/`, ADRs).
- Modular decomposition of `packages/orchestrator/src/`, `packages/client/src/` (including split `src/styles/*.css`), and `voice-link/providers/`.
- Behavioral unit and integration tests plus cross-platform CI matrix (`ubuntu-latest` and `windows-latest`).

### Changed
- Migrated timer service injection from `'timer'` to `'std:timer'` for DeepSeek Harness `0.4.0-rc.1`.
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
