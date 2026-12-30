# voice-link — subprocess voice helper

Dependency-free Node.js >= 22 subprocess that owns outbound WebSocket/REST and local Faster-Whisper I/O for **dsh-voice-live**.

## Layout

| Path | Responsibility |
| :--- | :--- |
| `entry.js` | Helper entrypoint, stdio loop, env resolution (`DSH_VOICE_LIVE_*` + legacy `GEMINI_*` aliases) |
| `core/tunnel.js` | Byte-tunnel magic framing + NDJSON parser/writer |
| `core/wsio.js` | Dependency-free RFC 6455 WebSocket server/client primitives |
| `core/bridge.js` | Browser session lifecycle, hello token check, heartbeat, routing |
| `audio/wav.js` | PCM16 → RIFF/WAV framing, inline audio extraction, sentence chunker |
| `providers/stt/gemini-live.js` | Gemini Live WebSocket transcription (`gemini-transcribe-live-1`) |
| `providers/stt/faster-whisper.js` | Local Faster-Whisper session wrapper + `whisper_stt.py` worker |
| `providers/stt/tinyasr.js` | Local [`tinyasr`](https://github.com/dkaraush/tinyasr/tree/main) INT4 Zipformer WASM session wrapper + `tinyasr-worker.js` (`worker_threads`, no Python/Rust) |
| `providers/stt/auto-failover.js` | Gemini Live → Faster-Whisper automatic failover wrapper |
| `providers/tts/registry.js` | TTS provider dispatcher & fallback chain (`Cartesia → Gemini → Edge TTS → Silero`) |
| `providers/tts/gemini-rest.js` | Gemini REST TTS (`gemini-3.8-flash-lite-tts` default) |
| `providers/tts/cartesia-rest.js` | Cartesia Sonic REST TTS (`sonic-3.6` default, retired ID migration) |
| `providers/tts/edge-tts.js` | Optional free Edge TTS warm daemon adapter (`edge_tts_bridge.py`, unofficial endpoint) |
| `providers/tts/silero-tts.js` | Optional local offline Russian Silero TTS warm daemon (`silero_tts_bridge.py`, official `models.silero.ai` only, CC BY-NC 4.0) |
| `test/` | Offline tests (`node --test`, fake WS/fetch/spawn) |

Shared defaults, model IDs, and retired-model migrations come from `../packages/shared/`.

## Tests

```sh
npm run test:voice-link
```

See [docs/protocol.md](../docs/protocol.md) and [docs/providers.md](../docs/providers.md) for wire and provider details.
