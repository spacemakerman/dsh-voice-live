# ADR 0002: Fast `VoiceChat` lane with working-agent delegation

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

Routing every spoken utterance directly into the full DSH working session caused long silences ("Формулирую ответ…") whenever the agent entered reasoning + multi-tool loops.

## Decision

- During continuous live calls (`fastChat !== false`), spoken turns go to `VoiceChat`: a direct, tool-free `llm.stream` call with low reasoning effort and bounded in-memory call history (last 8 exchanges).
- Small talk and general questions return `{"action":"answer","text":"..."}` immediately.
- Real project work returns `{"action":"delegate","ack":"...","task":"..."}`: `ack` speaks right away and `task` is sent to the bound agent session via `replyWatch`, which announces the summarized result when the agent returns to `idle`.

## Consequences

- Conversational latency stays low (~1–3 s) while preserving full agent power for project work.
- The assistant speaks as one unified first-person persona.
