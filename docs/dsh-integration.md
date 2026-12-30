# DeepSeek Harness (DSH) Integration Notes

## Plugin entry points

- Host face: `packages/orchestrator/plugin.cjs` — exports `{ inject, apply }` **directly** (object export, not a constructor function).
- Client face: `packages/client/lib/client.js` — calls `window.__ModuleLoader__.load({ id: 'dsh-voice-live', factory })` with `inject: ['slots', 'std:timer']`.
- Bundle manifest: `cordis.patch.yml` inserts `id: dsh-voice-live`, `name: dsh-voice-live`.

## Client UI slots used

| Slot | Component | Purpose |
| :--- | :--- | :--- |
| `conversation.input.dock` | `LiveVoiceDock` | Docked panel directly above the composer |
| `conversation.input.right` | `LiveCallButton` | Trailing 32x32 call button next to model picker / Send |
| `shell.overlay` | `AmbientGlowOverlay`, `FallbackPill` | Viewport-wide glow outside composer stacking context + off-chat pill |
| `conversation.chat.commandview` (`key: 'voice-call'`) | `VoiceCallCommandCard` | Permanent chronological call card inside chat history |
| `conversation.session.header.actions` | `SessionCallsHeaderButton` | Header button `Сводки (N)` for the current session |
| `sidebarRight` + `sidebarRightTabs` (optional `ctx.inject`) | `VoiceSummarySidebarTab`, `VoiceSummarySidebarTitle` | Native Right Sidebar summary/transcript view + Start guide entry |

## DSH Desktop & Electron specifics

- Desktop renderer runs on `dsh-app://app`. The client builds its WebSocket URL from `globalThis.__DSH_TRANSPORT__.streamBaseUrl`.
- Electron's main process forwards RPC requests without `Origin`/`Sec-Fetch-Site` headers after adding its private session cookie; `rpc-server.js` allows that exact loopback shape while rejecting cross-origin browser requests.
- DSH format v4 session events:
  - Producer-owned message source uses `{ kind: 'plugin:voice' }` (not `{ kind: 'plugin', plugin: ... }`).
  - In `user/message` events, the message payload lives directly on `ev.data` (defensively handle `ev.data.message` as fallback).
- Persisted call history markers use `command/run` + `command/done` with `name: 'voice-call'`, keeping compatibility with all prior call archives in `~/.dsh/voice-calls/`.

## DSH 0.3 / 0.4 settings & credentials

- DSH `0.4.0-rc.1` renamed the core timer service from `'timer'` to `'std:timer'`; both host and client bundles inject `'std:timer'`.
- DSH 0.3+ replaced legacy `ctx.settings.register/get/update` with Config-derived forms, so `settings.js` stores user preferences atomically in `~/.dsh/voice-live-settings.json` (with silent fallback read from legacy `~/.dsh/voice-mode-settings.json`).
- Host resolves `GEMINI_API_KEY` → `GOOGLE_API_KEY` via `ctx.credentials`, and reads `CARTESIA_API_KEY` via env or `ctx.credentials` (falling back to `~/.dsh/.credentials.yaml`).

## Safe restart rule

After rebuilding `plugin.cjs` or `lib/client.js`, a full DSH Desktop restart is required. Do **not** automate restarts using Windows Task Scheduler with a console command (it spawns lingering Windows Terminal windows). Ask the user to close and reopen DSH manually.
