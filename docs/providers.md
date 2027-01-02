# Providers — STT & TTS

## Single Source of Truth

Model lists, defaults, supported Gemini voices, voice genders, and retired-model migrations are defined once in **`packages/shared/catalog.js`** and **`packages/shared/defaults.js`**. Never duplicate model IDs inside UI components or handlers.

## Active STT providers (`voice-link/providers/stt/`)

| Value of `sttModel` | Provider | Requirements |
| :--- | :--- | :--- |
| `gemini-transcribe-live-1` (default) | `gemini-live.js` (WebSocket `BidiGenerateContent`) | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |
| `auto` | `auto-failover.js` (Gemini Live → Faster-Whisper) | Gemini key optional; falls back immediately if missing/failing |
| `faster-whisper:large-v3` / `small` / `base` / `tiny` | `faster-whisper.js` + `whisper_stt.py` | Python with `faster-whisper` (`DSH_WHISPER_PYTHON`, `~/.dsh/whisper-venv`, or `PATH`) |
| `tinyasr:en-ru-uk` | `tinyasr.js` + `tinyasr-worker.js` (Node `worker_threads` WASM) | Prebuilt `tinyasr-relaxed.wasm` (or `tinyasr.wasm`), `en-ru-uk.tzf.gz` (~32 MiB), and `silero_vad.onnx.gz` (~1.9 MiB) from [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr/tree/main) placed in `~/.dsh/tinyasr/` (or `DSH_TINYASR_DIR`); no Python, Rust, or CUDA needed. Uses built-in Silero VAD + end-of-turn (`eou`); 1 language per session (`ru`, `en`, or `uk`). Apache 2.0 (models trained mainly on YODAS v3 CC BY 3.0; bundled VAD is Silero VAD MIT). |
| `openai:gpt-live-transcribe` | `openai-realtime.js` (WebSocket `wss://api.openai.com/v1/realtime?intent=transcription`) | `OPENAI_API_KEY` (standalone, opt-in; no auto-failover). Replaces deprecated `whisper-1` / `gpt-4o-transcribe` (shutting down 2027-02-26). Uses `turn_detection: null` with automatic quiet-window commit + explicit `listen.commit`. |

### Live STT tuning settings

- **Barge-in threshold (`vadSensitivity`):** `0..1` (UI slider **«Порог»** `0–100%`, default **`85%`**). Higher values make interrupting the assistant easier with a calm voice; lower values protect against loud speakers and background noise.
- **Utterance pause (`utterancePauseMs`):** `1000..5000 ms` (UI slider **«Пауза»** `1,0–5,0 с`, default **`1,8 с`**). Silence wait after the user stops speaking before merging buffered `stt.committed` fragments and emitting `turn.sending` to the model. Extended automatically while live mic speech energy is active.

## Active TTS providers (`voice-link/providers/tts/`)

Live utterances run through an automatic fallback chain: **`Cartesia → Gemini → Edge TTS → Silero`** (Silero Tail is enabled for `ru` / `auto`). On auth, quota/429/balance, or network failures, the same utterance is re-synthesized by the next provider using a matching language/gender voice, and the UI shows a neutral `.dvl-switch-bar` notice.

| Value of `ttsModel` | Provider | Key | Notes |
| :--- | :--- | :--- | :--- |
| `gemini-3.8-flash-lite-tts` (default), `gemini-3.8-flash-tts`, `gemini-3.1-flash-tts-preview`, `gemini-2.5-flash-preview-tts`, `gemini-2.5-pro-preview-tts` | `gemini-rest.js` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` | Free-tier daily quotas vary per model. PCM-only models are auto-wrapped as RIFF/WAV. |
| `cartesia:sonic-3.6` (recommended), `cartesia:sonic-3.5`, `cartesia:sonic-3` | `cartesia-rest.js` | `CARTESIA_API_KEY` | Retired IDs (`sonic`, `sonic-2`, `sonic-turbo`, `sonic-latest`) auto-migrate to `sonic-3.6`. Live voice catalog fetched via paginated `GET /voices?limit=100` (5 min cache). |
| `edge:default` | `edge-tts.js` + `edge_tts_bridge.py` | None (optional Python pkg) | Cross-platform free neural TTS fallback (MP3 `audio/mpeg`) via warm daemon. Requires `pip install "edge-tts>=7.3.0"`. Uses an **unofficial** Microsoft Edge endpoint. |
| `silero:v4_ru` | `silero-tts.js` + `silero_tts_bridge.py` | None (optional Python pkg) | Local offline Russian TTS (WAV 24 kHz) via warm daemon. Requires `pip install --index-url https://download.pytorch.org/whl/cpu torch omegaconf`. Downloads **only** from official `models.silero.ai` (supports optional SHA-256 verification via `DSH_SILERO_SHA256_V4_RU`). Standard models are **CC BY-NC 4.0** (non-commercial). |
| `openai:gpt-realtime-2.1-mini` | `openai-realtime.js` (WebSocket `wss://api.openai.com/v1/realtime?model=...`) | `OPENAI_API_KEY` | Standalone opt-in only (**not** in the automatic fallback chain). Uses GA Realtime API instead of deprecated `/v1/audio/speech` (`tts-1`, `gpt-4o-mini-tts` shut down 2027-01-06). Voices: `marin`, `cedar`, `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`. |

ElevenLabs is intentionally omitted from the UI until a real adapter is implemented in `voice-link/providers/tts/`.

## Adding a new TTS provider

1. Add the model metadata and prefix/migration rules to `packages/shared/catalog.js`.
2. Create `voice-link/providers/tts/<provider>.js` implementing the adapter contract (`synthesize` emitting `onStart`, `onAudio(wavB64, false)`, `onAudio('', true)` or one of `onCanceled`/`onError`).
3. Register it in `voice-link/providers/tts/registry.js`.
4. Expose credential availability via `packages/orchestrator/src/config/credentials.js`.
5. Add unit tests with fake `fetch`/streams under `voice-link/test/` and update `packages/client/src/ui/TtsSettingsSection.js`.
6. Run `npm run build && npm run verify`.
