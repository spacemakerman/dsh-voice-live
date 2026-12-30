# Architecture — dsh-voice-live

## Layer diagram

```mermaid
flowchart LR
  subgraph Shared["packages/shared (SSOT)"]
    Defaults["defaults.js"]
    Catalog["catalog.js"]
    Proto["protocol.js"]
    Text["text-utils.js"]
  end

  subgraph Client["packages/client (Browser UI)"]
    Store["store.js"]
    TransportC["transport (rpc, ws)"]
    Audio["audio (mic, playback)"]
    Effects["effects/glow.js"]
    UI["ui/* + styles/*.css"]
  end

  subgraph Host["packages/orchestrator (DSH Host)"]
    Config["config (settings, credentials)"]
    TunnelH["tunnel + ws-upgrade + rpc-server"]
    Core["core (fsm, captions, speak-queue, voice-chat, intent-router)"]
    Services["threads, calls, catalog, stt/local-status"]
    Dsh["dsh (events, tool-command)"]
  end

  subgraph Helper["voice-link (Node >= 22 subprocess)"]
    Bridge["entry, core/tunnel, core/wsio, core/bridge"]
    STT["providers/stt (gemini-live, faster-whisper, tinyasr WASM, auto-failover)"]
    TTS["providers/tts (registry, gemini-rest, cartesia-rest, edge-tts, silero-tts)"]
  end

  Shared -.-> Client
  Shared -.-> Host
  Shared -.-> Helper
  Client <-->|"POST /__dsh-voice-live/rpc/*\nWS /__dsh-voice-live/ws?t=..."| Host
  Host <-->|"stdio NDJSON + magic tunnel"| Helper
```

## Runtime data flow

1. **Audio uplink:** Browser `AudioWorklet` captures 16 kHz mono PCM16 → WebSocket binary frame → Host byte tunnel → `voice-link` `Bridge` → active STT provider (`gemini-live`, `faster-whisper`, [`tinyasr`](https://github.com/dkaraush/tinyasr/tree/main) WASM in Node `worker_threads`, or `auto-failover`). While listening, the mic also sends throttled `voice.activity.touch` (`{ speaking: true }`) signals so the host never cuts off an active utterance mid-sentence.
2. **Turn buffering & routing:** Host buffers `stt.committed` fragments across short pauses (`utterancePauseMs`, default `1800 ms`, configurable `1.0–5.0 s`; `60 s` safety cap), emitting `turn.merged` if the user continues speaking during fast-chat thinking and `turn.sending` only when the full combined phrase is genuinely routed. Non-speech markers are ignored (or greeted on sneeze), farewell phrases trigger immediate clean hang-up, deterministic commands run directly, and continuous live turns go to `VoiceChat` (fast tool-free LLM call).
3. **Delegation & recovery:** If `VoiceChat` returns `{"action":"delegate","ack":...,"task":...}`, `ack` is spoken immediately and `task` is sent to the bound working DSH session (`replyWatch`). If the working agent hits a rate limit, timeout, or unavailability, `PendingTurns` preserves `agentProgress` and `agentContext` (`sessionId`, `step`, `tool`, original request) and resumes the same thread from where it stopped when the model recovers or the user switches models. When the agent finishes (`agent/status === 'idle'`), the host summarizes technical replies if needed and queues the result for TTS.
4. **Audio downlink:** `SpeakQueue` suppresses duplicate phrases within `3.5 s` and sends `tts.speak` over the tunnel → `voice-link` TTS provider synthesizes audio → emits `tts.start` + `tts.audio` (base64, `done:true`) → browser serializes playback via `play.queue` (`HTMLAudioElement` pitch-preserving speed with `WebAudio` fallback) and keeps the spoken caption visible until the user starts speaking again.
5. **Call summaries:** On call end, `call-store` writes `~/.dsh/voice-calls/call-*.md`, appends native `command/run` + `command/done` (`name: 'voice-call'`) markers to the exact chat session, and pushes `call.summary` so the Right Sidebar tab can open it.

## Build model

- `scripts/build.mjs` is zero-dependency Node >= 22 code that bundles CommonJS source modules into committed runtime artifacts:
  - `packages/orchestrator/plugin.cjs` (exports `{ inject, apply }` directly)
  - `packages/client/lib/client.js` (registers `window.__ModuleLoader__.load({ id: 'dsh-voice-live', ... })` with inlined CSS from `src/styles/*.css`)
- Every source file remains directly `require()`-able in Node for fast behavioral unit tests.
- `voice-link/` runs directly as plain CommonJS without bundling.
