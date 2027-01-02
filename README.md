# <img src="./icon.svg" alt="dsh-voice-live logo" width="32" height="32" valign="middle" /> dsh-voice-live

[![CI](https://github.com/spacemakerman/dsh-voice-live/actions/workflows/test.yml/badge.svg)](https://github.com/spacemakerman/dsh-voice-live/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/spacemakerman/dsh-voice-live?include_prereleases&label=release)](https://github.com/spacemakerman/dsh-voice-live/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](./package.json)
[![Dependencies: 0](https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg)](./package.json)

Real-time live voice companion and orchestrator plugin for **DeepSeek Harness (DSH)**.

Talk naturally in a continuous live call while staying synced with your working DSH chat: quick conversational turns answer immediately through a fast tool-free lane (`VoiceChat`), real project tasks are acknowledged right away and delegated to the bound agent thread, and completed calls are pinned chronologically in the chat and readable in the Right Sidebar.

- **Node.js >= 22** · **Zero npm runtime dependencies** · **MIT License**
- Documentation map for AI agents and contributors: **[AGENTS.md](./AGENTS.md)**

---

## Screenshots

### Live voice dock, delegated task & Right Sidebar call summary

![Live voice dock, delegated agent turn, and Right Sidebar call summary](./docs/assets/preview-live-dock.png)

### Background floating mini-capsule while browsing another chat

![Background floating mini-capsule with quick text note](./docs/assets/preview-background-capsule.png)

---

## Features

- **Fast conversational live lane (`VoiceChat`):** low-latency direct LLM replies (no tools, bounded in-memory call history) with unified first-person persona and seamless handoff to the working DSH agent.
- **Multi-provider TTS with automatic fallback (`Cartesia → Gemini → Edge TTS → Silero`):**
  - **Google Gemini REST TTS** (`gemini-3.8-flash-lite-tts` default, plus `gemini-3.8-flash-tts`, `gemini-3.1-flash-tts-preview`, `gemini-2.5-flash-preview-tts`, `gemini-2.5-pro-preview-tts`).
  - **Cartesia Sonic** (`sonic-3.6` default, `sonic-3.5`, `sonic-3`) with live paginated `/voices` catalog (cached 5 min) and local language/gender filtering. Retired IDs auto-migrate to `sonic-3.6`.
  - **Edge TTS (optional free fallback):** cross-platform Python bridge (`edge-tts>=7.3.0`, MP3, no API key). *See unofficial API disclaimer below.*
  - **Silero TTS (optional local offline Russian fallback):** `silero:v4_ru` via warm Python daemon (`torch`, `omegaconf`, official `models.silero.ai` only). *See non-commercial license & pickle notice below.*
  - **OpenAI Realtime TTS (standalone opt-in):** `openai:gpt-realtime-2.1-mini` via GA Realtime WebSocket (`OPENAI_API_KEY`, **not** included in the automatic fallback chain).
- **Multi-backend STT with automatic failover:**
  - **Gemini Live API** (`gemini-transcribe-live-1`, streaming WebSocket transcription).
  - **Local Faster-Whisper** (`large-v3`, `small`, `base`, `tiny`) via Python worker (CUDA or CPU).
  - **Local `tinyasr` (`en-ru-uk`, WASM):** lightweight ~34 MiB INT4 Zipformer ([`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr/tree/main), Apache 2.0) running in Node `worker_threads` with built-in Silero VAD + end-of-turn detection — no Python, Rust, or CUDA needed (1 language per session: `ru`, `en`, or `uk`).
  - **OpenAI Realtime STT (standalone opt-in):** `openai:gpt-live-transcribe` via `wss://api.openai.com/v1/realtime?intent=transcription` (`OPENAI_API_KEY`).
  - **Auto mode:** starts on Gemini Live and fails over to Faster-Whisper on auth/protocol/startup timeout, overload (`1011`), or repeated network errors.
  - **Optional Silero VAD** (`silero-vad` + `onnxruntime`) for local speech detection alongside energy VAD / off, plus live **barge-in threshold (`Порог`, default `85%`)** and **utterance pause (`Пауза`, default `1.8 s`, `1.0–5.0 s`)** sliders with live mic speech detection and phrase coalescing.
- **Responsive live UX:** composer dock, trailing call button, **long-press (`550 ms`) on DSH's native square Stop button** to start/re-join voice chat without stopping a running task (short click stays native Stop), GPU-composited directional ambient glow & smooth halftone overlay (zero full-screen `filter: blur`, 4 modes + brightness slider, full `rAF` stop when off; automatically suspends on global panels, modals, blur, or hidden tabs), persistent spoken caption kept until user speaks, playback serialization queue (prevents overlapping double-voice replies), soft pause-and-verify barge-in (with `listen.commit` flushing and `tinyasr` leading/trailing silence padding for short words), non-speech filtering, speech rate (`0.5x–2.5x`, pitch-preserving), speaker mute, neutral model-switch bar, preserved task progress/resume across model rate limits, and auto-reconnect.
- **Safe delegated task cancellation & goodbye flow:** host-side `TaskTracker` maps delegated voice tasks (`next-turn` isolated turns) to exact `wakeId`/`turn`, cancels queued items via `agent.inbox.remove`, cancels exclusive active turns with `keepInbox: true`, confirms outcomes strictly on `turn/end`, and refuses ambiguous/mixed turns safely. Saying goodbye while a task is running warns with varied phrasing; repeating goodbye ends the call while leaving the task running, and saying stop cancels the task and ends the call (both work during mid-warning barge-in).
- **DSH-synced UI localization (partial):** new UI tooltips, Stop long-press hint, sidebar tab labels, and recent host status/error messages follow DeepSeek Harness's locale (`ru` → Russian, `en` → English, any other language → English by default), while spoken replies/STT follow `voice.language`. *(Older settings/dock labels are still being migrated to a unified UI dictionary.)*
- **Persistent call summaries:** Markdown transcripts in `~/.dsh/voice-calls/call-*.md`, pinned chronologically in chat via `command/run` + `command/done` (`name: 'voice-call'`), viewable in the Right Sidebar.

---

## Install with an AI Agent

Give your coding agent this repository URL and the prompt below:

> Install the `dsh-voice-live` plugin from `https://github.com/spacemakerman/dsh-voice-live` into my DeepSeek Harness profile. Read `README.md` first, check prerequisites, and **ask my confirmation before** editing `~/.dsh/.credentials.yaml`, installing optional Python packages/models, or choosing cloud vs local providers.

### Agent installation protocol (checklist)

1. **Pre-check environment:** verify `node -v` is `>= 22`, locate the target DSH profile (`desktop` or `web`), and check whether `python`/`python3` or `~/.dsh/whisper-venv` exists.
2. **Confirm with the user BEFORE making optional/sensitive changes:**
   - **Privacy & providers:** explain that Gemini STT/TTS, Cartesia TTS, and Edge TTS send audio/text to cloud servers; only Faster-Whisper and Silero TTS stay local after model download.
   - **API keys:** ask which key(s) the user wants to configure (`GEMINI_API_KEY` or existing `GOOGLE_API_KEY`, optional `CARTESIA_API_KEY`) — **never print or log key values**.
   - **Optional local STT:** ask before running `pip install faster-whisper` (and warn that `large-v3` downloads **~3 GB**, `small` ~460 MB, `base` ~145 MB, `tiny` ~75 MB).
   - **Optional Silero VAD:** ask before running `pip install silero-vad onnxruntime`.
   - **Optional Edge TTS:** warn that `edge-tts` uses an **unofficial** Microsoft Edge endpoint (risk of blocking/ToS) before installing `pip install "edge-tts>=7.3.0"`.
   - **Optional Silero TTS:** warn that standard `v4_ru`/`v5_ru` models are **CC BY-NC 4.0 (non-commercial)**, require PyTorch, and load via `torch.package` (`load_pickle`) before installing `pip install --index-url https://download.pytorch.org/whl/cpu torch omegaconf`.
3. **Install plugin:**
   - Clone to a permanent directory (DSH links the folder without running `npm install`).
   - Run `dsh plugin --profile <web|desktop> add <ABS_PATH_TO_REPO>` (or guide the user through DSH Desktop: **Plugins → Add plugin → Install third-party plugin**).
4. **Verify:**
   - Run `npm run verify` inside the cloned repository (must pass `build:check`, tests, and `check:hygiene`).
   - Ask the user to **restart DSH Desktop manually** (never kill/restart DSH via Windows Task Scheduler with a console action).
   - Confirm `[dsh-voice-live]` appears in host logs with no errors.
5. **Rollback:** `dsh plugin --profile <web|desktop> remove dsh-voice-live`.

---

## Manual Installation

### DSH Desktop

1. Clone this repository to a permanent folder.
2. Open **Plugins → Add plugin → Install third-party plugin** in DSH Desktop.
3. Select the absolute path to the cloned `dsh-voice-live` folder and click **Install**.
4. Restart DSH Desktop manually.

### DSH CLI

```sh
git clone https://github.com/spacemakerman/dsh-voice-live.git
dsh plugin --profile web add <ABS_PATH_TO_REPO>
```

Configure API keys in `~/.dsh/.credentials.yaml` (or launch environment):

```yaml
version: 1
refs:
  GEMINI_API_KEY: <your-gemini-key>
  CARTESIA_API_KEY: <your-cartesia-key> # optional
  OPENAI_API_KEY: <your-openai-key>     # optional (standalone OpenAI Realtime STT/TTS)
```

*(If you already have `GOOGLE_API_KEY` configured for DSH, it is reused automatically for Gemini.)*

### Optional Local `tinyasr` (WASM, no Python/Rust needed)

Download the prebuilt WASM binary and model files from [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr/tree/main) (Apache 2.0) into `~/.dsh/tinyasr/` (or set `DSH_TINYASR_DIR`):

- `tinyasr-relaxed.wasm` (and/or fallback `tinyasr.wasm`) from `web/`
- `en-ru-uk.tzf.gz` (~32 MiB) from `models/`
- `silero_vad.onnx.gz` (~1.9 MiB) from `models/`

Once placed, click refresh (`↻`) in the STT settings section and select **tinyasr EN/RU/UK (локально, WASM, ~34 МБ)**.

### Optional Python Backends

Install only what you need (recommended in `~/.dsh/whisper-venv`, which is auto-detected on Windows, macOS, and Linux):

```sh
pip install faster-whisper                                                  # local STT failover
pip install silero-vad onnxruntime                                          # local ONNX VAD
pip install "edge-tts>=7.3.0"                                               # free cloud TTS fallback (unofficial API)
pip install --index-url https://download.pytorch.org/whl/cpu torch omegaconf # local Russian Silero TTS (CC BY-NC 4.0)
```

---

## Privacy, Legal & Safety Warnings

- **Cloud data flow:** microphone audio is sent to **Google** when using Gemini Live STT; assistant reply text is sent to **Google** (Gemini TTS), **Cartesia** (Cartesia TTS), or **Microsoft** (Edge TTS). Only Faster-Whisper, `tinyasr`, and Silero TTS process audio/text locally after model download.
- **Plaintext call logs:** transcripts and summaries are saved unencrypted as Markdown in `~/.dsh/voice-calls/`. Avoid speaking secrets or credentials if your disk is unencrypted.
- **Unofficial `edge-tts` endpoint:** `edge-tts` accesses Microsoft Edge's undocumented online Read Aloud service, not the official licensed Azure Speech API. Microsoft may rate-limit, change, or block it at any time; verify compliance before commercial use.
- **Silero model license & pickle loading:** standard `v4_ru` / `v5_ru` models are **CC BY-NC 4.0** (non-commercial use only unless otherwise licensed). Models are fetched **only** from official `https://models.silero.ai/` URLs (optional SHA-256 check via `DSH_SILERO_SHA256_V4_RU` / `DSH_SILERO_SHA256_V5_RU`). If `models.silero.ai` is unreachable on your network, place the verified `.pt` file manually in `~/.dsh/silero-models/`. Note that `torch.package` executes pickle code, so never load untrusted `.pt` files.
- **Local RPC caveat:** DSH Desktop forwards requests without `Origin`/`Sec-Fetch-Site` headers, so headerless loopback requests from other local processes on the same machine are accepted (see [SECURITY.md](./SECURITY.md)).
- **Non-affiliation:** independent community plugin, not affiliated with DeepSeek, Google, Cartesia, Microsoft, OpenAI, or Silero Team. You are responsible for API billing, quotas, and third-party Terms of Service.

---

## Configuration & Persistence

Settings (without API keys) are saved atomically to `~/.dsh/voice-live-settings.json` (auto-reads legacy `~/.dsh/voice-mode-settings.json`). Call transcripts are saved to `~/.dsh/voice-calls/`.

| Environment Variable | Legacy Alias | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `DSH_VOICE_LIVE_VOICE_NAME` | `GEMINI_VOICE_NAME` | `Aoede` | Default TTS voice |
| `DSH_VOICE_LIVE_TTS_MODEL` | `GEMINI_TTS_MODEL` | `gemini-3.8-flash-lite-tts` | TTS model id (`cartesia:*`, `edge:default`, `silero:v4_ru`, or Gemini) |
| `DSH_VOICE_LIVE_STT_MODEL` | `GEMINI_STT_MODEL` | `gemini-transcribe-live-1` | `gemini-transcribe-live-1`, `auto`, `faster-whisper:<size>`, or `tinyasr:en-ru-uk` |
| `DSH_VOICE_LIVE_TTS_LANGUAGE` | `GEMINI_TTS_LANGUAGE` | `ru` | TTS language code (`ru`, `en`, ..., or `auto`) |
| `DSH_VOICE_LIVE_TTS_GENDER_FILTER` | — | `all` | `all`, `female`, or `male` |
| `DSH_VOICE_LIVE_TTS_FALLBACK` | — | `1` | Set `0`/`false` to disable TTS fallback chain |
| `DSH_VOICE_LIVE_VAD_ENGINE` | — | `energy` | `off`, `energy`, or `silero` |
| `DSH_WHISPER_MODEL` | — | `large-v3` | Default Faster-Whisper model size |
| `DSH_WHISPER_PYTHON` | — | auto-detect | Explicit Python executable for local workers |
| `DSH_TINYASR_DIR` | — | `~/.dsh/tinyasr` | Directory with `tinyasr` `.wasm` and `.tzf.gz` / `silero_vad.onnx.gz` files |
| `DSH_SILERO_MODELS_DIR` | — | `~/.dsh/silero-models` | Directory for local Silero `.pt` models |
| `DSH_SILERO_SHA256_V4_RU` | — | *(optional)* | Expected SHA-256 hex digest for `v4_ru.pt` verification |
| `DSH_VOICE_DIAG` | — | *(off)* | Set `1` to write bounded `voice-diag.log` (`<= 64 KB`) inside `~/.dsh/voice-calls/` for STT/goodbye debugging |

Slash command in chat: `/voice on|off|status|say <text>`.

---

## Development & Verification

```sh
npm run build           # rebuild plugin.cjs & lib/client.js (zero external deps)
npm run build:check     # verify committed bundles match source
npm run test            # run root + voice-link offline test suites
npm run check:hygiene   # scan for personal paths, secrets, and forbidden files
npm run verify          # full CI pipeline (build:check + test + check:hygiene)
```

---

## Docs

- [AGENTS.md](./AGENTS.md) — entry map & workflow protocol for AI agents
- [docs/architecture.md](./docs/architecture.md) · [docs/protocol.md](./docs/protocol.md) · [docs/providers.md](./docs/providers.md)
- [docs/dsh-integration.md](./docs/dsh-integration.md) · [docs/testing.md](./docs/testing.md) · [docs/status.md](./docs/status.md)
- [docs/adr/](./docs/adr/) · [SECURITY.md](./SECURITY.md) · [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)

## License & Attribution

Licensed under the [MIT License](./LICENSE) (`Copyright (c) 2026 spacemakerman`).
Initial wire-framing and base orchestrator scaffolding originated from `yankihue/deepseek-harness-voice-mode` (MIT); see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
