# Contributing

Thank you for contributing to **dsh-voice-live**.

## Quick start

1. Read [AGENTS.md](./AGENTS.md) first (it maps every task to the exact modules and docs).
2. Edit source files under `packages/shared/`, `packages/orchestrator/src/`, `packages/client/src/`, or `voice-link/`.
   Never edit generated bundles (`packages/orchestrator/plugin.cjs`, `packages/client/lib/client.js`) by hand.
3. Run the full verification pipeline before opening a pull request:
   ```sh
   npm run verify
   ```

## Guidelines

- Keep modules small and focused (one responsibility, ideally 100–350 lines).
- Put shared defaults, model IDs, migrations, and protocol constants in `packages/shared/`.
- Write behavioral tests against imported modules rather than regex checks against source text.
- Never commit API keys, `.credentials.yaml`, `~/.dsh/` state, call transcripts, or personal absolute paths.
- Keep `AGENTS.md` concise and update `docs/` and `CHANGELOG.md` when behavior or contracts change.
