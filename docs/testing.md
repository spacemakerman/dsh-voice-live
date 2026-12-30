# Testing Guide

## Offline test suites

Run everything with:

```sh
npm run verify
```

That executes:
1. `npm run build:check` — confirms committed `plugin.cjs` and `lib/client.js` match source deterministically.
2. `npm run test:root` — `test/*.test.js` (shared, orchestrator, client, contract smoke tests).
3. `npm run test:voice-link` — `voice-link/test/*.test.js` (framing, WS, bridge, STT, TTS, Cartesia, Whisper, `tinyasr`, auto-failover).
4. `npm run check:hygiene` — blocks personal paths, leaked keys, and forbidden local files.

## Rules for new tests

- **Prefer behavioral tests over source regexes.** Import real modules (`packages/shared/*`, `packages/orchestrator/src/*`, `packages/client/src/*`, `voice-link/*`) and assert on inputs/outputs/state transitions.
- **Keep contract smoke tests narrow:** verify bundle loading, exported shape (`{ inject, apply }`), and `__ModuleLoader__` registration — not internal variable names or formatting.
- **Isolate filesystem state:** every test that touches host settings or call summaries must point `DSH_VOICE_LIVE_SETTINGS_PATH` / `DSH_VOICE_SETTINGS_PATH` and `DSH_VOICE_LIVE_CALLS_DIR` / `DSH_VOICE_CALLS_DIR` at a temporary directory under `os.tmpdir()`.
- **No live network or API keys in unit tests:** inject fake `fetch`, `WebSocket`, or `spawn`.

## Live DSH Desktop verification checklist

After changes affecting audio, UI, persistence, or reconnects:
1. Run `npm run build && npm run verify`.
2. Restart DSH Desktop manually.
3. Confirm settings restore from `~/.dsh/voice-live-settings.json` (or migrate from `voice-mode-settings.json`).
4. Start a live call → speak a short conversational turn → verify fast reply latency.
5. Switch TTS model/voice/language mid-call → verify neutral grey switch bar (not red error) and automatic reconnect.
6. End call → confirm chronological chat card appears and opens the Right Sidebar summary.
