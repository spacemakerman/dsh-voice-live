# voice-link — Gemini voice helper

Dependency-free Node ≥ 22 subprocess that owns all WebSocket/REST work for the
local Gemini fork of `deepseek-voice-mode`. It exposes the same stdio tunnel
and browser-leg WebSocket protocol as the upstream helper, so the orchestrator,
speak queue, captions, and browser playback/barge-in logic stay unchanged.

```
Browser page                  Host orchestrator                  voice-link (this dir)
┌────────────┐  WS  ┌───────────────────────────┐  stdio NDJSON+bytes  ┌──────────────────┐
│ mic PCM16  │◄────►│ /__dsh-voice/ws           │◄────────────────────►│ entry/tunnel/wsio│
│ WAV player │      │ queue / router / captions │                      │ bridge/stt/tts   │──► Gemini Live STT
└────────────┘      └───────────────────────────┘                      └──────────────────┘──► Gemini REST TTS
```

`PROTOCOL.md` is the upstream frozen wire contract; current Gemini-specific
choices are documented below and in [`DEVIATIONS.md`](./DEVIATIONS.md).

## Running it

The host spawns the helper with pipes:

```sh
GEMINI_API_KEY=... GEMINI_VOICE_NAME=Kore node entry.js
```

- `stdin`: host → helper JSON control lines + 4-byte magic byte-tunnel records.
- `stdout`: helper → host JSON control lines + byte-tunnel records.
- `stderr`: `[voice-link] level: message` diagnostics.
- Exit code 0 after clean `stop`, 1 on fatal startup failure.

Boot sequence: first stdin line `{"type":"init","proto":1,"logLevel":"info"}` →
`{"type":"ready","proto":1,"pid":...}` → serve attach/detach and tunnel bytes
until `{"type":"stop"}` or stdin EOF → `{"type":"stopped"}`.

### Environment

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `GEMINI_API_KEY` | one of the two keys | — | Preferred Gemini API key, sent as `x-goog-api-key` and never logged/persisted. |
| `GOOGLE_API_KEY` | fallback for STT/TTS | — | Reused when `GEMINI_API_KEY` is absent; this is the Google provider key saved by DSH settings. Missing both ⇒ immediate `stt_auth`/`tts_auth`, no network attempt. |
| `GEMINI_VOICE_NAME` | no | `Kore` | Gemini prebuilt voice: `Kore`, `Puck`, `Charon`, `Fenrir`, `Aoede`, or `Zephyr`. |
| `GEMINI_STT_MODEL` | no | `gemini-transcribe-live-1` | Gemini Live transcription model. |
| `GEMINI_TTS_MODEL` | no | `gemini-3.8-flash-tts` | Gemini REST TTS model (returns WAV; older PCM-only models are also wrapped as WAV). |

The DSH host resolves `GEMINI_API_KEY` first and falls back to `GOOGLE_API_KEY`
through the credentials service (stored `refs` or its launch-environment
fallback), then passes the chosen value in `spec.env.GEMINI_API_KEY`.
Non-default voice/model settings are also forwarded as the matching
`GEMINI_*` variables; default settings let a value exported before `dsh web`
pass through the subprocess scrubbed environment.

## Browser ⇄ helper WebSocket

The helper implements the RFC 6455 server side over the byte tunnel; the host
relays the 101 response and frames. Browser-bound text is emitted by the helper
as bare JSON tunnel records.

| Direction | Messages |
|---|---|
| S→C | `ready`, `session.state`, `stt.partial`, `stt.committed`, `stt.error`, `tts.start`, `tts.audio{id,b64,done}`, `tts.canceled`, `tts.error{id,code,message}`, `pong`, `error` |
| C→S | `hello`, `listen.start`, `listen.stop`, `tts.speak`, `tts.cancel`, `ping`, and raw 16 kHz mono signed-16-bit little-endian PCM binary frames |

The one-time token from `socket.attach`'s URL must echo in `hello`. Host-injected
controls (bare JSON records from the trusted tunnel) bypass the browser hello
gate, as required by the original integration contract.

Every `tts.speak` has exactly one terminal outcome: `tts.audio{done:true}`,
`tts.canceled`, or `tts.error{id,...}`. Heartbeat/ping, one-connection v1,
exact framing, and teardown behavior are unchanged.

## Gemini STT (Live API)

- URL:
  `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`
- Auth: outbound WebSocket upgrade header `x-goog-api-key: <GEMINI_API_KEY>`.
- First frame (sent on socket open):
  ```json
  {
    "setup": {
      "model": "models/gemini-transcribe-live-1",
      "generationConfig": { "responseModalities": ["TEXT"] },
      "inputAudioTranscription": {}
    }
  }
  ```
  A non-empty `language` hint from `listen.start` becomes
  `inputAudioTranscription.languageCodes: [language]`.
- Audio is sent only after `setupComplete`: each chunk is
  ```json
  {
    "realtimeInput": {
      "mediaChunks": [
        { "data": "<base64 PCM16>", "mimeType": "audio/pcm;rate=16000" }
      ]
    }
  }
  ```
  One blob per message; `audioChunkMessage()` is the single place to switch to
  the newer `realtimeInput.audio` spelling if desired.
- Server events:
  - `serverContent.interimInputTranscription.text` → `onPartial` → `stt.partial`
  - `serverContent.inputTranscription.text` → `onCommitted` → `stt.committed`
- `listen.stop` sends `{"realtimeInput":{"audioStreamEnd":true}}`, reports
  idle immediately, and keeps the socket for a 1.5 s grace window so the final
  transcript can arrive. It then closes with no reconnect.
- Unplanned close emits one `stt_net` per outage and reconnects with backoff
  `[0.5, 1, 2, 4, 8]` seconds. Audio arriving during connecting/setup/reconnect
  is buffered up to 4 MiB and replayed in order after `setupComplete`.
- Auth/protocol failures map to `stt_auth` / `stt_proto` and stop without retry.

`inputTranscription` is the finalized transcript field. The upstream helper
had one transcript channel for both partial and committed; Gemini's dedicated
transcription model exposes both `interimInputTranscription` and
`inputTranscription`, so both are consumed to keep live captions/barge-in and
the existing commit-driven router intact.

## Gemini TTS (REST)

- `POST https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`
- Headers: `x-goog-api-key`, `content-type: application/json`.
- Body generated by `buildTtsRequest()`:
  ```json
  {
    "contents": [
      { "parts": [{ "text": "Озвучь следующий текст естественно, без лишних комментариев: <TEXT>" }] }
    ],
    "generationConfig": {
      "responseModalities": ["AUDIO"],
      "speechConfig": {
        "voiceConfig": { "prebuiltVoiceConfig": { "voiceName": "Kore" } }
      }
    }
  }
  ```
- The default `gemini-3.8-flash-tts` returns base64 `audio/wav` (RIFF) in
  `candidates[].content.parts[].inlineData.data` and is passed through.
  Older models such as `gemini-2.5-flash-preview-tts` return raw
  `audio/L16;codec=pcm;rate=24000` (24 kHz mono signed 16-bit little-endian);
  those are wrapped as WAV by `pcmToWav()`.
- `pcmToWav()` prepends a 44-byte RIFF/WAVE header (`fmt ` PCM, mono, 16-bit,
  sample rate read from `mimeType`, 24 kHz fallback). An already-WAV response is
  passed through untouched.
- One utterance produces `onStart`, one complete WAV through
  `onAudio(b64,false)`, then `onAudio('',true)`. The browser's existing
  `decodeAudioData()` pipeline plays the WAV directly.
- `tts.cancel` aborts the active HTTP request with `AbortController`; a late
  response is suppressed. Errors map to the existing
  `tts_auth` / `tts_net` / `tts_proto` codes.

## Files

| File | Role |
|---|---|
| `entry.js` | boot, stdio framing, env defaults, helper wiring |
| `tunnel.js` | byte-tunnel + NDJSON framing |
| `wsio.js` | dependency-free RFC 6455 WebSocket client/server primitives used for browser leg and Gemini Live |
| `bridge.js` | BrowserSession/Bridge lifecycle and message routing |
| `stt.js` | Gemini Live transcription session |
| `tts.js` | Gemini REST TTS utterance + PCM→WAV conversion |
| `test/` | offline tests (`node --test`, no key/network) |
| `m0-driver.js` | live browser-less drill (`GEMINI_API_KEY=... node m0-driver.js <pcm.raw>`) |

## Testing

```sh
cd voice-link
node --test                       # 98 offline tests, ~2 s
```

The suite injects fake WebSockets and fetch, covering framing, handshake,
heartbeat, setup ordering/replay, interim/final transcript mapping, reconnect,
stop grace, TTS request/WAV construction, cancellation, error classification,
and the full entry lifecycle.

Operational constraints: one browser connection at a time; helper is
outbound-only; the API key never enters the browser or logs; the optional
`dailyCreditCap` is not enforced by this migration.
