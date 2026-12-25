# Providers — STT & TTS

## Single Source of Truth

Model lists, defaults, supported Gemini voices, voice genders, and retired-model migrations are defined once in **`packages/shared/catalog.js`** and **`packages/shared/defaults.js`**. Never duplicate model IDs inside UI components or handlers.

## Active STT providers (`voice-link/providers/stt/`)

| Value of `sttModel` | Provider | Requirements |
| :--- | :--- | :--- |
| `gemini-transcribe-live-1` (default) | `gemini-live.js` (WebSocket `BidiGenerateContent`) | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |
| `auto` | `auto-failover.js` (Gemini Live → Faster-Whisper) | Gemini key optional; falls back immediately if missing/failing |
| `faster-whisper:large-v3` / `small` / `base` / `tiny` | `faster-whisper.js` + `whisper_stt.py` | Python with `faster-whisper` (`DSH_WHISPER_PYTHON`, `~/.dsh/whisper-venv`, or `PATH`) |

## Active TTS providers (`voice-link/providers/tts/`)

| Value of `ttsModel` | Provider | Key | Notes |
| :--- | :--- | :--- | :--- |
| `gemini-3.8-flash-lite-tts` (default), `gemini-3.8-flash-tts`, `gemini-3.1-flash-tts-preview`, `gemini-2.5-flash-preview-tts`, `gemini-2.5-pro-preview-tts` | `gemini-rest.js` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` | Free-tier daily quotas vary per model. PCM-only models are auto-wrapped as RIFF/WAV. |
| `cartesia:sonic-3.6` (recommended), `cartesia:sonic-3.5`, `cartesia:sonic-3` | `cartesia-rest.js` | `CARTESIA_API_KEY` | Retired IDs (`sonic`, `sonic-2`, `sonic-turbo`, `sonic-latest`) auto-migrate to `sonic-3.6`. Live voice catalog fetched via paginated `GET /voices?limit=100` (5 min cache). |

ElevenLabs is intentionally omitted from the UI until a real adapter is implemented in `voice-link/providers/tts/`.

## Adding a new TTS provider

1. Add the model metadata and prefix/migration rules to `packages/shared/catalog.js`.
2. Create `voice-link/providers/tts/<provider>.js` implementing the adapter contract (`synthesize` emitting `onStart`, `onAudio(wavB64, false)`, `onAudio('', true)` or one of `onCanceled`/`onError`).
3. Register it in `voice-link/providers/tts/registry.js`.
4. Expose credential availability via `packages/orchestrator/src/config/credentials.js`.
5. Add unit tests with fake `fetch`/streams under `voice-link/test/` and update `packages/client/src/ui/TtsSettingsSection.js`.
6. Run `npm run build && npm run verify`.
