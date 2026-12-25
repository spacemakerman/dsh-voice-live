#!/usr/bin/env node
'use strict';

/**
 * Deterministic, zero-dependency bundler for dsh-voice-live (Node >= 22).
 *
 * Bundles:
 *   - packages/orchestrator/src/index.js -> packages/orchestrator/plugin.cjs
 *   - packages/client/src/index.js       -> packages/client/lib/client.js
 *
 * During pre-split phases, if src/index.js is absent for a package, falls back
 * to deterministic LF wrapping/checking of the legacy entry file.
 *
 * Usage:
 *   node scripts/build.mjs           # rebuild shipped bundles
 *   node scripts/build.mjs --check   # verify committed bundles are up-to-date
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const CHECK_ONLY = process.argv.includes('--check');

const ORCH_DIR = path.join(ROOT, 'packages/orchestrator');
const ORCH_SRC_ENTRY = path.join(ORCH_DIR, 'src/index.js');
const ORCH_LEGACY_HOST = path.join(ORCH_DIR, 'host.js');
const ORCH_OUT = path.join(ORCH_DIR, 'plugin.cjs');

const CLIENT_DIR = path.join(ROOT, 'packages/client');
const CLIENT_SRC_ENTRY = path.join(CLIENT_DIR, 'src/index.js');
const CLIENT_STYLES_DIR = path.join(CLIENT_DIR, 'src/styles');
const CLIENT_OUT = path.join(CLIENT_DIR, 'lib/client.js');

const CSS_ORDER = ['base.css', 'glow.css', 'dock.css', 'drawer.css', 'sidebar.css'];
const PLUGIN_ID = 'dsh-voice-live';
const VIRTUAL_CSS_ID = 'packages/client/src/styles/bundle.js';

const REQUIRE_RE = /\brequire\(\s*(['"])([^'"]+)\1\s*\)/g;

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function normalizeLf(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function stripCommentsForScan(code) {
  // Strip block and line comments without disturbing strings enough to hide require().
  // Keep string contents intact; good enough for static local require('./...') scanning.
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      out += ch;
      i += 1;
      while (i < n) {
        out += code[i];
        if (code[i] === '\\' && i + 1 < n) {
          i += 1;
          out += code[i];
        } else if (code[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && code[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function resolveLocalModule(fromFile, specifier, virtualModules = {}) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    base + '.js',
    path.join(base, 'index.js'),
  ];
  for (const cand of candidates) {
    const id = toPosix(path.relative(ROOT, cand));
    if (Object.prototype.hasOwnProperty.call(virtualModules, id)) {
      return cand;
    }
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  throw new Error(`Cannot resolve local module "${specifier}" from ${toPosix(path.relative(ROOT, fromFile))}`);
}

function collectGraph(entryFile, { isBrowser = false, virtualModules = {} } = {}) {
  const modules = new Map(); // id -> { code, deps: { spec: targetId } }
  const visiting = new Set();

  function visit(absFile) {
    const id = toPosix(path.relative(ROOT, absFile));
    if (modules.has(id) || visiting.has(id)) return id;
    visiting.add(id);

    let raw;
    if (Object.prototype.hasOwnProperty.call(virtualModules, id)) {
      raw = virtualModules[id];
    } else {
      raw = normalizeLf(fs.readFileSync(absFile, 'utf8'));
    }

    const scanned = stripCommentsForScan(raw);
    const deps = {};
    REQUIRE_RE.lastIndex = 0;
    let m;
    while ((m = REQUIRE_RE.exec(scanned)) !== null) {
      const spec = m[2];
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const targetAbs = resolveLocalModule(absFile, spec, virtualModules);
        const targetId = toPosix(path.relative(ROOT, targetAbs));
        deps[spec] = targetId;
        visit(targetAbs);
      } else if (isBrowser && spec !== 'react') {
        throw new Error(
          `Disallowed browser dependency "${spec}" in ${id} (only local modules and "react" are allowed)`
        );
      }
    }

    modules.set(id, { code: raw, deps });
    visiting.delete(id);
    return id;
  }

  const entryId = visit(entryFile);
  const sortedIds = Array.from(modules.keys()).sort();
  return { entryId, sortedIds, modules };
}

function emitModuleMap(graph) {
  const parts = [];
  for (const id of graph.sortedIds) {
    const mod = graph.modules.get(id);
    const depsJson = JSON.stringify(mod.deps);
    const indented = mod.code.replace(/\n$/, '');
    parts.push(
      `  ${JSON.stringify(id)}: {\n` +
      `    deps: ${depsJson},\n` +
      `    fn: function (module, exports, require, __dirname) {\n` +
      `${indented}\n` +
      `    }\n` +
      `  }`
    );
  }
  return `{\n${parts.join(',\n')}\n}`;
}

function buildCssBundle() {
  if (!fs.existsSync(CLIENT_STYLES_DIR)) return '';
  const diskFiles = fs.readdirSync(CLIENT_STYLES_DIR).filter((f) => f.endsWith('.css'));
  const ordered = [
    ...CSS_ORDER.filter((f) => diskFiles.includes(f)),
    ...diskFiles.filter((f) => !CSS_ORDER.includes(f)).sort(),
  ];
  const chunks = [];
  for (const fname of ordered) {
    const css = normalizeLf(fs.readFileSync(path.join(CLIENT_STYLES_DIR, fname), 'utf8')).trim();
    if (css) chunks.push(`/* ${fname} */\n${css}`);
  }
  return chunks.join('\n\n');
}

function buildOrchestrator() {
  if (fs.existsSync(ORCH_SRC_ENTRY)) {
    const graph = collectGraph(ORCH_SRC_ENTRY, { isBrowser: false });
    const mapCode = emitModuleMap(graph);
    const pkgDirJson = JSON.stringify(''); // outer __dirname is passed at runtime
    void pkgDirJson;
    return [
      "'use strict';",
      '/* GENERATED FILE — DO NOT EDIT DIRECTLY.',
      ' * Source: packages/orchestrator/src/index.js (+ packages/shared/*)',
      ' * Rebuild: npm run build',
      ' * NOTE: Exports the Cordis plugin OBJECT directly (not a function).',
      ' */',
      'module.exports = (function (__hostRequire, __pkgDir) {',
      `  var __modules = ${mapCode};`,
      '  var __cache = Object.create(null);',
      '  function __dvlRequire(id) {',
      '    if (Object.prototype.hasOwnProperty.call(__cache, id)) return __cache[id].exports;',
      '    var mod = __modules[id];',
      '    if (!mod) return __hostRequire(id);',
      '    var rec = { exports: {} };',
      '    __cache[id] = rec;',
      '    function localRequire(spec) {',
      '      if (Object.prototype.hasOwnProperty.call(mod.deps, spec)) return __dvlRequire(mod.deps[spec]);',
      '      return __hostRequire(spec);',
      '    }',
      '    mod.fn(rec, rec.exports, localRequire, __pkgDir);',
      '    return rec.exports;',
      '  }',
      `  return __dvlRequire(${JSON.stringify(graph.entryId)});`,
      '})(require, __dirname);',
      '',
    ].join('\n');
  }

  // Pre-split legacy fallback: wrap host.js verbatim with LF line endings.
  const hostCode = normalizeLf(fs.readFileSync(ORCH_LEGACY_HOST, 'utf8')).replace(/\n$/, '');
  return [
    "'use strict';",
    '/* deepseek-voice-mode orchestrator — generated static plugin OBJECT.',
    '   Source of truth: host.js (wrapped verbatim below; do not edit this file).',
    '   NOTE: exports the plugin OBJECT directly — a function export would be',
    '   treated as a koishi-style plugin constructor and apply() never runs. */',
    'module.exports = (function () {',
    hostCode,
    '})();',
    '',
  ].join('\n');
}

function buildClient() {
  if (fs.existsSync(CLIENT_SRC_ENTRY)) {
    const cssText = buildCssBundle();
    const virtualModules = {
      [VIRTUAL_CSS_ID]: `'use strict';\nmodule.exports = ${JSON.stringify(cssText)};\n`,
    };
    const graph = collectGraph(CLIENT_SRC_ENTRY, { isBrowser: true, virtualModules });
    const mapCode = emitModuleMap(graph);
    return [
      '/* GENERATED FILE — DO NOT EDIT DIRECTLY.',
      ' * Source: packages/client/src/index.js (+ packages/client/src/styles/*.css + packages/shared/*)',
      ' * Rebuild: npm run build',
      ' */',
      'window.__ModuleLoader__.load({',
      `  id: ${JSON.stringify(PLUGIN_ID)},`,
      '  factory: function (__hostRequire) {',
      `    var __modules = ${mapCode};`,
      '    var __cache = Object.create(null);',
      '    function __dvlRequire(id) {',
      '      if (Object.prototype.hasOwnProperty.call(__cache, id)) return __cache[id].exports;',
      '      var mod = __modules[id];',
      '      if (!mod) return __hostRequire(id);',
      '      var rec = { exports: {} };',
      '      __cache[id] = rec;',
      '      function localRequire(spec) {',
      '        if (Object.prototype.hasOwnProperty.call(mod.deps, spec)) return __dvlRequire(mod.deps[spec]);',
      '        return __hostRequire(spec);',
      '      }',
      '      mod.fn(rec, rec.exports, localRequire, "");',
      '      return rec.exports;',
      '    }',
      `    return __dvlRequire(${JSON.stringify(graph.entryId)});`,
      '  }',
      '});',
      '',
    ].join('\n');
  }

  return normalizeLf(fs.readFileSync(CLIENT_OUT, 'utf8'));
}

function writeOrCheck(outPath, nextContent) {
  const rel = toPosix(path.relative(ROOT, outPath));
  const current = fs.existsSync(outPath) ? normalizeLf(fs.readFileSync(outPath, 'utf8')) : '';
  if (CHECK_ONLY) {
    if (current !== nextContent) {
      console.error(`[build:check] STALE bundle: ${rel} — run "npm run build"`);
      return false;
    }
    console.log(`[build:check] ok: ${rel}`);
    return true;
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, nextContent, 'utf8');
  console.log(`[build] wrote: ${rel} (${Buffer.byteLength(nextContent, 'utf8')} bytes)`);
  return true;
}

function main() {
  const orch = buildOrchestrator();
  const client = buildClient();
  const ok1 = writeOrCheck(ORCH_OUT, orch);
  const ok2 = writeOrCheck(CLIENT_OUT, client);
  if (!ok1 || !ok2) process.exit(1);
}

main();
