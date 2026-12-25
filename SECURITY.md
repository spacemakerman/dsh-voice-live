# Security Policy

## Threat model and safeguards

- **API keys stay host-side only.** Gemini and Cartesia keys are resolved in the host orchestrator / helper subprocess and are never sent to the browser, written to `voice-live-settings.json`, or printed to logs.
- **Local-only control plane.** HTTP RPC routes accept loopback connections with a loopback `Host` header, JSON `Content-Type`, and same-origin checks (plus headerless Electron-forwarded requests on DSH Desktop).
- **One-time WebSocket tokens.** The audio WebSocket upgrade requires a short-lived single-use token minted via RPC and echoed in the initial `hello` frame.
- **No external runtime dependencies.** The plugin runs directly on Node.js >= 22 with zero npm runtime dependencies.

## Reporting a vulnerability

Please do not open a public issue containing API keys, session logs, or exploit details. Open a private security advisory in the repository settings (or contact the maintainer privately) with reproduction steps and affected versions.
