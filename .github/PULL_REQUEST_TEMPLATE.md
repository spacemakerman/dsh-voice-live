## Summary

- What changed and why?

## Affected layers

- [ ] `packages/shared/`
- [ ] `packages/orchestrator/src/` (+ rebuilt `plugin.cjs`)
- [ ] `packages/client/src/` (+ rebuilt `lib/client.js`)
- [ ] `voice-link/`
- [ ] `docs/` / `AGENTS.md`

## Verification

- [ ] `npm run build`
- [ ] `npm run verify` (`build:check` + `test` + `check:hygiene`)
- [ ] Live DSH Desktop check (if UI, audio, reconnect, or settings behavior changed) — describe result or note why not run
