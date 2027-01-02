'use strict';

var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');
var cp = require('node:child_process');
var { TIMING, WHISPER_MODEL_SIZES, TINYASR_MODEL_SIZES, ENV_KEYS } = require('../../../shared/defaults.js');

function findWhisperModelInCache(modelName) {
  try {
    var roots = [];
    if (typeof process !== 'undefined' && process.env) {
      if (process.env.HUGGINGFACE_HUB_CACHE) roots.push(process.env.HUGGINGFACE_HUB_CACHE);
      if (process.env.HF_HUB_CACHE) roots.push(process.env.HF_HUB_CACHE);
      if (process.env.HF_HOME) roots.push(path.join(process.env.HF_HOME, 'hub'));
    }
    roots.push(path.join(os.homedir(), '.cache', 'huggingface', 'hub'));
    var repoDir = 'models--Systran--faster-whisper-' + modelName;
    for (var i = 0; i < roots.length; i++) {
      var snapsDir = path.join(roots[i], repoDir, 'snapshots');
      if (!fs.existsSync(snapsDir)) continue;
      var entries = fs.readdirSync(snapsDir);
      for (var j = 0; j < entries.length; j++) {
        var binPath = path.join(snapsDir, entries[j], 'model.bin');
        if (fs.existsSync(binPath)) return true;
      }
    }
  } catch (_) { /* ignore */ }
  return false;
}

function findSileroModelInCache(modelId) {
  try {
    var name = String(modelId || 'v4_ru').trim() || 'v4_ru';
    var dir = (typeof process !== 'undefined' && process.env && process.env.DSH_SILERO_MODELS_DIR)
      ? String(process.env.DSH_SILERO_MODELS_DIR)
      : path.join(os.homedir(), '.dsh', 'silero-models');
    return fs.existsSync(path.join(dir, name + '.pt'));
  } catch (_) {
    return false;
  }
}

function findTinyAsrStatus(dirOverride) {
  var dir = '';
  try {
    if (dirOverride && String(dirOverride).trim()) dir = String(dirOverride).trim();
    else if (typeof process !== 'undefined' && process.env && process.env[ENV_KEYS.TINYASR_DIR]) {
      dir = String(process.env[ENV_KEYS.TINYASR_DIR]).trim();
    } else {
      dir = path.join(os.homedir(), '.dsh', 'tinyasr');
    }
  } catch (_) { /* ignore */ }
  var wasmVariant = '';
  var vadInstalled = false;
  var models = {};
  var modelNames = Object.keys(TINYASR_MODEL_SIZES);
  if (dir) {
    try {
      var relaxedPath = path.join(dir, 'tinyasr-relaxed.wasm');
      var plainPath = path.join(dir, 'tinyasr.wasm');
      if (fs.existsSync(relaxedPath)) {
        if (typeof WebAssembly === 'object' && typeof WebAssembly.validate === 'function') {
          if (WebAssembly.validate(fs.readFileSync(relaxedPath))) wasmVariant = 'relaxed';
        } else {
          wasmVariant = 'relaxed';
        }
      }
      if (!wasmVariant && fs.existsSync(plainPath)) wasmVariant = 'plain';
      vadInstalled = fs.existsSync(path.join(dir, 'silero_vad.onnx')) || fs.existsSync(path.join(dir, 'silero_vad.onnx.gz'));
    } catch (_) { /* ignore */ }
  }
  var baseReady = !!(wasmVariant && vadInstalled);
  for (var i = 0; i < modelNames.length; i++) {
    var mName = modelNames[i];
    var mFileOk = false;
    if (dir) {
      try {
        mFileOk = fs.existsSync(path.join(dir, mName + '.tzf')) || fs.existsSync(path.join(dir, mName + '.tzf.gz'));
      } catch (_) { /* ignore */ }
    }
    models[mName] = {
      installed: baseReady && mFileOk,
      approxSize: TINYASR_MODEL_SIZES[mName],
    };
  }
  return {
    installed: baseReady,
    dir: dir,
    wasmVariant: wasmVariant,
    vadInstalled: vadInstalled,
    models: models,
  };
}

function resolveExecutableOnPath(name) {
  if (typeof process === 'undefined' || !process.env) return '';
  var pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return '';
  var exts = process.platform === 'win32' ? ['.exe'] : [''];
  var dirs = pathEnv.split(path.delimiter);
  for (var i = 0; i < dirs.length; i++) {
    var dir = String(dirs[i] || '').trim().replace(/^"(.*)"$/, '$1');
    // Skip empty, dot, and relative PATH entries to avoid CWE-427 hijacking.
    if (!dir || dir === '.' || !path.isAbsolute(dir)) continue;
    for (var j = 0; j < exts.length; j++) {
      var full = path.join(dir, name + exts[j]);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch (_) { /* ignore */ }
    }
  }
  return '';
}

function candidatePythonExecutables() {
  var candidates = [];
  if (typeof process !== 'undefined' && process.env && process.env[ENV_KEYS.WHISPER_PYTHON]) {
    var explicit = String(process.env[ENV_KEYS.WHISPER_PYTHON]).trim();
    if (explicit && path.isAbsolute(explicit)) candidates.push(explicit);
  }
  var venvWin = path.join(os.homedir(), '.dsh', 'whisper-venv', 'Scripts', 'python.exe');
  var venvPosix = path.join(os.homedir(), '.dsh', 'whisper-venv', 'bin', 'python');
  if (fs.existsSync(venvWin)) candidates.push(venvWin);
  if (fs.existsSync(venvPosix)) candidates.push(venvPosix);
  var names = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (var i = 0; i < names.length; i++) {
    var resolved = resolveExecutableOnPath(names[i]);
    if (resolved && candidates.indexOf(resolved) < 0) candidates.push(resolved);
  }
  return candidates;
}

function probePythonAsync(execFileFn, py, probeCode) {
  return new Promise(function (resolve) {
    if (!py || typeof py !== 'string' || !path.isAbsolute(py)) { resolve(null); return; }
    try {
      var probeEnv = Object.assign({}, process.env, { KMP_DUPLICATE_LIB_OK: 'TRUE' });
      delete probeEnv.GEMINI_API_KEY;
      delete probeEnv.GOOGLE_API_KEY;
      delete probeEnv.CARTESIA_API_KEY;
      delete probeEnv.OPENAI_API_KEY;
      delete probeEnv.PYTHONPATH;
      delete probeEnv.PYTHONHOME;
      execFileFn(py, ['-c', probeCode], {
        cwd: os.tmpdir(),
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        env: probeEnv,
      }, function (err, stdout) {
        if (err || !stdout) { resolve(null); return; }
        resolve({ py: py, stdout: String(stdout) });
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function detectLocalSttStatus(state, refresh, deps) {
  var now = Date.now();
  if (!refresh && state.sttStatusCache && (now - state.sttStatusCache.ts) < TIMING.STT_STATUS_TTL_MS) {
    return Promise.resolve(state.sttStatusCache.value);
  }
  var models = {};
  var modelNames = Object.keys(WHISPER_MODEL_SIZES);
  for (var i = 0; i < modelNames.length; i++) {
    var name = modelNames[i];
    models[name] = {
      installed: findWhisperModelInCache(name),
      approxSize: WHISPER_MODEL_SIZES[name],
    };
  }
  var result = {
    ok: true,
    pythonFound: false,
    python: '',
    fasterWhisperInstalled: false,
    edgeTtsInstalled: false,
    sileroInstalled: false,
    sileroModelInstalled: findSileroModelInCache('v4_ru'),
    sileroVadInstalled: false,
    cudaAvailable: false,
    models: models,
    tinyasr: findTinyAsrStatus(deps && deps.tinyAsrDir),
    installCommand: 'pip install faster-whisper',
    edgeInstallCommand: 'pip install "edge-tts>=7.3.0"',
    sileroInstallCommand: 'pip install --index-url https://download.pytorch.org/whl/cpu torch omegaconf',
    sileroVadInstallCommand: 'pip install silero-vad onnxruntime',
  };
  var candidates = (deps && deps.candidates) || candidatePythonExecutables();
  var execFileFn = (deps && deps.execFile) || cp.execFile;
  var probeCode = [
    'import sys',
    'sys.path[:] = [p for p in sys.path if p not in ("", ".")]',
    'import importlib.util, json',
    'fw = importlib.util.find_spec("faster_whisper") is not None',
    'et = importlib.util.find_spec("edge_tts") is not None',
    'sl = importlib.util.find_spec("torch") is not None',
    'sv = importlib.util.find_spec("silero_vad") is not None and importlib.util.find_spec("onnxruntime") is not None',
    'cuda = False',
    'if fw:',
    '    try:',
    '        import ctranslate2',
    '        cuda = bool(ctranslate2.get_supported_compute_types("cuda"))',
    '    except Exception:',
    '        pass',
    'print(json.dumps({"fw": fw, "et": et, "sl": sl, "sv": sv, "cuda": cuda}))',
  ].join('\n');

  var idx = 0;
  function tryNext() {
    if (idx >= candidates.length) {
      state.sttStatusCache = { ts: Date.now(), value: result };
      return Promise.resolve(result);
    }
    var py = candidates[idx++];
    if (!py) return tryNext();
    return probePythonAsync(execFileFn, py, probeCode).then(function (probe) {
      if (probe) {
        result.pythonFound = true;
        result.python = probe.py;
        try {
          var parsed = JSON.parse(probe.stdout.trim().split('\n').pop());
          result.fasterWhisperInstalled = !!parsed.fw;
          result.edgeTtsInstalled = !!parsed.et;
          result.sileroInstalled = !!parsed.sl;
          result.sileroVadInstalled = !!parsed.sv;
          result.cudaAvailable = !!parsed.cuda;
        } catch (_) { /* ignore */ }
        if (result.fasterWhisperInstalled && result.edgeTtsInstalled && result.sileroInstalled && result.sileroVadInstalled) {
          state.sttStatusCache = { ts: Date.now(), value: result };
          return result;
        }
      }
      return tryNext();
    });
  }

  return tryNext();
}

module.exports = {
  findWhisperModelInCache: findWhisperModelInCache,
  findSileroModelInCache: findSileroModelInCache,
  findTinyAsrStatus: findTinyAsrStatus,
  candidatePythonExecutables: candidatePythonExecutables,
  detectLocalSttStatus: detectLocalSttStatus,
};
