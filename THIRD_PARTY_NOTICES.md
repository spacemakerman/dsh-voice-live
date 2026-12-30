# Third-Party Notices

## Bundled / Derived Source Code

### deepseek-harness-voice-mode

Portions of the initial wire-framing, WebSocket tunnel primitives, and base
orchestrator scaffolding originated from
[yankihue/deepseek-harness-voice-mode](https://github.com/yankihue/deepseek-harness-voice-mode)
at commit `07f5d45652d5f9ca84c06c79833ae529785208df`, licensed under the MIT License:

```text
MIT License

Copyright (c) 2026 yankihue

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Optional External Python Packages & Models (Not Bundled)

This repository has **zero runtime dependencies** and does **not** bundle any Python packages or ML model weights. Users who opt in to local STT, local VAD, Edge TTS, or Silero TTS install those dependencies separately under their own licenses:

| Package / Model | Upstream | License | Important Notes |
| :--- | :--- | :--- | :--- |
| `faster-whisper` + Whisper weights | `SYSTRAN/faster-whisper` | MIT | Local STT failover; weights downloaded separately on first use |
| `tinyasr` (WASM + INT4 models) | [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr/tree/main) | Apache-2.0 (models trained mainly on YODAS v3 CC BY 3.0; bundled VAD is Silero VAD MIT) | Optional local WASM STT; `.wasm` and `.tzf.gz`/`.onnx.gz` placed separately in `~/.dsh/tinyasr/` |
| `edge-tts` | `rany2/edge-tts` | LGPL-3.0-only AND MIT | Uses an **unofficial** Microsoft Edge Read Aloud endpoint (not official Azure Speech API) |
| `silero-models` (`v4_ru`, `v5_ru`) | `snakers4/silero-models` | **CC BY-NC 4.0** (most standard models; check upstream for MIT exceptions) | **Non-commercial license** for standard `v4_ru`/`v5_ru` models; loaded via `torch.package` (`load_pickle`) |
| `silero-vad` | `snakers4/silero-vad` | MIT | Optional local ONNX voice activity detector |
| `onnxruntime` | `microsoft/onnxruntime` | MIT | Required only if `silero-vad` is enabled |
| `torch` / `omegaconf` | PyTorch / OmegaConf | BSD-3-Clause | Required only if local Silero TTS is enabled |

## Trademarks & Non-Affiliation

`dsh-voice-live` is an independent community plugin and is **not** affiliated with, endorsed by, or sponsored by DeepSeek, Google, Cartesia, Microsoft, OpenAI, or Silero Team. All product names, APIs, and trademarks belong to their respective owners. Users are responsible for complying with the Terms of Service, billing rules, and quotas of any third-party service or model they choose to enable.
