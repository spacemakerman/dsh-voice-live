# dsh-voice-live

Real-time live voice companion and orchestrator plugin for **DeepSeek Harness (DSH)**.

Talk naturally in a continuous live call while staying synced with your working DSH chat: quick conversational turns answer immediately through a fast tool-free lane (`VoiceChat`), real project tasks are acknowledged right away and delegated to the bound agent thread, and completed calls are pinned chronologically in the chat and readable in the Right Sidebar.

> Documentation map for AI agents and contributors: see **[AGENTS.md](./AGENTS.md)**.

## Features

- **Fast conversational live lane (`VoiceChat`):** low-latency direct LLM replies (no tools, bounded in-memory call history) with unified first-person persona and seamless handoff to the working DSH agent for real work.
- **Multi-provider TTS:**
  - **Google Gemini REST TTS** (`gemini-3.8-flash-lite-tts` default, plus `gemini-3.8-flash-tts`, `gemini-3.1-flash-tts-preview`, `gemini-2.5-flash-preview-tts`, `gemini-2.5-pro-preview-tts`).
  - **Cartesia Sonic** (`sonic-3.6` default, `sonic-3.5`, `sonic-3`) with live paginated `/voices` catalog (all languages, cached 5 min) and local language/gender filtering. Retired aliases (`sonic`, `sonic-2`, `sonic-turbo`, `sonic-latest`) automatically migrate to `sonic-3.6`.
- **Multi-backend STT with automatic failover:**
  - **Gemini Live API** (`gemini-transcribe-live-1`, streaming WebSocket transcription).
  - **Local Faster-Whisper** (`large-v3`, `small`, `base`, `tiny`) via Python worker (CUDA or CPU).
  - **Auto mode:** starts on Gemini Live and seamlessly fails over to Faster-Whisper on auth/protocol/startup timeout or repeated network failures.
- **Responsive live UX:** native composer dock (`conversation.input.dock`), trailing call button (`conversation.input.right`), directional ambient glow + halftone dot-matrix overlay, word-by-word synced caption, soft pause-and-verify barge-in, non-speech filtering, speech rate (0.5x–2.5x, pitch-preserving), speaker mute, neutral model-switch status bar, and automatic reconnect.
- **Persistent call summaries:** saved as Markdown in `~/.dsh/voice-calls/call-*.md`, pinned chronologically in the exact chat via `command/run` + `command/done` (`name: 'voice-call'`), and opened in the DSH Right Sidebar tab.
- **Zero runtime dependencies:** runs directly on Node.js >= 22 with committed deterministic bundles (`plugin.cjs` and `lib/client.js`).

## Requirements

- **Node.js >= 22**
- **DeepSeek Harness** (Desktop or Web profile, DSH 0.3.x verified)
- At least one API key (kept host-side only, never exposed to the browser):
  - `GEMINI_API_KEY` (or reuse `GOOGLE_API_KEY` from DSH Google provider settings) for Gemini Live STT and Gemini TTS
  - `CARTESIA_API_KEY` (optional) for Cartesia Sonic TTS and live voice catalog
- Optional for local STT failover: Python with `faster-whisper` installed (auto-detected via `DSH_WHISPER_PYTHON`, `~/.dsh/whisper-venv`, or `python` / `python3` on `PATH`).

## Installation

### Through the DSH Desktop app

1. Open **Plugins** in the left sidebar.
2. Click **Add plugin → Install third-party plugin**.
3. Enter the absolute path to your clone of `dsh-voice-live` and click **Install**.
4. Restart DSH.

### Through the DSH CLI

```sh
git clone <repo-url> dsh-voice-live
dsh plugin --profile web add <ABS_PATH_TO_REPO>
```

Configure keys in `~/.dsh/.credentials.yaml` (or launch environment):

```yaml
version: 1
refs:
  GEMINI_API_KEY: <your-gemini-key>
  CARTESIA_API_KEY: <your-cartesia-key> # optional
```

Restart the profile and look for `[dsh-voice-live]` in the host logs.

**Rollback:**

```sh
dsh plugin --profile web remove dsh-voice-live
```

## Configuration & Persistence

Selected TTS model, voice, language, gender filter, STT model, speech rate, speaker mute, barge-in toggle, and power state are saved atomically (without API keys) to:

- `~/.dsh/voice-live-settings.json` (override: `DSH_VOICE_LIVE_SETTINGS_PATH`; legacy fallback read from `~/.dsh/voice-mode-settings.json` and `DSH_VOICE_SETTINGS_PATH`).

Call transcripts and summaries are stored in:

- `~/.dsh/voice-calls/` (override: `DSH_VOICE_LIVE_CALLS_DIR`; legacy alias `DSH_VOICE_CALLS_DIR`).

Useful environment overrides:

| Variable | Legacy Alias | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `DSH_VOICE_LIVE_VOICE_NAME` | `GEMINI_VOICE_NAME` | `Kore` | Default TTS voice |
| `DSH_VOICE_LIVE_TTS_MODEL` | `GEMINI_TTS_MODEL` | `gemini-3.8-flash-lite-tts` | TTS model id or `cartesia:<model>` |
| `DSH_VOICE_LIVE_STT_MODEL` | `GEMINI_STT_MODEL` | `gemini-transcribe-live-1` | `gemini-transcribe-live-1`, `auto`, or `faster-whisper:<size>` |
| `DSH_VOICE_LIVE_TTS_LANGUAGE` | `GEMINI_TTS_LANGUAGE` | `ru` | TTS language code (`ru`, `en`, ..., or `auto`) |
| `DSH_WHISPER_MODEL` | — | `large-v3` | Default Faster-Whisper model size |
| `DSH_WHISPER_PYTHON` | — | auto-detect | Explicit Python executable for local STT |

Slash command in chat: `/voice on|off|status|say <text>`.

## Development & Verification

```sh
npm run build           # rebuild plugin.cjs & lib/client.js (zero external deps)
npm run build:check     # verify committed bundles match source
npm run test            # run root + voice-link offline test suites
npm run check:hygiene   # scan for personal paths, secrets, and forbidden files
npm run verify          # full CI pipeline (build:check + test + check:hygiene)
```

Live browser-less probe (consumes API quota):

```sh
cd voice-link
GEMINI_API_KEY=... node m0-driver.js <pcm16-16k-mono.raw> "expected transcript"
```

## Architecture & Docs

- [AGENTS.md](./AGENTS.md) — entry map and workflow protocol for AI agents
- [docs/architecture.md](./docs/architecture.md) — system layers and module map
- [docs/protocol.md](./docs/protocol.md) — HTTP RPC, WebSocket, and stdio NDJSON wire contract
- [docs/providers.md](./docs/providers.md) — adding and configuring STT/TTS providers
- [docs/dsh-integration.md](./docs/dsh-integration.md) — DSH 0.3 slots, sidebar, events, Electron notes
- [docs/testing.md](./docs/testing.md) — behavioral testing guide and live verification checklist
- [docs/adr/](./docs/adr/) — Architecture Decision Records
- [docs/status.md](./docs/status.md) — current release status and known limits
- [docs/archive/upstream/](./docs/archive/upstream/) — historical upstream design notes

## License & Attribution

Licensed under the [MIT License](./LICENSE).
Initial wire-framing and base orchestrator scaffolding originated from `yankihue/deepseek-harness-voice-mode` (MIT); see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
