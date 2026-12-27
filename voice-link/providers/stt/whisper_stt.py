#!/usr/bin/env python3
"""
Local Faster-Whisper STT worker for dsh-voice-live (voice-link).

Protocol: newline-delimited JSON on stdin/stdout.
Inbound:
  {"type": "audio", "b64": "<pcm16le 16kHz mono base64>"}
  {"type": "commit"}
  {"type": "stop"}

Outbound:
  {"type": "status", "state": "loading"|"ready"|"transcribing", ...}
  {"type": "ready", "model": "<name>", "device": "<cuda|cpu>", "compute_type": "<type>"}
  {"type": "committed", "text": "<transcript>"}
  {"type": "error", "code": "<stt_auth|stt_net|stt_proto>", "message": "<text>"}
"""

import argparse
import base64
import glob
import json
import math
import os
import re
import site
import sys
import warnings
from collections import deque

warnings.filterwarnings("ignore")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")

_DLL_DIR_HANDLES = []


def _register_nvidia_dll_dirs():
    """Add pip-installed nvidia/*/bin directories so ctranslate2 finds cublas/cudnn on Windows."""
    if os.name != "nt":
        return
    roots = []
    for p in list(sys.path):
        if p and "site-packages" in p and p not in roots:
            roots.append(p)
    try:
        user_sp = site.getusersitepackages()
        if user_sp and user_sp not in roots:
            roots.append(user_sp)
    except Exception:
        pass
    try:
        for sp in site.getsitepackages():
            if sp and sp not in roots:
                roots.append(sp)
    except Exception:
        pass

    found = []
    for root in roots:
        for d in glob.glob(os.path.join(root, "nvidia", "*", "bin")):
            if os.path.isdir(d) and d not in found:
                found.append(d)
    if not found:
        return
    current_path = os.environ.get("PATH", "")
    path_parts = [p for p in current_path.split(os.pathsep) if p]
    for d in reversed(found):
        if d not in path_parts:
            path_parts.insert(0, d)
        if hasattr(os, "add_dll_directory"):
            try:
                _DLL_DIR_HANDLES.append(os.add_dll_directory(d))
            except Exception:
                pass
    os.environ["PATH"] = os.pathsep.join(path_parts)


_register_nvidia_dll_dirs()

SAMPLE_RATE = 16000
BYTES_PER_SAMPLE = 2
BYTES_PER_SECOND = SAMPLE_RATE * BYTES_PER_SAMPLE

HALLUCINATION_PHRASES = {
    "субтитры добавил dimatorzok",
    "субтитры сделал dimatorzok",
    "субтитры создавал dimatorzok",
    "субтитры создал dimatorzok",
    "субтитры делал dimatorzok",
    "субтитры подготовил dimatorzok",
    "редактор субтитров",
    "продолжение следует",
    "спасибо за просмотр",
    "подписывайтесь на канал",
    "thank you for watching",
    "thanks for watching",
    "you",
    "...",
}

HALLUCINATION_PATTERNS = (
    re.compile(r"\bdimatorzok\b", re.IGNORECASE),
    re.compile(r"^\s*субтитры\s+(?:добавил[аи]?|сделал[аи]?|создавал[аи]?|создал[аи]?|делал[аи]?|подготовил[аи]?|перев[её]л[аи]?)\b", re.IGNORECASE),
    re.compile(r"^\s*редактор\s+субтитров\b", re.IGNORECASE),
    re.compile(r"^\s*(?:подписывайтесь|подпишись)\s+на\s+(?:мой\s+)?канал\b", re.IGNORECASE),
    re.compile(r"^\s*спасибо\s+за\s+(?:просмотр|субтитры)\b", re.IGNORECASE),
    re.compile(r"^\s*продолжение\s+следует\s*$", re.IGNORECASE),
    re.compile(r"^\s*thanks?\s+(?:you\s+)?for\s+watching\b", re.IGNORECASE),
    re.compile(r"^\s*subtitles\s+by\b", re.IGNORECASE),
)


def is_hallucination(text):
    if not text:
        return True
    norm = str(text).lower().strip(" .!?,;:-—…")
    if not norm or norm in HALLUCINATION_PHRASES:
        return True
    return any(p.search(norm) for p in HALLUCINATION_PATTERNS)


def emit(obj):
    # ensure_ascii=True guarantees pure-ASCII JSON lines so Cyrillic can never
    # be corrupted by Windows cp1251 stdout codepages; Node JSON.parse restores UTF-8.
    sys.stdout.write(json.dumps(obj, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def normalize_lang(raw):
    if not raw:
        return None
    s = str(raw).strip().lower()
    if not s or s == "auto":
        return None
    return s.split("-")[0]


class SileroVadDetector:
    """Pure ONNX Runtime Silero VAD detector (16 kHz, 512-sample window + 64-sample context)."""

    WINDOW = 512
    CONTEXT = 64

    def __init__(self, threshold=0.5):
        import numpy as np
        import onnxruntime as ort
        import silero_vad

        self._np = np
        self.threshold = float(threshold)
        model_path = os.path.join(os.path.dirname(silero_vad.__file__), "data", "silero_vad.onnx")
        opts = ort.SessionOptions()
        opts.inter_op_num_threads = 1
        opts.intra_op_num_threads = 1
        self._sess = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
        self._sr = np.array(SAMPLE_RATE, dtype=np.int64)
        self.reset()

    def reset(self):
        np = self._np
        self._state = np.zeros((2, 1, 128), dtype=np.float32)
        self._context = np.zeros((1, self.CONTEXT), dtype=np.float32)
        self._pending = np.zeros(0, dtype=np.float32)

    def is_speech(self, pcm_bytes):
        np = self._np
        usable = len(pcm_bytes) - (len(pcm_bytes) % 2)
        if usable < 2:
            return False
        samples = np.frombuffer(pcm_bytes[:usable], dtype=np.int16).astype(np.float32) / 32768.0
        if self._pending.size:
            samples = np.concatenate([self._pending, samples])
        max_prob = 0.0
        idx = 0
        while idx + self.WINDOW <= samples.size:
            chunk = samples[idx:idx + self.WINDOW].reshape(1, self.WINDOW)
            inp = np.concatenate([self._context, chunk], axis=1)
            out, self._state = self._sess.run(None, {"input": inp, "state": self._state, "sr": self._sr})
            self._context = inp[:, -self.CONTEXT:]
            prob = float(out[0][0])
            if prob > max_prob:
                max_prob = prob
            idx += self.WINDOW
        self._pending = samples[idx:]
        return max_prob >= self.threshold


def chunk_rms(pcm_bytes):
    import numpy as np

    if len(pcm_bytes) < 2:
        return 0.0
    usable = len(pcm_bytes) - (len(pcm_bytes) % 2)
    arr = np.frombuffer(pcm_bytes[:usable], dtype=np.int16).astype(np.float32)
    if arr.size == 0:
        return 0.0
    return float(math.sqrt(float(np.mean(arr * arr))) / 32768.0)


def load_model(model_name, device_pref="auto", compute_pref="auto"):
    from faster_whisper import WhisperModel

    candidates = []
    if device_pref == "cuda":
        if compute_pref != "auto":
            candidates.append(("cuda", compute_pref))
        candidates.extend([("cuda", "int8_float16"), ("cuda", "float16"), ("cuda", "int8")])
    elif device_pref == "cpu":
        candidates.append(("cpu", compute_pref if compute_pref != "auto" else "int8"))
    else:
        candidates.extend([
            ("cuda", "int8_float16"),
            ("cuda", "float16"),
            ("cpu", "int8"),
        ])

    last_err = None
    for local_only in (True, False):
        for device, ctype in candidates:
            try:
                model = WhisperModel(
                    model_name,
                    device=device,
                    compute_type=ctype,
                    local_files_only=local_only,
                )
                # Warm up with 0.3s of silence so lazy CUDA DLLs (cublas/cudnn)
                # are verified up front instead of failing on the user's first phrase.
                try:
                    import numpy as np
                    list(model.transcribe(
                        np.zeros(int(SAMPLE_RATE * 0.3), dtype=np.float32),
                        language="ru",
                        beam_size=1,
                        vad_filter=False,
                        without_timestamps=True,
                    )[0])
                except Exception as warmup_err:
                    last_err = warmup_err
                    continue
                return model, device, ctype
            except Exception as err:
                last_err = err
    raise RuntimeError(f"Failed to load Faster-Whisper model '{model_name}': {last_err}")


def transcribe_pcm(model, pcm_bytes, language):
    import numpy as np

    usable = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if usable < int(SAMPLE_RATE * 0.25) * BYTES_PER_SAMPLE:
        return ""
    audio = np.frombuffer(pcm_bytes[:usable], dtype=np.int16).astype(np.float32) / 32768.0
    segments, _info = model.transcribe(
        audio,
        language=language,
        beam_size=1,
        best_of=1,
        temperature=0.0,
        vad_filter=False,
        without_timestamps=True,
        condition_on_previous_text=False,
    )
    text = " ".join((seg.text or "").strip() for seg in segments).strip()
    if not text:
        return ""
    if is_hallucination(text):
        return ""
    return text


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="large-v3")
    parser.add_argument("--language", default="ru")
    parser.add_argument("--device", default="auto")
    parser.add_argument("--compute-type", default="auto")
    parser.add_argument("--silence-ms", type=int, default=850)
    parser.add_argument("--max-utterance-ms", type=int, default=20000)
    parser.add_argument("--vad-engine", choices=("off", "energy", "silero"), default="energy")
    parser.add_argument("--vad-threshold", type=float, default=0.5)
    args = parser.parse_args()

    lang = normalize_lang(args.language)
    emit({"type": "status", "state": "loading", "model": args.model})
    try:
        model, device, compute_type = load_model(args.model, args.device, args.compute_type)
    except Exception as err:
        emit({"type": "error", "code": "stt_proto", "message": str(err)})
        return 1

    active_vad = "energy"
    silero_vad = None
    if args.vad_engine == "off":
        active_vad = "off"
    elif args.vad_engine == "silero":
        try:
            silero_vad = SileroVadDetector(threshold=args.vad_threshold)
            active_vad = "silero"
        except Exception as vad_err:
            emit({"type": "status", "state": "vad_fallback", "message": f"Silero VAD unavailable, using energy VAD: {vad_err}"})
            silero_vad = None
            active_vad = "energy"

    emit({
        "type": "ready",
        "model": args.model,
        "device": device,
        "compute_type": compute_type,
        "language": lang or "auto",
        "vad_engine": active_vad,
    })

    # Pre-roll preserves the first syllables right before VAD triggers.
    pre_roll = deque(maxlen=6)
    speech_buf = bytearray()
    in_speech = False
    silence_ms = 0.0
    speech_ms = 0.0
    noise_floor = 0.004

    def flush_utterance():
        nonlocal speech_buf, in_speech, silence_ms, speech_ms
        if not speech_buf:
            in_speech = False
            silence_ms = 0.0
            speech_ms = 0.0
            return
        pcm = bytes(speech_buf)
        dur_ms = speech_ms
        speech_buf = bytearray()
        in_speech = False
        silence_ms = 0.0
        speech_ms = 0.0
        if dur_ms < 300:
            return
        try:
            emit({"type": "status", "state": "transcribing"})
            text = transcribe_pcm(model, pcm, lang)
            if text:
                emit({"type": "committed", "text": text})
            emit({"type": "status", "state": "ready"})
        except Exception as err:
            emit({"type": "error", "code": "stt_proto", "message": f"Whisper transcribe failed: {err}"})

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        mtype = msg.get("type")
        if mtype == "stop":
            flush_utterance()
            break
        if mtype == "commit":
            flush_utterance()
            continue
        if mtype != "audio":
            continue
        b64 = msg.get("b64") or ""
        if not b64:
            continue
        try:
            pcm = base64.b64decode(b64)
        except Exception:
            continue
        if not pcm:
            continue

        chunk_ms = (len(pcm) / BYTES_PER_SECOND) * 1000.0
        if active_vad == "off":
            in_speech = True
            speech_buf.extend(pcm)
            speech_ms += chunk_ms
            silence_ms = 0.0
            if speech_ms >= args.max_utterance_ms:
                flush_utterance()
            continue
        if silero_vad is not None:
            is_speech = silero_vad.is_speech(pcm)
            rms = 0.0
        else:
            rms = chunk_rms(pcm)
            threshold = max(0.012, min(0.06, noise_floor * 3.0))
            is_speech = rms >= threshold

        if is_speech:
            if not in_speech:
                in_speech = True
                for prev in pre_roll:
                    speech_buf.extend(prev)
                pre_roll.clear()
            speech_buf.extend(pcm)
            speech_ms += chunk_ms
            silence_ms = 0.0
            if speech_ms >= args.max_utterance_ms:
                flush_utterance()
                if silero_vad is not None:
                    silero_vad.reset()
        else:
            if in_speech:
                speech_buf.extend(pcm)
                silence_ms += chunk_ms
                if silence_ms >= args.silence_ms:
                    flush_utterance()
                    if silero_vad is not None:
                        silero_vad.reset()
            else:
                pre_roll.append(pcm)
                if silero_vad is None:
                    noise_floor = noise_floor * 0.92 + rms * 0.08

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
