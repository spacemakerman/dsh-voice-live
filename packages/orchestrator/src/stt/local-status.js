'use strict';

var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');
var cp = require('node:child_process');
var { TIMING, WHISPER_MODEL_SIZES, ENV_KEYS } = require('../../../shared/defaults.js');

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

function candidatePythonExecutables() {
  var candidates = [];
  if (typeof process !== 'undefined' && process.env && process.env[ENV_KEYS.WHISPER_PYTHON]) {
    candidates.push(String(process.env[ENV_KEYS.WHISPER_PYTHON]));
  }
  var venvWin = path.join(os.homedir(), '.dsh', 'whisper-venv', 'Scripts', 'python.exe');
  var venvPosix = path.join(os.homedir(), '.dsh', 'whisper-venv', 'bin', 'python');
  if (fs.existsSync(venvWin)) candidates.push(venvWin);
  if (fs.existsSync(venvPosix)) candidates.push(venvPosix);
  candidates.push('python', 'python3');
  return candidates;
}

function probePythonAsync(execFileFn, py, probeCode) {
  return new Promise(function (resolve) {
    try {
      execFileFn(py, ['-c', probeCode], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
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
    cudaAvailable: false,
    models: models,
    installCommand: 'pip install faster-whisper',
  };
  var candidates = (deps && deps.candidates) || candidatePythonExecutables();
  var execFileFn = (deps && deps.execFile) || cp.execFile;
  var probeCode =
    'import importlib.util, json; ' +
    'fw = importlib.util.find_spec("faster_whisper") is not None; ' +
    'cuda = False; ' +
    'exec("try:\\n import ctranslate2\\n cuda = bool(ctranslate2.get_supported_compute_types(\'cuda\'))\\nexcept Exception:\\n pass") if fw else None; ' +
    'print(json.dumps({"fw": fw, "cuda": cuda}))';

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
          result.cudaAvailable = !!parsed.cuda;
        } catch (_) { /* ignore */ }
        if (result.fasterWhisperInstalled) {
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
  candidatePythonExecutables: candidatePythonExecutables,
  detectLocalSttStatus: detectLocalSttStatus,
};
