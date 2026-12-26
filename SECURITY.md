# Security Policy

## Threat model and safeguards

- **API keys stay host-side only.** Gemini and Cartesia keys are resolved in the host orchestrator / Node helper subprocess and are never sent to the browser, written to `voice-live-settings.json`, or printed to logs.
- **API keys are stripped from Python workers.** Optional Python bridges (`faster-whisper`, `edge-tts`, `silero-tts`) and Python probes do **not** receive `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or `CARTESIA_API_KEY` in their subprocess environment.
- **Local-only control plane (with Electron caveat).** HTTP RPC routes accept only loopback connections (`127.0.0.1` / `::1`) with a loopback `Host` header, JSON `Content-Type`, and same-origin checks. Because DSH Desktop (Electron) forwards requests without `Origin` or `Sec-Fetch-Site` headers, headerless loopback requests from other local processes on the same machine are also accepted — do **not** run untrusted local software alongside DSH.
- **Cryptographically random one-time WebSocket tokens.** The audio WebSocket upgrade requires a short-lived single-use token generated with `crypto.randomBytes(16)` via RPC and echoed in the initial `hello` frame.
- **Local Silero TTS model safety.** `silero_tts_bridge.py` downloads models **only** from official `https://models.silero.ai/` URLs (no third-party mirrors) and verifies SHA-256 checksums when configured (`DSH_SILERO_SHA256_V4_RU` / `DSH_SILERO_SHA256_V5_RU`). Because PyTorch `torch.package.PackageImporter.load_pickle` can execute arbitrary Python code when loading `.pt` archives, only use trusted official files from `models.silero.ai`.
- **Plaintext local transcripts.** Call summaries and transcripts are stored unencrypted as Markdown files in `~/.dsh/voice-calls/`. Avoid discussing secrets or credentials during calls if your disk is not encrypted.
- **Zero npm runtime dependencies.** The plugin runs directly on Node.js >= 22 with zero external npm dependencies.

## Cloud data flow & third-party services

- **Google Gemini (STT/TTS):** microphone audio (Live STT) and assistant reply text (TTS) are sent to `generativelanguage.googleapis.com`.
- **Cartesia (TTS):** assistant reply text is sent to `api.cartesia.ai`.
- **Microsoft Edge Read Aloud (`edge-tts`, optional):** assistant reply text is sent to an **unofficial** Microsoft online endpoint; Microsoft may rate-limit, change, or block access at any time.
- **Local Faster-Whisper & Silero TTS (optional):** audio and text stay on your machine once model files are downloaded.

## Reporting a vulnerability

Please do not open a public issue containing API keys, session logs, call transcripts, or exploit details. Open a private GitHub Security Advisory in the repository settings with reproduction steps and affected versions.
