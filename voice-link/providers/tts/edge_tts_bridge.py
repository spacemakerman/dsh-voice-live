#!/usr/bin/env python3
"""stdin/stdout bridge for edge-tts (cross-platform, zero temp files).

Two modes:
  1. Single-shot (default, backward compatible):
     Reads one JSON object from stdin:
       {"text": "...", "voice": "ru-RU-SvetlanaNeural", "rate": "+0%"}
     Writes raw MP3 audio bytes to stdout.

  2. Warm daemon (`--daemon`):
     Imports `edge_tts` once, emits {"type":"ready"} on stdout, then handles
     NDJSON requests on stdin without paying Python/import startup per turn:
       -> {"id": "r1", "text": "...", "voice": "...", "rate": "+0%"}
       -> {"type": "cancel", "id": "r1"}
       -> {"type": "stop"}
     Responses on stdout (NDJSON):
       <- {"type": "ready"}
       <- {"id": "r1", "type": "first_audio"}
       <- {"id": "r1", "type": "done", "b64": "...", "bytes": 12345}
       <- {"id": "r1", "type": "error", "code": "tts_net|tts_auth", "error": "..."}
"""

import asyncio
import base64
import json
import sys
import threading


def _write_json(obj: dict) -> None:
    line = json.dumps(obj, ensure_ascii=False) + "\n"
    sys.stdout.buffer.write(line.encode("utf-8"))
    sys.stdout.buffer.flush()


async def _synthesize_raw(text: str, voice: str, rate: str) -> None:
    import edge_tts

    communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate)
    out = sys.stdout.buffer
    got_audio = False
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio":
            data = chunk.get("data")
            if data:
                got_audio = True
                out.write(data)
    out.flush()
    if not got_audio:
        sys.stderr.write("edge-tts returned no audio chunks\n")
        sys.exit(2)


async def _synthesize_daemon_item(edge_tts_mod, req_id: str, text: str, voice: str, rate: str) -> None:
    communicate = edge_tts_mod.Communicate(text=text, voice=voice, rate=rate)
    buf = bytearray()
    sent_first = False
    try:
        async for chunk in communicate.stream():
            if chunk.get("type") == "audio":
                data = chunk.get("data")
                if data:
                    if not sent_first:
                        sent_first = True
                        _write_json({"id": req_id, "type": "first_audio"})
                    buf.extend(data)
        if not buf:
            _write_json({"id": req_id, "type": "error", "code": "tts_net", "error": "edge-tts returned no audio chunks"})
            return
        b64 = base64.b64encode(bytes(buf)).decode("ascii")
        _write_json({"id": req_id, "type": "done", "b64": b64, "bytes": len(buf)})
    except asyncio.CancelledError:
        return
    except Exception as exc:
        _write_json({"id": req_id, "type": "error", "code": "tts_net", "error": f"{type(exc).__name__}: {exc}"})


async def _run_daemon() -> None:
    try:
        import edge_tts as edge_tts_mod
    except ImportError:
        _write_json({
            "type": "error",
            "code": "tts_auth",
            "fatal": True,
            "error": "MISSING_EDGE_TTS: pip install edge-tts>=7.3.0",
        })
        sys.exit(3)

    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()
    tasks: dict = {}

    def _reader() -> None:
        try:
            while True:
                line = sys.stdin.buffer.readline()
                if not line:
                    loop.call_soon_threadsafe(queue.put_nowait, None)
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if not text:
                    continue
                loop.call_soon_threadsafe(queue.put_nowait, text)
        except Exception:
            loop.call_soon_threadsafe(queue.put_nowait, None)

    reader = threading.Thread(target=_reader, daemon=True)
    reader.start()

    _write_json({"type": "ready"})

    def _cleanup_task(req_id: str, task: asyncio.Task) -> None:
        if tasks.get(req_id) is task:
            tasks.pop(req_id, None)

    try:
        while True:
            raw = await queue.get()
            if raw is None:
                break
            try:
                msg = json.loads(raw)
            except Exception as exc:
                _write_json({"type": "error", "code": "tts_proto", "error": f"invalid JSON payload: {exc}"})
                continue
            if not isinstance(msg, dict):
                continue
            msg_type = str(msg.get("type") or "synthesize").strip().lower()
            if msg_type == "stop":
                break
            if msg_type == "cancel":
                cid = str(msg.get("id") or "")
                t = tasks.pop(cid, None)
                if t and not t.done():
                    t.cancel()
                continue
            req_id = str(msg.get("id") or "").strip()
            text = str(msg.get("text") or "").strip()
            voice = str(msg.get("voice") or "ru-RU-SvetlanaNeural").strip()
            rate = str(msg.get("rate") or "+0%").strip()
            if not req_id:
                continue
            if not text:
                _write_json({"id": req_id, "type": "done", "b64": "", "bytes": 0})
                continue
            prev = tasks.pop(req_id, None)
            if prev and not prev.done():
                prev.cancel()
            task = asyncio.create_task(_synthesize_daemon_item(edge_tts_mod, req_id, text, voice, rate))
            tasks[req_id] = task
            task.add_done_callback(lambda t, rid=req_id: _cleanup_task(rid, t))
    finally:
        pending = list(tasks.values())
        tasks.clear()
        for t in pending:
            if not t.done():
                t.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)


def main() -> None:
    if "--daemon" in sys.argv[1:]:
        asyncio.run(_run_daemon())
        return

    raw = sys.stdin.buffer.read().decode("utf-8", errors="replace").strip()
    if not raw:
        sys.stderr.write("empty stdin payload\n")
        sys.exit(1)
    try:
        payload = json.loads(raw)
    except Exception as exc:
        sys.stderr.write(f"invalid JSON payload: {exc}\n")
        sys.exit(1)

    text = str(payload.get("text") or "").strip()
    voice = str(payload.get("voice") or "ru-RU-SvetlanaNeural").strip()
    rate = str(payload.get("rate") or "+0%").strip()
    if not text:
        return

    try:
        asyncio.run(_synthesize_raw(text, voice, rate))
    except ImportError:
        sys.stderr.write("MISSING_EDGE_TTS: pip install edge-tts>=7.3.0\n")
        sys.exit(3)
    except Exception as exc:
        sys.stderr.write(f"{type(exc).__name__}: {exc}\n")
        sys.exit(4)


if __name__ == "__main__":
    main()
