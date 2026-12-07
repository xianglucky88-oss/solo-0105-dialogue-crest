#!/usr/bin/env node
// Long-lived watcher for the real task bundle. Detects an original stereo
// PCM16 WAV + licensed bed WAV + edit-marks JSON in conventional locations or
// anywhere under /workspace (shallow recursive scan), waits for staged files to
// settle, runs the solver with retries, and writes the canonical deliverables:
//   /workspace/deliverable.wav, /workspace/report.json, /workspace/verification.json
//
// The synthetic validation bundle under /workspace/examples is excluded.
// Exit codes: 0 delivered; 2 bundle processed but solver paused (no qualified
// solution); 3 deadline; 4 solver failed after retries; 5 watcher fatal.

import { existsSync, readFileSync, writeFileSync, statSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = '/workspace';
const LOG = join(ROOT, 'bundle-watch.log');
const MARKER = join(ROOT, 'BUNDLE_PROCESSED.json');
const TIMEOUT_MARKER = join(ROOT, 'BUNDLE_WATCH_TIMEOUT.json');
const DEADLINE_MS = Number(process.env.REDACT_WATCH_MS || 8 * 60 * 60 * 1000);
const POLL_MS = 5000;
const MAX_ATTEMPTS = 24;
const RETRY_GAP_MS = 10000;

const DEFAULT_ROOTS = [
  '/workspace/input', '/workspace/task', '/workspace/bundle', '/workspace/data',
  '/workspace/task-bundle', '/workspace/redact-input', '/workspace/fixtures', '/workspace/pkg',
  '/data', '/task', '/tmp/task', '/home/node/task', '/var/tmp/task', '/workspace',
];
const ROOTS = (process.env.REDACT_BUNDLE_DIRS ? process.env.REDACT_BUNDLE_DIRS.split(':') : DEFAULT_ROOTS).map((p) => resolve(p));
const MARK_NAMES = ['marks.json', 'edit-marks.json', 'edit_marks.json', 'editMarks.json', 'edits.json', 'markers.json', 'edit.json', 'task-marks.json'];
const ORIG_NAMES = ['original.wav', 'source.wav', 'recording.wav', 'input.wav', 'original-recording.wav', 'program.wav', '原录音.wav', '原始录音.wav'];
const BED_NAMES = ['bed.wav', 'license-bed.wav', 'licensed-bed.wav', 'bed-audio.wav', 'background.wav', '底声.wav', '许可底声.wav'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'examples', '.cache', '.tmp', 'tmp', 'temp']);

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { writeFileSync(LOG, line + '\n', { flag: 'a' }); } catch { /* ignore */ }
}

function isMarks(obj) {
  return obj && typeof obj === 'object' && (
    obj.deleteIntervals || obj.mustDelete || obj.mustDeleteIntervals || obj.deletes || obj.delete || obj.redact
    || obj['必删区间'] || (obj.marks && isMarks(obj.marks)));
}

function looksLikeMarksFile(p) {
  try { return isMarks(JSON.parse(readFileSync(p, 'utf8'))); } catch { return false; }
}

function findMarksInDir(dir) {
  for (const name of MARK_NAMES) {
    const p = join(dir, name);
    if (existsSync(p) && statSync(p).isFile() && looksLikeMarksFile(p)) return p;
  }
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    if (!/\.json$/i.test(name)) continue;
    const p = join(dir, name);
    if (['report.json', 'verification.json', 'BUNDLE_PROCESSED.json', 'BUNDLE_WATCH_TIMEOUT.json'].includes(name)) continue;
    if (looksLikeMarksFile(p)) return p;
  }
  return null;
}

function isArtifactWav(name) {
  return /^(deliverable|delivery|output|redacted|public)[-_]?.*\.wav$/i.test(name) || /\.out\.wav$/i.test(name);
}

function findWavInDir(dir, names, exclude) {
  for (const name of names) {
    const p = join(dir, name);
    if (existsSync(p) && statSync(p).isFile() && p !== exclude) return p;
  }
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir).filter((n) => /\.wav$/i.test(n) && !isArtifactWav(n))) {
    const p = join(dir, name);
    if (p !== exclude) return p;
  }
  return null;
}

function bundleFromMarks(marksPath) {
  const dir = dirnameOf(marksPath);
  const original = findWavInDir(dir, ORIG_NAMES, null) || findWavInDir(dir, ['original', 'source', 'recording'], null);
  const bed = findWavInDir(dir, BED_NAMES, original);
  if (original && bed) return { dir, original, bed, marks: marksPath, via: 'marks-dir' };
  // Maybe WAVs live in the parent directory.
  const parent = dirnameOf(dir);
  if (parent !== dir) {
    const o2 = findWavInDir(parent, ORIG_NAMES, null);
    const b2 = findWavInDir(parent, BED_NAMES, o2);
    if (o2 && b2) return { dir: parent, original: o2, bed: b2, marks: marksPath, via: 'marks-parent' };
  }
  return null;
}

function dirnameOf(p) { return p.split('/').slice(0, -1).join('/') || '/'; }

// Recursive shallow scan under /workspace for any marks-like JSON whose dir
// (or parent) contains the two WAVs.
function scanRecursive(root, depth) {
  if (depth < 0 || !existsSync(root)) return null;
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return null; }
  for (const ent of entries) {
    const full = join(root, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
      const hit = scanRecursive(full, depth - 1);
      if (hit) return hit;
    } else if (ent.isFile() && /\.json$/i.test(ent.name) && MARK_NAMES.includes(ent.name) === false) {
      // Candidate non-canonical marks name; validate content.
      if (looksLikeMarksFile(full)) {
        const b = bundleFromMarks(full);
        if (b) return b;
      }
    } else if (ent.isFile() && MARK_NAMES.includes(ent.name)) {
      if (looksLikeMarksFile(full)) {
        const b = bundleFromMarks(full);
        if (b) return b;
      }
    }
  }
  return null;
}

function detectBundle() {
  for (const dir of ROOTS) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    for (const mn of ['task.json', 'bundle.json']) {
      const mp = join(dir, mn);
      if (existsSync(mp)) {
        try {
          const man = JSON.parse(readFileSync(mp, 'utf8'));
          const original = man.original && resolve(dir, man.original);
          const bed = man.bed && resolve(dir, man.bed);
          const marks = man.marks && resolve(dir, man.marks);
          if (original && bed && marks && existsSync(original) && existsSync(bed) && existsSync(marks)) {
            return { dir, original, bed, marks, via: mn };
          }
        } catch { /* ignore */ }
      }
    }
    const marks = findMarksInDir(dir);
    if (marks) {
      const b = bundleFromMarks(marks);
      if (b) return b;
    }
  }
  // Catch arbitrary staging layouts anywhere under /workspace (shallow).
  const hit = scanRecursive('/workspace', 4);
  if (hit && !hit.dir.includes('/examples/')) return hit;
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runSolver(bundle) {
  const cli = join(ROOT, 'tools', 'redact.js');
  const args = [cli, '--bundle', bundle.dir, '--out', join(ROOT, 'deliverable.wav'),
    '--report', join(ROOT, 'report.json'), '--verify', join(ROOT, 'verification.json')];
  const run = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  if (run.stdout) log(`solver stdout tail:\n${run.stdout.slice(-3000)}`);
  if (run.stderr) log(`solver stderr tail:\n${run.stderr.slice(-3000)}`);
  return run;
}

async function main() {
  log(`watcher start (detached); roots=${ROOTS.join(',')}; deadline=${DEADLINE_MS}ms`);
  const start = Date.now();
  let lastBeat = 0;
  while (Date.now() - start < DEADLINE_MS) {
    let bundle = null;
    try { bundle = detectBundle(); } catch (e) { log(`detect error: ${e.message}`); }
    if (bundle) {
      log(`bundle detected: ${JSON.stringify(bundle)}`);
      let lastStatus = null;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const run = runSolver(bundle);
        lastStatus = run.status;
        if (run.status === 0) {
          writeFileSync(MARKER, JSON.stringify({ at: new Date().toISOString(), bundle, exitCode: 0, attempts: attempt }, null, 2));
          log(`DELIVERED via watcher after ${attempt} attempt(s); marker ${MARKER}`);
          process.exit(0);
        }
        if (run.status === 2) {
          // Deterministic "no qualified solution" pause; record and stop.
          writeFileSync(MARKER, JSON.stringify({ at: new Date().toISOString(), bundle, exitCode: 2, attempts: attempt, paused: true }, null, 2));
          log(`solver paused (no qualified solution); marker ${MARKER}`);
          process.exit(2);
        }
        log(`solver attempt ${attempt}/${MAX_ATTEMPTS} failed status=${run.status} (likely staged files still copying); retry in ${RETRY_GAP_MS}ms`);
        await sleep(RETRY_GAP_MS);
        try { bundle = detectBundle() || bundle; } catch { /* keep old */ }
      }
      writeFileSync(MARKER, JSON.stringify({ at: new Date().toISOString(), bundle, exitCode: 4, attempts: MAX_ATTEMPTS, lastStatus }, null, 2));
      log(`solver failed after retries; marker ${MARKER}`);
      process.exit(4);
    }
    if (Date.now() - lastBeat > 60000) { lastBeat = Date.now(); log('waiting for real bundle...'); }
    await sleep(POLL_MS);
  }
  writeFileSync(TIMEOUT_MARKER, JSON.stringify({ at: new Date().toISOString(), roots: ROOTS }, null, 2));
  log('watch deadline reached without a real bundle');
  process.exit(3);
}

main().catch((e) => { log(`watcher fatal: ${e?.stack || e}`); process.exit(5); });
