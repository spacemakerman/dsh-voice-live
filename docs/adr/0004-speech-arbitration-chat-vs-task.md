# ADR 0004: Speech arbitration between active chat and completed background tasks

- **Status:** Accepted & Implemented
- **Date:** 2026-12-25

## Context

Both `VoiceChat` replies and async `replyWatch` task completions previously pushed to `SpeakQueue` at priority `0`, and `SpeakQueue.push()` silently overwrote `active.text` within the 1.5 s coalescing window without cancelling in-flight TTS. That caused finished background tasks to collide with ongoing live speech or play twice.

## Decision

Implemented source-aware arbitration in `packages/orchestrator/src/core/speak-queue.js`:
- Every queue entry carries an explicit `source` tag (`chat`, `ack`, `task`, `system`) and optional `taskId`.
- `active.text` is never mutated in place; only low-priority `system` entries coalesce inside `pending`.
- Task completions push at priority `1`, never preempt active `chat`/`ack` speech, and wait while `voiceChat.pending` is composing a reply.
- Identical task summaries (same `taskId` + normalized text) are deduplicated to prevent double speaking.
- A task entry deferred behind active dialog gets a brief courteous transition lead-in (`Кстати, задача уже выполнена — сейчас расскажу. ` / English equivalent) once the active dialog turn finishes cleanly.
- `VoiceChat.cancel()` triggers `queue.pump()` so a canceled conversational turn never strands waiting task summaries.
