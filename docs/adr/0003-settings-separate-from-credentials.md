# ADR 0003: Separate user settings from credentials

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

DSH 0.3 removed the legacy `ctx.settings.register/get/update` namespace API. Storing user preferences inside `~/.dsh/.credentials.yaml` or `cordis.yml` would mix non-sensitive UI choices with secrets.

## Decision

- Persist whitelisted non-secret preferences atomically (write `.tmp` + rename) to `~/.dsh/voice-live-settings.json`.
- On cold start, if the new file does not exist yet, read `~/.dsh/voice-mode-settings.json` silently as a migration fallback.
- Resolve API keys strictly through `packages/orchestrator/src/config/credentials.js` (`ctx.credentials` + env fallback, with `.credentials.yaml` fallback for keys DSH doesn't register) and never write keys to settings or logs.
