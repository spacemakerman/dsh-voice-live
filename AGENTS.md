# AGENTS.md — dsh-voice-live

Universal entry map for any AI coding agent working on **dsh-voice-live** (real-time live voice companion plugin for DeepSeek Harness, Node.js >= 22, zero runtime dependencies).

## 1. Architecture at a glance

Four layers, each small and testable in isolation:

1. **`packages/shared/`** — Single Source of Truth (defaults, model catalog, retired-ID migrations, protocol constants, pure text/persona helpers).
2. **`packages/orchestrator/src/` → `plugin.cjs`** — Host Cordis plugin: HTTP RPC, WS upgrade tunnel, helper subprocess lifecycle, `Fsm`, `SpeakQueue`, `VoiceChat`, `IntentRouter`, `ThreadManager`, `call-store`, Cartesia catalog, async Whisper status.
3. **`packages/client/src/` + `src/styles/*.css` → `lib/client.js`** — Browser UI registered into DSH slots: reactive store, RPC/WS reconnect, AudioWorklet mic/VAD/soft barge-in, HTMLAudio/WebAudio playback, ambient glow & halftone canvas, composer dock, chat cards, Right Sidebar summary tab.
4. **`voice-link/`** — Dependency-free Node >= 22 subprocess helper: stdio NDJSON + magic byte tunnel, RFC 6455 WS server/client, pluggable STT (`gemini-live`, `faster-whisper`, [`tinyasr`](https://github.com/dkaraush/tinyasr/tree/main) WASM, `auto-failover`) and TTS (`gemini-rest`, `cartesia-rest`, `edge-tts`, `silero-tts`).

## 2. Task → Files routing table (read only what the task needs)

| Task | Read first |
| :--- | :--- |
| System overview / boundaries | [docs/architecture.md](./docs/architecture.md) |
| RPC, WS, or stdio NDJSON contract | [docs/protocol.md](./docs/protocol.md), `packages/shared/protocol.js` |
| Models, defaults, retired ID migrations | `packages/shared/catalog.js`, `packages/shared/defaults.js` |
| Add/change STT or TTS provider | [docs/providers.md](./docs/providers.md), `voice-link/providers/` |
| Speech overlap, priorities, barge-in queue | `packages/orchestrator/src/core/speak-queue.js`, [docs/adr/0004-speech-arbitration-chat-vs-task.md](./docs/adr/0004-speech-arbitration-chat-vs-task.md) |
| Fast conversational reply / persona / resume | `packages/orchestrator/src/core/voice-chat.js`, `packages/shared/text-utils.js` |
| Settings persistence / credentials | `packages/orchestrator/src/config/`, [docs/adr/0003-settings-separate-from-credentials.md](./docs/adr/0003-settings-separate-from-credentials.md) |
| Call summaries / chat cards / sidebar tab | `packages/orchestrator/src/calls/call-store.js`, `packages/client/src/ui/VoiceCallCard.js`, `packages/client/src/ui/CallSummarySidebar.js` |
| Glow brightness / halftone dots / dock CSS | `packages/client/src/effects/glow.js`, `packages/client/src/styles/glow.css`, `dock.css` |
| Mic capture / soft pause-and-verify barge-in | `packages/client/src/audio/mic.js`, `packages/client/src/audio/playback.js` |
| Reconnect / model-switch notice colors | `packages/client/src/transport/ws.js`, `packages/client/src/call/session.js` |
| DSH 0.3 slots, Electron loopback, restart rules | [docs/dsh-integration.md](./docs/dsh-integration.md) |
| Writing tests / live desktop checks | [docs/testing.md](./docs/testing.md) |
| Current release status & known limits | [docs/status.md](./docs/status.md) |
| Pitfalls, regressions & what NOT to repeat | [docs/lessons-learned.md](./docs/lessons-learned.md) |

On a local workstation, also read gitignored `HANDOFF.local.md` (and historical `docs/local/` if needed) when present. Do **not** treat `docs/archive/upstream/` or `docs/local/` as current architecture — those files document superseded baselines.

## 3. Commands

| Command | Purpose |
| :--- | :--- |
| `npm run build` | Rebuild `packages/orchestrator/plugin.cjs` and `packages/client/lib/client.js` (zero external deps, LF output) |
| `npm run build:check` | Fail if committed bundles are stale |
| `npm run test` | Run all offline tests (`test/` + `voice-link/test/`) |
| `npm run check:hygiene` | Fail on personal absolute paths, leaked secrets, or forbidden local files |
| `npm run verify` | Full check (`build:check` + `test` + `check:hygiene`) |

## 4. Non-negotiable invariants

- **Never edit generated bundles by hand:** `packages/orchestrator/plugin.cjs` and `packages/client/lib/client.js` are produced strictly by `npm run build`.
- **Keep runtime zero-dependency:** DSH installs the plugin directly without running `npm install`. No `node:*` imports are allowed inside `packages/client/src/`.
- **Protect secrets & personal data:** never print API keys from `~/.dsh/.credentials.yaml`; never commit `.env*`, `.dsh/`, call transcripts, backups (`*.bak*`), `HANDOFF.local.md`, or personal paths.
- **Isolate tests from real user state:** always override `DSH_VOICE_LIVE_SETTINGS_PATH` (or `DSH_VOICE_SETTINGS_PATH`) and `DSH_VOICE_LIVE_CALLS_DIR` (or `DSH_VOICE_CALLS_DIR`) in tests.
- **Preserve persisted chat markers:** keep `~/.dsh/voice-calls/` and `command/run` event `name: 'voice-call'` so existing session histories stay clickable.
- **DSH Desktop restart safety:** do not restart DSH via Windows Task Scheduler with a console action (`powershell.exe`); ask the user to close and reopen DSH manually.
- **Preserve neutral switch UX:** transient helper restarts (model/voice/language change) use the neutral `.dvl-switch-bar`, never the red `.dvl-error-bar`.

## 5. User ↔ Agent workflow

1. **Locate:** match the user's request against the routing table above; open only the relevant module(s) and doc(s).
2. **Gate big changes:** for cross-layer refactors or new protocol/provider contracts, present a short plan and wait for confirmation before editing. For small isolated fixes, edit directly.
3. **Edit minimally:** change source modules under `packages/shared/`, `packages/orchestrator/src/`, `packages/client/src/`, or `voice-link/`.
4. **Verify:** run `npm run build && npm run verify` and report exact pass/fail counts.
5. **Hand off honestly:** state what changed, what was verified offline, and what still needs a live DSH Desktop check (never claim live verification unless actually observed). Update `docs/status.md` or `CHANGELOG.md` when behavior changes; put machine-local debugging state only in gitignored `HANDOFF.local.md`.
