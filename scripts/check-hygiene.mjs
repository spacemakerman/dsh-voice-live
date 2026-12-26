#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency repository hygiene check for public GitHub readiness.
 * Fails on personal paths, suspected API keys, or forbidden local files.
 *
 * Opt-out for an intentional negative test regex line: append "// hygiene-ignore".
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const IGNORED_PATH_PREFIXES = [
  'docs/archive/',
  '.git/',
  'node_modules/',
];

const IGNORED_FILES = new Set([
  'scripts/check-hygiene.mjs',
]);

const FORBIDDEN_FILE_PATTERNS = [
  /(?:^|\/)\.env(?:\..+)?$/i,
  /(?:^|\/)\.credentials\.yaml$/i,
  /(?:^|\/)voice-(?:mode|live)-settings\.json$/i,
  /(?:^|\/)HANDOFF\.local\.md$/i,
  /\.bak(?:[-_.].*)?$/i,
  /(?:^|\/)call-[^/]+\.md$/i,
];

const CONTENT_RULES = [
  { name: 'personal-windows-user-path', re: /[A-Za-z]:[\\/]+Users[\\/]+andry\b/i },
  { name: 'personal-macos-user-path', re: /\/Users\/yanki\b/i },
  { name: 'hardcoded-anaconda-path', re: /C:[\\/]+ProgramData[\\/]+anaconda3[\\/]+python\.exe/i },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'openai-or-cartesia-key', re: /\bsk(?:_live|_car|-proj)?-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'bearer-secret-literal', re: /x-goog-api-key['"]?\s*[:=]\s*['"](?!<|\$|process\.env)[A-Za-z0-9_-]{20,}['"]/i },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'private-key-block', re: /BEGIN [A-Z ]+PRIVATE KEY/ },
  { name: 'jwt-literal', re: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b/ },
];

function listFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    return out.split('\0').filter(Boolean);
  } catch {
    const acc = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(ROOT, full).split(path.sep).join('/');
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '__pycache__') continue;
          walk(full);
        } else {
          acc.push(rel);
        }
      }
    };
    walk(ROOT);
    return acc;
  }
}

function isBinaryFile(buf) {
  return buf.includes(0);
}

function main() {
  const files = listFiles();
  const issues = [];

  for (const rawRel of files) {
    const rel = rawRel.split(path.sep).join('/');
    if (IGNORED_PATH_PREFIXES.some((p) => rel.startsWith(p))) continue;
    if (IGNORED_FILES.has(rel)) continue;

    for (const pat of FORBIDDEN_FILE_PATTERNS) {
      if (pat.test(rel) && !rel.endsWith('.env.example')) {
        issues.push(`${rel}: forbidden local/secret file`);
      }
    }

    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    const buf = fs.readFileSync(full);
    if (isBinaryFile(buf)) continue;

    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.includes('hygiene-ignore')) continue;
      for (const rule of CONTENT_RULES) {
        if (rule.re.test(line)) {
          issues.push(`${rel}:${i + 1}: [${rule.name}] ${line.trim().slice(0, 120)}`);
        }
      }
    }
  }

  if (issues.length) {
    console.error(`[check:hygiene] Found ${issues.length} issue(s):`);
    for (const issue of issues) console.error('  - ' + issue);
    process.exit(1);
  }
  console.log(`[check:hygiene] ok (${files.length} files scanned)`);
}

main();
