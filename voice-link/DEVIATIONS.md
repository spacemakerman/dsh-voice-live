# DEVIATIONS — local Gemini fork

`PROTOCOL.md` is the upstream frozen wire contract. This fork keeps the browser
leg, stdio byte tunnel, host-injected control path, terminal-event rules, and
orchestrator behavior intact. The following notes replace the upstream
ElevenLabs-specific helper decisions.

## Host ⇄ helper contract (unchanged)

- **connIdx:** the single `c1` connection rides tunnel connIdx `1`; the helper
  adopts the first inbound record's connIdx and echoes it.
- **Record layout:** 4-byte BE magic `0x0D510001`, connIdx(u8), payload length
  (u32 BE), payload. First byte `{` means a bare JSON text record; everything
  else is raw tunnel bytes.
- **Host-injected controls:** `listen.start/stop`, `tts.speak`, and `tts.cancel`
  arrive as bare JSON records on the trusted tunnel and bypass the hello gate.
- **Terminals:** every accepted `tts.speak` produces exactly one of
  `tts.audio{done:true}`, `tts.canceled`, or `tts.error{id,code,message}`.
- **One connection v1, heartbeat, ping/pong, clean teardown:** unchanged.

## G1. Key and model configuration

`GEMINI_API_KEY` replaces the upstream key name, with `GOOGLE_API_KEY` accepted
as a fallback because DSH's Google Models configuration stores the existing
provider key under that reference. The host resolves `GEMINI_API_KEY` first
and, if it is absent, resolves `GOOGLE_API_KEY` through the credentials service
(stored `refs`, then launch environment), passing the chosen value to the
helper as `spec.env.GEMINI_API_KEY`. The helper applies the same
`GEMINI_API_KEY` → `GOOGLE_API_KEY` fallback when run directly. The key is sent
only in outbound Google request headers and is never logged, persisted, or
forwarded to the browser.

Defaults: `GEMINI_STT_MODEL=gemini-transcribe-live-1`,
`GEMINI_TTS_MODEL=gemini-3.8-flash-tts`,
`GEMINI_VOICE_NAME=Kore`. Accepted voices: `Kore`, `Puck`, `Charon`, `Fenrir`,
`Aoede`, `Zephyr`; any other voice fails fast as `tts_proto`. The DSH `voice`
settings `voiceName`/`ttsModel`/`sttModel` mirror the old `voiceId`/model fields.
On DSH 0.3+ (which removed the legacy `settings.register/get/update` namespace
API), `voice.config.get/set` falls back to session-local overrides so the
client power toggle keeps working; persistent per-launch selection uses the
`GEMINI_*` environment variables above. The plugin activates without the old
settings registration error.

## G2. STT is a dedicated Gemini Live transcription session, not Scribe

- Endpoint: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`.
- Auth: `x-goog-api-key` upgrade header. Node's global WebSocket cannot set
  headers, so `wsio.connectOutbound()` remains the transport for this leg.
- The first message is `setup` with the model resource name,
  `generationConfig.responseModalities:["TEXT"]`, and
  `inputAudioTranscription:{}` (or a language hint).
- Audio is not sent before `setupComplete`. During connecting/setup/reconnect it
  is buffered (≤4 MiB) and replayed in order. A `_replaying` guard prevents newer
  mic chunks from overtaking buffered audio around the `setupComplete` tick.
- Audio uses `realtimeInput.mediaChunks:[{data,mimeType:"audio/pcm;rate=16000"}]`.
  This is deliberately the one-item form specified for the fork. Current Gemini
  docs mark the plural field legacy in favor of `realtimeInput.audio`; the
  chosen model accepts it. Change `audioChunkMessage()` if migrating.
- Finalized user text comes from `serverContent.inputTranscription.text` →
  `onCommitted` → `stt.committed`. The model also emits
  `interimInputTranscription.text`, which maps to `onPartial` → `stt.partial`
  so live captions and barge-in keep working. The old helper emitted both from
  the same Scribe transcript channel; no orchestrator or client logic changed.
- The upstream manual commit / force-commit logic is not applicable to the
  automatic Live transcription stream. `commit()` now means
  `realtimeInput.audioStreamEnd:true`; `listen.stop` sends it, waits up to the
  1.5 s grace window for a final transcript, then closes with no reconnect.
- Error codes stay `stt_auth|stt_net|stt_proto`. HTTP/close 401/403, auth
  reasons, or invalid-key messages are `stt_auth`; 1002/1007 and argument/model
  errors are `stt_proto`; unexpected transport closes are `stt_net` with one
  deduplicated error per outage and reconnect backoff `[0.5,1,2,4,8]` s.

## G3. TTS is one REST request per utterance, returning WAV to the browser

- Endpoint:
  `POST https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`, header `x-goog-api-key`.
- The `generationConfig` body matches the requested AUDIO response modality and
  prebuilt voice config. The default `gemini-3.8-flash-tts` returns base64
  `audio/wav` (RIFF, 24 kHz mono signed 16-bit little-endian). Older models such
  as `gemini-2.5-flash-preview-tts` return raw base64
  `audio/L16;codec=pcm;rate=24000`, which `pcmToWav()` wraps.
- The browser client collects `tts.audio` base64 chunks and calls
  `decodeAudioData()` on each. Raw PCM alone is not a browser-decodable media
  container, so Node converts the response with `pcmToWav()`: a standard
  44-byte RIFF/WAVE header is prepended and the existing client remains
  unchanged. If a model already returns `audio/wav` (RIFF header), it is passed
  through.
- Sentence chunking of one utterance is no longer used for network streaming;
  one utterance is one API call. `chunkText()` is kept as a utility. Existing
  speak-queue chunking and caption behavior upstream remain untouched.
- `tts.cancel` aborts the in-flight `fetch` through `AbortController` and emits
  `tts.canceled` exactly once. Late responses after cancel are suppressed.
- Error codes stay `tts_auth|tts_net|tts_proto`: invalid key/401/403 →
  `tts_auth`, transport failures/timeouts/5xx → `tts_net`, other HTTP 4xx,
  invalid JSON, missing audio, or bad voice → `tts_proto`.
- The Gemini API free tier has per-model daily request caps. A 429
  `RESOURCE_EXHAUSTED` response remains the `tts_proto` terminal code for
  compatibility, and its provider message is now mirrored into host captions.
- `initMessage`, `buildTtsUrl` WS streaming helpers and ElevenLabs voice
  settings are removed from the active code; `buildTtsUrl()` now builds the
  Gemini REST URL.

## G4. Packaging

The fork root is a single DSH bundle (`package.json` with `dsh.bundle.patch`
and `dsh.client`) so `dsh plugin --profile web add <fork>` installs both halves
from one local dependency. The client registration id is changed from
`deepseek-voice-mode-ui` to the bundle package name `deepseek-voice-mode`; its
browser UI and audio pipeline are otherwise untouched. `plugin.cjs` is a
verbatim wrapper regenerated from `host.js`.

## G5. DSH Desktop `dsh-app://app` transport

DSH Desktop serves the renderer from the custom origin `dsh-app://app`, not
from the loopback HTTP port. Electron's main process forwards `dsh-app://app/`
requests to the owned Host with its private session cookie, and strips
`Origin` / `Sec-Fetch-Site` while doing so. The host's voice RPC accepts that
headerless shape because DSH's authentication gate has already run; ordinary
browser requests still require the same-origin Origin header. The Desktop page
advertises `window.__DSH_TRANSPORT__.streamBaseUrl` (`http://127.0.0.1:<port>`);
the client uses it for the voice WebSocket, and Electron's main process adds
the session cookie to the loopback upgrade. Plain Web deployments continue to
use relative RPC URLs and `location.host`.

## G6. Prefer a titled live thread for route_current

DSH may auto-resume a brand-new untitled session next to the real conversation.
Such an empty shell can be newest by `createdAt` but has no usable model
selection and immediately emits `agent/error` when voice tries to send into it.
`ThreadManager.current()` now prefers the newest live thread with a non-empty
title and only falls back to untitled live threads when none is titled.
