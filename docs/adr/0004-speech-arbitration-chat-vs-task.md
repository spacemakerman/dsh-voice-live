# ADR 0004: Speech arbitration between active chat and completed background tasks

- **Status:** Proposed (next behavior fix after refactor)
- **Date:** 2026-12-25

## Context

Both `VoiceChat` replies and async `replyWatch` task completions currently push to `SpeakQueue` at priority `0`, and `SpeakQueue.push()` silently overwrites `active.text` within the 1.5 s coalescing window without cancelling in-flight TTS. That can make a finished background task collide awkwardly with ongoing live speech.

## Direction

- Keep this refactor behavior-preserving first, then update `packages/orchestrator/src/core/speak-queue.js` as a dedicated follow-up:
  - Attach an explicit `source` tag (`chat`, `task`, `ack`, `system`) to every queue entry.
  - Never overwrite `active.text` silently in place.
  - Allow `task` results to wait for a clean gap after active `chat` speech (or emit a subtle cue) instead of colliding mid-sentence.
