#!/usr/bin/env node
// Public-redaction delivery CLI.
//
// Examples:
//   node tools/redact.js --bundle examples/synthetic-task
//   node tools/redact.js --original original.wav --bed bed.wav --marks marks.json \
//        --out /workspace/deliverable.wav --report /workspace/report.json
//   node tools/redact.js --demo [dir]
//
// With no arguments it auto-discovers a task bundle under common locations and
// writes /workspace/deliverable.wav + /workspace/report.json +
// /workspace/verification.json. A non-qualifying package exits with code 2 and
// writes PAUSED.json without producing a deliverable.

import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, readdirSync, renameSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { normalizeMarks } from '../redaction/marks.js';
import { loadWavFile, writeWavFile } from '../redaction/wav.js';
import { solveRedaction } from '../redaction/engine.js';
import { makeDemoBundle } from './make-demo-fixture.js';

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--demo') { opts.demo = true; if (argv[i + 1] && !argv[i + 1].startsWith('--')) opts.demoDir = argv[++i]; continue; }
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { opts[key] = next; i++; }
      else opts[key] = true;
    } else opts._.push(a);
  }
  return opts;
}

const MARK_CANDIDATES = ['marks.json', 'edit-marks.json', 'edit_marks.json', 'editMarks.json', 'edits.json', 'markers.json', 'edit.json', 'marks', 'task-marks.json'];
const ORIG_CANDIDATES = ['original.wav', 'source.wav', 'recording.wav', 'input.wav', 'original-recording.wav', 'program.wav', '原录音.wav', '原始录音.wav'];
const BED_CANDIDATES = ['bed.wav', 'license-bed.wav', 'licensed-bed.wav', 'bed-audio.wav', 'background.wav', '底声.wav', '许可底声.wav'];
const BUNDLE_DIRS = ['/workspace/input', '/workspace/task', '/workspace/bundle', '/workspace/data', '/workspace', '/data', '/task', '/tmp/task'];

function isMarksObject(obj) {
  return obj && typeof obj === 'object' && (
    obj.deleteIntervals || obj.mustDelete || obj.mustDeleteIntervals || obj.deletes || obj.delete || obj.redact
    || obj['必删区间'] || (obj.marks && isMarksObject(obj.marks)));
}

function findMarksFile(dir) {
  for (const name of MARK_CANDIDATES) {
    const p = join(dir, name);
    if (existsSync(p) && statSync(p).isFile()) {
      try { if (isMarksObject(JSON.parse(readFileSync(p, 'utf8')))) return p; } catch { /* keep looking */ }
    }
  }
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    if (!/\.json$/i.test(name)) continue;
    const p = join(dir, name);
    try { if (isMarksObject(JSON.parse(readFileSync(p, 'utf8')))) return p; } catch { /* ignore */ }
  }
  return null;
}

function findWav(dir, candidates, exclude) {
  const isArtifact = (name) => /^(deliverable|delivery|output|redacted|public)[-_]?.*\.wav$/i.test(name) || /\.out\.wav$/i.test(name);
  for (const name of candidates) {
    const p = join(dir, name);
    if (existsSync(p) && statSync(p).isFile() && p !== exclude) return p;
  }
  if (!existsSync(dir)) return null;
  const wavs = readdirSync(dir).filter((n) => /\.wav$/i.test(n) && !isArtifact(n)).map((n) => join(dir, n));
  for (const p of wavs) if (p !== exclude) return p;
  return null;
}

function discoverBundle(startDir) {
  const roots = startDir ? [resolve(startDir)] : BUNDLE_DIRS.filter((d) => existsSync(d));
  for (const dir of roots) {
    if (!existsSync(dir)) continue;
    // A single bundle manifest may point at the files.
    for (const manifestName of ['task.json', 'bundle.json', 'package-task.json']) {
      const mp = join(dir, manifestName);
      if (existsSync(mp)) {
        try {
          const man = JSON.parse(readFileSync(mp, 'utf8'));
          const base = dir;
          const original = man.original && resolve(base, man.original);
          const bed = man.bed && resolve(base, man.bed);
          const marks = man.marks && resolve(base, man.marks);
          if (original && bed && marks && existsSync(original) && existsSync(bed) && existsSync(marks)) {
            return { dir, original, bed, marks };
          }
        } catch { /* fall through */ }
      }
    }
    const marks = findMarksFile(dir);
    if (!marks) continue;
    const original = findWav(dir, ORIG_CANDIDATES, null);
    const bed = findWav(dir, BED_CANDIDATES, original);
    if (original && bed) return { dir, original, bed, marks };
    // Marks may sit in a subfolder while wavs sit in the root.
    const marksDir = dirname(marks);
    if (marksDir !== dir) {
      const original2 = findWav(marksDir, ORIG_CANDIDATES, null);
      const bed2 = findWav(marksDir, BED_CANDIDATES, original2);
      if (original2 && bed2) return { dir: marksDir, original: original2, bed: bed2, marks };
    }
  }
  return null;
}

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`用法: node tools/redact.js [--bundle DIR] [--original W --bed W --marks JSON] [--out WAV] [--report JSON] [--verify JSON] [--demo [DIR]]`);
    return 0;
  }

  let originalPath = opts.original ? resolve(opts.original) : null;
  let bedPath = opts.bed ? resolve(opts.bed) : null;
  let marksPath = opts.marks ? resolve(opts.marks) : null;
  let bundleDir = opts.bundle ? resolve(opts.bundle) : (opts._[0] ? resolve(opts._[0]) : null);
  let demoInfo = null;

  if (opts.demo) {
    const dir = resolve(opts.demoDir || bundleDir || 'examples/synthetic-task');
    demoInfo = makeDemoBundle(dir);
    bundleDir = dir;
    originalPath = join(dir, 'original.wav');
    bedPath = join(dir, 'bed.wav');
    marksPath = join(dir, 'marks.json');
  } else if (!originalPath || !bedPath || !marksPath) {
    const found = discoverBundle(bundleDir);
    if (!found) {
      console.error('未找到完整任务包：需要 original.wav、bed.wav 与 marks.json（可用 --bundle 指定目录，或用 --demo 生成合成样例）。');
      return 1;
    }
    bundleDir = found.dir;
    originalPath ||= found.original;
    bedPath ||= found.bed;
    marksPath ||= found.marks;
    console.log(`发现任务包目录：${bundleDir}`);
  }

  const outPath = opts.out ? resolve(opts.out) : join(bundleDir || process.cwd(), 'out', 'deliverable.wav');
  const reportPath = opts.report ? resolve(opts.report) : join(dirname(outPath), 'report.json');
  const verifyPath = opts.verify ? resolve(opts.verify) : join(dirname(outPath), 'verification.json');
  const pausedPath = join(dirname(reportPath), 'PAUSED.json');

  console.log(`原录音：${originalPath}`);
  console.log(`许可底声：${bedPath}`);
  console.log(`编辑标记：${marksPath}`);

  const original = loadWavFile(originalPath);
  const bed = loadWavFile(bedPath);
  const marksInput = JSON.parse(readFileSync(marksPath, 'utf8'));
  const marks = normalizeMarks(marksInput, original.rate, { knownBedFrames: bed.frames });
  console.log(`原录音 ${original.rate}Hz ${original.channels}ch ${original.frames} 帧；底声 ${bed.frames} 帧。`);
  console.log(`目标范围 [${marks.targetLowDb}, ${marks.targetHighDb}] dB，中点 ${marks.targetMidDb}；门限 ${marks.gateFloorDb} dB；交界码差上限 ${marks.junctionMaxDeltaCodes ?? '未指定'}。`);

  try {
    const result = await solveRedaction({ original, bed, marks, onLog: (msg) => console.log(`[plan] ${msg}`) });
    writeWavFile(outPath, result.readback);
    if (demoInfo) result.report.demoFixture = true;
    result.report.inputs = {
      original: { path: originalPath, ...result.report.original },
      bed: { path: bedPath, ...result.report.bed },
      marks: { path: marksPath },
    };
    writeJsonAtomic(reportPath, result.report);
    writeJsonAtomic(verifyPath, result.verification);
    // Remove a stale pause marker on successful delivery.
    try { renameSync(pausedPath, `${pausedPath}.done-${process.pid}`); } catch { /* absent */ }
    const o = result.report.objective;
    console.log('──────── 交件完成 ────────');
    console.log(`WAV   : ${outPath}`);
    console.log(`报告  : ${reportPath}`);
    console.log(`核验  : ${verifyPath}`);
    console.log(`共同增益 ${result.report.commonGain.db} dB；纯原声帧 ${o.pureOriginalFrames}/${o.totalFrames}（覆盖 ${o.coverageFrames}）；回读对白 ${o.dialogueDbReadback} dB（距中点 ${o.targetDistanceDb} dB）；几何配置测试 ${o.configurationsTested}（穷举=${o.exhaustive}）。`);
    console.log(`全部硬约束通过：${result.verification.allPass}`);
    return 0;
  } catch (err) {
    console.error(`[暂停交件] ${err.message}`);
    const paused = {
      schema: 'public-redaction-paused/1',
      status: 'paused',
      reason: err.message,
      diagnostics: err.diagnostics || [],
      configsTested: err.configsTested ?? null,
      budgetExhausted: !!err.budgetExhausted,
      inputs: { original: originalPath, bed: bedPath, marks: marksPath },
      at: new Date().toISOString(),
    };
    writeJsonAtomic(pausedPath, paused);
    console.error(`已写入 ${pausedPath}；未生成交件 WAV。`);
    return err.pause ? 2 : 1;
  }
}

main().then((code) => process.exit(code)).catch((err) => { console.error(err); process.exit(1); });
