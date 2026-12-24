# deepseek-voice-mode — local Gemini fork

Voice layer for DeepSeek Harness (DSH), forked from
[yankihue/deepseek-harness-voice-mode](https://github.com/yankihue/deepseek-harness-voice-mode)
at `07f5d45652d5f9ca84c06c79833ae529785208df` and migrated from ElevenLabs to
**Google Gemini**. The dialog orchestrator, thread control, speak queue,
captions, and browser barge-in behavior are unchanged; only the external voice
I/O and its configuration/credential plumbing were replaced.

## What it does

- **Browser UI** (bundled client module): mic → AudioWorklet → 16 kHz mono PCM
  over a WebSocket; spoken replies return as base64 RIFF/WAV and are decoded
  with the browser's `AudioContext.decodeAudioData()`.
- **Host orchestrator** (static Cordis plugin, source in
  `packages/orchestrator/host.js`, shipped wrapper in `plugin.cjs`):
  - HTTP JSON RPC `POST /__dsh-voice/rpc/<method>` (control plane)
  - WS route `/__dsh-voice/ws?t=<one-time-token>` (data plane)
  - Intent router, thread manager, speak queue with priority preemption and
    coalescing, captions, barge-in and interrupt handling
- **`voice-link` helper** (dependency-free Node ≥ 22 subprocess):
  - **STT:** Gemini Live API WebSocket
    (`BidiGenerateContent`, model `gemini-transcribe-live-1`) with streaming
    input transcription. Browser PCM stays 16 kHz/mono/s16le.
  - **TTS:** Gemini REST `generateContent` (model
    `gemini-3.8-flash-tts`) with prebuilt voice `Kore`. The default model
    returns a WAV directly; older raw-PCM models (for example
    `gemini-2.5-flash-preview-tts` / `gemini-3.1-flash-tts-preview`) are
    converted by prepending a standard 44-byte RIFF/WAV header.

Gemini requests are outbound-only from the helper. The key is sent to Google
in the `x-goog-api-key` header (never in a URL or log) and **never reaches the
browser**.

## Live voice: fast conversational lane

In a continuous live call, spoken turns no longer run through the current
working agent session by default. `VoiceChat` in the host sends the transcript
to a small direct `llm.stream` call with low reasoning effort, no tools, a
short system prompt, and only the last 8 exchanges kept in memory. Replies are
spoken through the normal TTS queue, so small talk stays in the 1–3 second
range instead of waiting for agent reasoning and tool calls.

Explicit requests to do real work in the project (create, edit, run, check,
fix, analyze, write a report, …) are different: the fast model returns an
immediate short acknowledgment that is spoken right away, and the task is
forwarded to the bound agent thread (`route_current`). The existing
`replyWatch` mechanism still speaks the agent's final answer when it becomes
idle; the call remains responsive to new conversational turns meanwhile.

- A new spoken turn supersedes an in-flight fast reply; stale answers are
  ignored instead of queued.
- Spoken playback remains interruptible by talking (barge-in / `tts.cancel`).
- Fast replies have a 12 s budget and a short spoken fallback on model error,
  so the dock cannot stay in «Формулирую ответ…» forever.
- Setting `fastChat: false` (legacy voice settings) or the equivalent local
  override returns live mode to the old direct `route_current` behavior.
- Diagnostics are exposed in `voice.state.get` as `chat` (last answer/delegate
  latency and model) and `chatProgress` (in-flight fast reply).

### Changing the TTS model during a live call

The helper reads the TTS model / voice selection from its launch environment,
so changing it in the drawer restarts the helper. That intentionally drops
the old WebSocket. The client now treats it as a short reconnect: it retries
until the replacement helper is ready, opens a fresh socket, restarts the
microphone tap, and sends `voice.listen.start` again automatically. Late exit
or output from the terminated helper is ignored (each helper start gets a new
generation), so it cannot clear the replacement's `alive`/`ready` state. Any
in-flight speech from the old helper is discarded with the old queue.

### Cartesia models and language

The Cartesia menu lists the callable voice models from Cartesia's model
catalog: `cartesia:sonic-3.6` (current recommended), `cartesia:sonic-3.5`,
and `cartesia:sonic-3`. The retired `cartesia:sonic-2` / `sonic-latest` /
`sonic-turbo` / `sonic` values are migrated to `sonic-3.6` by both the host
and the TTS helper, so an old saved selection cannot fail with HTTP 400
"Model sunsetted". `CARTESIA_API_KEY` (from the process environment or the
DSH credentials file) and `GEMINI_TTS_LANGUAGE` (the drawer's language choice,
default `ru`) are passed to the helper; the Cartesia request also accepts
`en` and `auto` (omit the field).

The voice picker is populated from Cartesia's live `GET /voices` catalog: the
host follows every `next_page` (100 voices per page; currently 1037 voices in
44+ languages) and never sends a `language=` query. The old five-voice Russian
list is only an offline fallback while the catalog loads or if the request
fails. In the drawer «Авто (все голоса)» shows all languages; `ru` / `en`
narrow the picker locally and the gender filter applies on top. The catalog is
cached in memory for 5 minutes (`voice.tts.voices` RPC).

While that helper restart/reconnect is in progress the dock shows a neutral
`dsvm-switch-bar` notice («Переключаю модель…» on a grey surface). The red
`dsvm-error-bar` is reserved for actual errors and quota/limit exhaustion
(`tts.error`, `stt.error`, `error`, and `lastError` paths).

### Persisting selections across restarts

The host stores the effective voice settings in
`~/.dsh/voice-mode-settings.json` (override for tests:
`DSH_VOICE_SETTINGS_PATH`). Every successful `voice.config.set` / `/voice
on|off` saves the whitelisted voice fields: TTS model, voice, voice language
setting, gender filter, STT model, enabled/fastChat and the other
`VOICE_DEFAULTS` keys. At startup the file is loaded into `voiceOverrides`
before `registerSettings`, `readVoice` and helper spawn, so the first helper
start already uses the previously selected TTS model/voice/language and the UI
restores the saved picker filters from `voice.state.get` (`models.language`,
`filters.gender`). The file is written atomically via a `.tmp` rename. It is
separate from the DSH credentials document and never contains API keys.

## Requirements

- Node.js **≥ 22** (the helper is dependency-free)
- DeepSeek Harness exposing `webServer`, `credentials`, `subprocess`,
  `settings`, and `commands` (plus `agents`/`subagents`/`sessionQuery`/`llm`
  for voice-driven threads). The bundle install was verified with the
  `0.1.0-rc.7` CLI, and runtime activation was verified with the current
  Desktop-bundled `0.3.0-rc.5` runtime.
- **A Google Gemini-capable key**: `GEMINI_API_KEY` is preferred, or the
  existing `GOOGLE_API_KEY` from DSH's Google provider settings is reused
  automatically
- `GEMINI_VOICE_NAME` (optional): `Kore` (default), `Puck`, `Charon`,
  `Fenrir`, `Aoede`, or `Zephyr`
- `GEMINI_STT_MODEL` / `GEMINI_TTS_MODEL` (optional): override the default
  model ids when a newer Gemini model becomes available

## Install into a DSH profile

The repository root is a DSH bundle that exposes both halves of the plugin
from one package.

### Through the DSH app (no terminal)

1. Open **Plugins** in the left sidebar.
2. Click **Add plugin → Install third-party plugin**.
3. In **Package name or address**, paste the absolute path
   `C:\Users\andry\projects\dsh-voice-gemini` and click **Install**.
4. Restart DSH if the Plugins page shows the restart notice.
5. No new key is needed when DSH's Google provider settings already contain a
   key: the plugin reuses `GOOGLE_API_KEY` automatically. In the sidebar you
   should now see the voice controls; the default voice is `Kore`.

In DSH Desktop the renderer runs on the internal `dsh-app://app` origin. The
client uses the transport's advertised loopback URL for its audio WebSocket,
and the host accepts Electron's authenticated forwarded RPC requests. After a
local source change that touches the host/client, fully restart the Desktop
app so both halves reload from the bundle.

### Through the CLI

1. Clone the fork and note its absolute path (`<ABS>`).
2. Install it with the DSH CLI (pnpm must be on `PATH`; DSH bundles its own):
   ```sh
   dsh plugin --profile web add <ABS>
   ```
   For this machine:
   ```powershell
   dsh plugin --profile web add C:\Users\andry\projects\dsh-voice-gemini
   ```
3. Provide the key. If Google is already configured in DSH (for example in
   Models settings), the saved `GOOGLE_API_KEY` is reused automatically when
   `GEMINI_API_KEY` is absent. A dedicated key can also be added:
   ```yaml
   # ~/.dsh/.credentials.yaml
   version: 1
   refs:
     GEMINI_API_KEY: <your-key>
   ```
   or launch DSH with `GEMINI_API_KEY=<your-key>` in its environment.
   Resolution order is `GEMINI_API_KEY` first, then `GOOGLE_API_KEY`, through
   DSH's credential service (stored references and launch environment). The
   helper applies the same `GEMINI_API_KEY` → `GOOGLE_API_KEY` fallback when
   run standalone.
4. Restart the `web` profile and watch the log for
   `[voice.orchestrator] activated`.

Use a DSH CLI that can read the current version-1 credentials document. In
this environment the global `dsh` on `PATH` is `0.1.0-rc.7`, which expects the
older flat credentials format and exits before loading plugins; the Desktop's
bundled `0.3.0-rc.5` runtime boots the `web` profile correctly. Updating the
global CLI (`npm install -g @deepseek-ai/dsh@latest`) or running the bundled
CLI are both valid ways to launch the profile after that mismatch is resolved.

Optional voice/model selection through settings (`voice.voiceName`,
`voice.ttsModel`, `voice.sttModel`) or environment variables
`GEMINI_VOICE_NAME`, `GEMINI_TTS_MODEL`, `GEMINI_STT_MODEL` is supported.
Non-default settings are passed explicitly to the helper; otherwise the
launch environment's value is used, then the defaults (`Kore`,
`gemini-transcribe-live-1`, `gemini-3.8-flash-tts`).

DSH 0.3 replaced the legacy `ctx.settings.register/get/update` namespace API
with Config-derived forms. The plugin still boots on 0.3: `voice.config.get/set`
use session-local overrides (including the UI power toggle), while
`GEMINI_VOICE_NAME` / `GEMINI_TTS_MODEL` / `GEMINI_STT_MODEL` exported before
starting the web profile are the persistent way to select a voice/model there.
The legacy voice settings form remains available on DSH releases that expose
the old namespace API.

**Rollback:** `dsh plugin --profile web remove deepseek-voice-mode` and
restart the profile.

## Usage

- **Sidebar bottom-left mic button** = power. Off means no helper process and
  no Gemini usage.
- **Bottom-right pill** = status/panel with threads, captions history,
  ambient-listening toggle, and power row.
- **Push-to-talk:** press the composer 🎙 (or the configured hotkey) once to
  start listening; speak; pause/release → the transcript is committed.
- **`/voice on|off|status|say <text>`** works in text.
- Spoken verbs (*"start a thread that …"*, *"what's running?"*, *"stop
  <thread>"*, *"summarize <thread>"*) and spoken thread replies continue to
  use the existing orchestrator logic.

## Voice I/O details

### STT (Gemini Live)

- WebSocket:
  `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`
- Setup: `generationConfig.responseModalities = ["TEXT"]` and
  `inputAudioTranscription = {}` (or a language hint when supplied).
- After `setupComplete`, each browser PCM chunk is sent as
  `realtimeInput.mediaChunks: [{ data: <base64>, mimeType: "audio/pcm;rate=16000" }]`.
- `serverContent.interimInputTranscription.text` continues to drive
  `stt.partial` (live captions/barge-in); finalized
  `serverContent.inputTranscription.text` drives `stt.committed`.
- `listen.stop` sends `realtimeInput.audioStreamEnd = true` and keeps a short
  grace window for the final transcript before closing. Audio arriving while
  connecting/reconnecting is buffered and replayed in order.

### TTS (Gemini REST)

`POST https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent`
with `x-goog-api-key`, the natural Russian narration prompt, and:

```json
{
  "contents": [{ "parts": [{ "text": "Озвучь следующий текст естественно, без лишних комментариев: <ТЕКСТ>" }] }],
  "generationConfig": {
    "responseModalities": ["AUDIO"],
    "speechConfig": {
      "voiceConfig": { "prebuiltVoiceConfig": { "voiceName": "Kore" } }
    }
  }
}
```

The response's base64 `inlineData` is decoded and emitted to the browser as a
complete WAV (24 kHz, mono, 16-bit PCM) with the existing `tts.audio` messages
(`done:false` then `done:true`). The current model returns WAV directly;
PCM-only models are wrapped as RIFF/WAV. `tts.cancel` aborts the in-flight
`fetch` via `AbortController` and still emits exactly one terminal event.

## Development and verification

```sh
cd voice-link
node --test                          # 98 offline tests, ~2 s, no key/network needed
cd ..
node --test test/*.test.js           # host/router/release contract tests
node --check packages/orchestrator/host.js
node --check voice-link/stt.js
node --check voice-link/tts.js
```

The helper tests inject fake WebSocket/fetch objects; they cover setup and
ordering, interim/final transcript mapping, reconnect/backoff, stop grace,
WAV header construction, cancellation, and error classification.

For a live drill (uses a real key and consumes quota):

```sh
cd voice-link
GEMINI_API_KEY=... GEMINI_VOICE_NAME=Kore node m0-driver.js <pcm16-16k-mono.raw> "expected transcript"
```

The live driver writes its synthesized audio to `<tmp>/m0-out.wav`.

## Notes and limitations

- The Gemini API free tier applies a per-model daily request cap (observed:
  10 `generateContent` requests/day on `gemini-2.5-flash-preview-tts`). Per-model
  quotas differ, so the default is `gemini-3.8-flash-tts`, which returns WAV
  directly and was verified against the API. If that quota is exhausted, the
  captions show the provider message; use billing or choose another TTS model
  with `GEMINI_TTS_MODEL`. The wrapper accepts both WAV and PCM-only responses.
- The Live API currently marks the plural `realtimeInput.mediaChunks` field as
  legacy in favor of `realtimeInput.audio`; this fork uses a one-item
  `mediaChunks` message because that is the requested protocol and it is
  accepted by the configured Live model. Moving to `realtimeInput.audio` is a
  one-line change in `audioChunkMessage()`.
- `PROTOCOL.md`, `PLAN.md`, `RESEARCH.md`, `REVIEW.md`, and `STATUS.md` are
  upstream design/round documents describing the original ElevenLabs fork and
  its historical implementation details. `voice-link/README.md` and
  `voice-link/DEVIATIONS.md` contain the current Gemini helper notes.
- One browser connection at a time (v1 design); no hard cost cap (the optional
  `dailyCreditCap` setting is unchanged and not enforced by this migration).

## License

[MIT](LICENSE) — Copyright (c) 2026 yankihue.
