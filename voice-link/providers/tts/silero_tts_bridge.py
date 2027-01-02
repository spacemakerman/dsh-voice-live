#!/usr/bin/env python3
"""Warm NDJSON stdin/stdout daemon for local Silero TTS (`v4_ru` / `v5_ru`).

Zero torchaudio / git clone dependency — uses only `torch`, `omegaconf`, and
Python stdlib (`wave`, `io`, `array`, `urllib.request`).

Protocol (`--daemon`):
  -> {"id": "s1", "text": "...", "speaker": "baya", "model": "v4_ru", "sampleRate": 24000}
  -> {"type": "cancel", "id": "s1"}
  -> {"type": "stop"}

  <- {"type": "ready", "device": "cpu", "model": "v4_ru", "speakers": [...]}
  <- {"id": "s1", "type": "done", "b64": "...", "bytes": 12345, "synthMs": 86}
  <- {"id": "s1", "type": "error", "code": "tts_auth|tts_net|tts_proto", "error": "..."}
"""

import array
import base64
import hashlib
import io
import json
import os
import re
import sys
import time
import urllib.request
import wave

MODEL_URLS = {
    "v4_ru": [
        "https://models.silero.ai/models/tts/ru/v4_ru.pt",
    ],
    "v5_ru": [
        "https://models.silero.ai/models/tts/ru/v5_ru.pt",
    ],
}

# Pinned official SHA-256 digests (override via DSH_SILERO_SHA256_V4_RU / _V5_RU).
# v5_ru is intentionally unpinned until verified against the official artifact;
# auto-downloading an unpinned model fails closed unless DSH_SILERO_SHA256_V5_RU is set.
MODEL_SHA256 = {
    "v4_ru": "896ab96347d5bd781ab97959d4fd6885620e5aab52405d3445626eb7c1414b00",
}

ALLOWED_RE = re.compile(r"[^а-яА-ЯёЁa-zA-Z0-9\s.,!?;:\-+'\"()]+")
SPACE_RE = re.compile(r"\s+")
HAS_ALNUM_RE = re.compile(r"[а-яА-ЯёЁa-zA-Z0-9]")


def _write_json(obj: dict) -> None:
    line = json.dumps(obj, ensure_ascii=False) + "\n"
    sys.stdout.buffer.write(line.encode("utf-8"))
    sys.stdout.buffer.flush()


def _models_dir() -> str:
    override = os.environ.get("DSH_SILERO_MODELS_DIR", "").strip()
    if override:
        return override
    return os.path.join(os.path.expanduser("~"), ".dsh", "silero-models")


def _expected_sha256(safe_id: str) -> str:
    env_key = "DSH_SILERO_SHA256_" + safe_id.upper()
    override = os.environ.get(env_key, "").strip().lower()
    if override:
        return override
    return str(MODEL_SHA256.get(safe_id, "")).strip().lower()


def _verify_sha256(path: str, expected: str) -> None:
    if not expected:
        if os.environ.get("DSH_SILERO_ALLOW_UNVERIFIED", "").strip() == "1":
            return
        raise RuntimeError(
            f"Refusing to load unverified model {os.path.basename(path)} without a pinned SHA-256 digest "
            f"(set DSH_SILERO_SHA256_<MODEL> or DSH_SILERO_ALLOW_UNVERIFIED=1)"
        )
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(256 * 1024)
            if not chunk:
                break
            h.update(chunk)
    actual = h.hexdigest().lower()
    if actual != expected:
        raise RuntimeError(f"SHA-256 mismatch for {os.path.basename(path)}: expected {expected}, got {actual}")


def _ensure_model_file(model_id: str) -> str:
    safe_id = model_id if model_id in MODEL_URLS else "v4_ru"
    expected_sha = _expected_sha256(safe_id)
    directory = _models_dir()
    os.makedirs(directory, exist_ok=True)
    target = os.path.join(directory, f"{safe_id}.pt")
    if os.path.isfile(target) and os.path.getsize(target) > 1024 * 1024:
        _verify_sha256(target, expected_sha)
        return target

    if not expected_sha and os.environ.get("DSH_SILERO_ALLOW_UNVERIFIED", "").strip() != "1":
        raise RuntimeError(
            f"Refusing to download Silero model {safe_id} without a pinned SHA-256 digest "
            f"(set DSH_SILERO_SHA256_{safe_id.upper()} or DSH_SILERO_ALLOW_UNVERIFIED=1)"
        )

    errors = []
    for url in MODEL_URLS[safe_id]:
        tmp = f"{target}.tmp"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "dsh-voice-live/1.0"})
            with urllib.request.urlopen(req, timeout=60) as resp, open(tmp, "wb") as fh:
                while True:
                    chunk = resp.read(256 * 1024)
                    if not chunk:
                        break
                    fh.write(chunk)
            if os.path.getsize(tmp) < 1024 * 1024:
                raise RuntimeError("downloaded model file is unexpectedly small")
            _verify_sha256(tmp, expected_sha)
            os.replace(tmp, target)
            return target
        except Exception as exc:
            errors.append(f"{url}: {type(exc).__name__}: {exc}")
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass
    raise RuntimeError(
        "Failed to download official Silero model "
        + safe_id
        + " (you may download it manually from models.silero.ai into "
        + directory
        + "; errors: "
        + "; ".join(errors)
        + ")"
    )


def _sanitize_text(raw: str) -> str:
    text = str(raw or "")
    text = (
        text.replace("—", ", ")
        .replace("–", ", ")
        .replace("…", "...")
        .replace("«", "")
        .replace("»", "")
        .replace("„", "")
        .replace("“", "")
        .replace("”", "")
        .replace("%", " процентов")
    )
    text = ALLOWED_RE.sub(" ", text)
    text = SPACE_RE.sub(" ", text).strip()
    if not HAS_ALNUM_RE.search(text):
        return ""
    return text


def _tensor_to_wav_bytes(wav_tensor, sample_rate: int) -> bytes:
    values = wav_tensor.detach().to("cpu").clamp(-1.0, 1.0).tolist()
    pcm = array.array("h", (int(max(-32768, min(32767, round(v * 32767.0)))) for v in values))
    if sys.byteorder != "little":
        pcm.byteswap()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


def _load_model(torch_mod, model_id: str):
    path = _ensure_model_file(model_id)
    device = torch_mod.device("cuda" if torch_mod.cuda.is_available() else "cpu")
    model = torch_mod.package.PackageImporter(path).load_pickle("tts_models", "model")
    model.to(device)
    speakers = [s for s in (getattr(model, "speakers", []) or []) if s != "random"]
    return model, str(device), speakers


def main() -> None:
    try:
        import torch
    except ImportError:
        _write_json({
            "type": "error",
            "code": "tts_auth",
            "fatal": True,
            "error": 'MISSING_SILERO: pip install --index-url https://download.pytorch.org/whl/cpu torch omegaconf',
        })
        sys.exit(3)

    try:
        torch.set_num_threads(max(1, min(4, os.cpu_count() or 1)))
    except Exception:
        pass

    default_model = os.environ.get("DSH_SILERO_MODEL", "v4_ru").strip() or "v4_ru"
    if default_model not in MODEL_URLS:
        default_model = "v4_ru"

    models = {}
    try:
        model_obj, device_str, speakers = _load_model(torch, default_model)
        models[default_model] = (model_obj, device_str, speakers)
    except Exception as exc:
        _write_json({
            "type": "error",
            "code": "tts_net",
            "fatal": True,
            "error": f"SILERO_LOAD_FAILED: {type(exc).__name__}: {exc}",
        })
        sys.exit(4)

    _write_json({
        "type": "ready",
        "device": device_str,
        "model": default_model,
        "speakers": speakers,
    })

    while True:
        raw_line = sys.stdin.buffer.readline()
        if not raw_line:
            break
        line = raw_line.decode("utf-8", errors="replace").strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception as exc:
            _write_json({"type": "error", "code": "tts_proto", "error": f"invalid JSON payload: {exc}"})
            continue
        if not isinstance(msg, dict):
            continue
        msg_type = str(msg.get("type") or "synthesize").strip().lower()
        if msg_type == "stop":
            break
        if msg_type == "cancel":
            continue

        req_id = str(msg.get("id") or "").strip()
        if not req_id:
            continue
        model_id = str(msg.get("model") or default_model).strip() or default_model
        if model_id not in MODEL_URLS:
            model_id = default_model

        text = _sanitize_text(msg.get("text") or "")
        if not text:
            _write_json({"id": req_id, "type": "done", "b64": "", "bytes": 0, "synthMs": 0})
            continue

        try:
            if model_id not in models:
                models[model_id] = _load_model(torch, model_id)
            model_obj, _dev, model_speakers = models[model_id]
            speaker = str(msg.get("speaker") or "xenia").strip()
            if speaker not in model_speakers:
                speaker = "xenia" if "xenia" in model_speakers else ("baya" if "baya" in model_speakers else (model_speakers[0] if model_speakers else "xenia"))
            sample_rate = int(msg.get("sampleRate") or 24000)
            if sample_rate not in (8000, 24000, 48000):
                sample_rate = 24000

            t0 = time.perf_counter()
            wav_tensor = model_obj.apply_tts(
                text=text,
                speaker=speaker,
                sample_rate=sample_rate,
                put_accent=True,
                put_yo=True,
            )
            wav_bytes = _tensor_to_wav_bytes(wav_tensor, sample_rate)
            synth_ms = round((time.perf_counter() - t0) * 1000)
            b64 = base64.b64encode(wav_bytes).decode("ascii")
            _write_json({
                "id": req_id,
                "type": "done",
                "b64": b64,
                "bytes": len(wav_bytes),
                "synthMs": synth_ms,
            })
        except Exception as exc:
            _write_json({
                "id": req_id,
                "type": "error",
                "code": "tts_proto",
                "error": f"{type(exc).__name__}: {exc}",
            })


if __name__ == "__main__":
    main()
