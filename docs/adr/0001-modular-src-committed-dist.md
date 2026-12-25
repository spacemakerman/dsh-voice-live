# ADR 0001: Modular `src/` with committed zero-dependency bundles

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

`host.js` (3925 lines) and `client.js` (3875 lines) were maintained as single-file monoliths with manual `plugin.cjs` wrapping. That forced AI agents to scan thousands of lines per edit, broke on CRLF/LF differences, and discouraged unit testing.

At the same time, DSH installs local/Git plugins directly without running `npm install` or a build step.

## Decision

- Split orchestrator and client into small CommonJS source modules under `src/` (plus real CSS files under `packages/client/src/styles/`).
- Build deterministic, LF-normalized bundles (`plugin.cjs`, `lib/client.js`) using a zero-dependency Node >= 22 script (`scripts/build.mjs`).
- Commit the generated bundles to git and enforce freshness with `npm run build:check` in CI.

## Consequences

- Agents read/edit 100–350 line modules and import them directly in unit tests.
- End users still install with zero runtime dependencies and no build toolchain.
- Contributors must never hand-edit `plugin.cjs` or `lib/client.js`.
