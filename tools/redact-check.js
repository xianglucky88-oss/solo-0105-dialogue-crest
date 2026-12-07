// Self-checks for the public-redaction solver.
//
//   node tools/redact-check.js
//
// Includes an independent naive brute-force reference on a tiny instance that
// does not share the optimizer's search code, plus merge/partition semantics,
// conflict/keep handling, pause/CLI behavior and replacement-source independence.
// Exit code 0 only when every check passes.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { normalizeMarks } from '../redaction/marks.js';
import { writeWavBuffer, readWavBuffer, pcm16Code } from '../redaction/wav.js';
import { solveRedaction, buildCores, enumeratePartitions, attachDomains, mergeDeleteSegments } from '../redaction/engine.js';
import { makeDemoBundle } from './make-demo-fixture.js';
import { makeTinyTask, tinyMarks, naiveReference, TINY_RATE } from './redact-fixtures.js';

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`通过 ${name}`); }
  catch (e) { failures.push({ name, error: e }); console.error(`失败 ${name}: ${e?.stack || e}`); }
}

await test('tiny instance matches independent brute-force lex optimum', async () => {
  const task = makeTinyTask();
  const marksObj = tinyMarks();
  const ref = naiveReference(task, marksObj);
  assert.ok(Number.isFinite(ref.C), `reference found no solution: ${JSON.stringify(ref.cellLog?.slice(-5))}`);
  const m = normalizeMarks(marksObj, TINY_RATE, { knownBedFrames: task.M });
  const result = await solveRedaction({ original: task.original, bed: task.bed, marks: m, configBudget: 200000, timeBudgetMs: 60000 });
  assert.equal(result.verification.allPass, true, JSON.stringify(result.verification.failures));
  assert.equal(result.report.objective.exhaustive, true, 'tiny search must be exhaustive');
  assert.equal(result.report.objective.coverageFrames, ref.C,
    `coverage engine=${result.report.objective.coverageFrames} ref=${ref.C}`);
  assert.ok(Math.abs(result.report.objective.targetDistanceDb - ref.dist) < 0.02,
    `dist engine=${result.report.objective.targetDistanceDb} ref=${ref.dist} (ref g=${ref.gDb},x=${ref.x},y=${ref.y})`);
  assert.equal(result.readback.frames, task.N);
  assert.equal(result.wavBuffer.byteLength, 44 + task.N * 4);
  const reread = readWavBuffer(result.wavBuffer, 'reread');
  assert.deepEqual(reread.codes, result.readback.codes);
});

await test('overlapping and adjacent delete segments merge (half-open)', () => {
  const marks = normalizeMarks({
    rate: 16000,
    deleteIntervals: [{ start: 100, end: 200 }, { start: 150, end: 300 }, { start: 300, end: 400 }, { start: 500, end: 600 }],
    transition: { leftMaxFrames: 10, rightMaxFrames: 10 },
  }, 16000);
  const merged = mergeDeleteSegments(marks.deletes);
  assert.deepEqual(merged.map((d) => [d.start, d.end]), [[100, 400], [500, 600]]);
  const N = 1000;
  const { cores } = buildCores(marks, N);
  assert.deepEqual(cores.map((c) => [c.start, c.end]), [[100, 400], [500, 600]]);
});

await test('must-keep island splits cores and blocks merge partitions', () => {
  const marks = normalizeMarks({
    rate: 8000,
    deleteIntervals: [{ start: 100, end: 300 }, { start: 320, end: 520 }],
    mustKeepFrames: [{ start: 305, end: 315 }],
    transition: { leftMaxFrames: 20, rightMaxFrames: 20 },
  }, 8000);
  const N = 800;
  const { cores } = buildCores(marks, N);
  assert.ok(cores.length >= 2);
  const parts = enumeratePartitions(cores, marks.keeps);
  for (const p of parts) {
    for (const g of p) {
      for (const c of g.cores) {
        for (const k of marks.keeps) assert.ok(!(c.start < k.end && c.end > k.start), 'merged group covers a keep');
      }
    }
    attachDomains(p, marks.keeps, N);
    for (const g of p) {
      assert.ok(g._xMax >= 0 && g._yMax >= 0);
      assert.ok(g.cs - g._xMax >= 0 && g.ce + g._yMax <= N);
    }
  }
});

await test('keep-island transition conflict in quiet margin yields valid delivery', async () => {
  const task = makeTinyTask();
  // Two short deletes in the quiet opening margin with a must-keep island in
  // the narrow gap; facing transitions are clamped by the keep and caps.
  const marksObj = tinyMarks({
    deleteIntervals: [{ start: 20, end: 50 }, { start: 70, end: 110 }],
    mustKeepFrames: [{ start: 55, end: 65 }],
    transition: { leftMaxFrames: 8, rightMaxFrames: 8 },
    junctionMaxDeltaCodes: 800,
  });
  const m = normalizeMarks(marksObj, TINY_RATE, { knownBedFrames: task.M });
  const result = await solveRedaction({ original: task.original, bed: task.bed, marks: m, configBudget: 400000, timeBudgetMs: 90000 });
  assert.equal(result.verification.allPass, true, JSON.stringify(result.verification.failures));
  assert.equal(result.verification.checks.keeps.pass, true);
  // The keep island frames [55,65) survive byte-exact at the common gain.
  for (let f = 55; f < 65; f++) {
    for (let c = 0; c < 2; c++) {
      const want = pcm16Code(task.original.samples[f * 2 + c] * result.report.commonGain.scale);
      assert.equal(result.readback.codes[f * 2 + c], want);
    }
  }
});

await test('impossible target range pauses delivery (throws pause)', async () => {
  const task = makeTinyTask();
  const marksObj = tinyMarks({
    commonGainDb: [-12],
    target: { lowDb: -6, highDb: -4 },
  });
  const m = normalizeMarks(marksObj, TINY_RATE, { knownBedFrames: task.M });
  await assert.rejects(
    () => solveRedaction({ original: task.original, bed: task.bed, marks: m, configBudget: 50000 }),
    (e) => e.pause === true,
  );
});

await test('replacement segments are identical when only deleted source changes', async () => {
  const a = makeTinyTask();
  const b = makeTinyTask();
  for (let f = 300; f < 420; f++) {
    b.origRaw[f * 2] = Math.max(-1, Math.min(1, b.origRaw[f * 2] + 0.37 * Math.sin(f * 1.7)));
    b.origRaw[f * 2 + 1] = Math.max(-1, Math.min(1, b.origRaw[f * 2 + 1] - 0.31 * Math.cos(f * 1.3)));
  }
  const ob = b.rebuildFromRaw(b.origRaw, b.N);
  const marksObj = tinyMarks();
  const m1 = normalizeMarks(marksObj, TINY_RATE, { knownBedFrames: a.M });
  const m2 = normalizeMarks(marksObj, TINY_RATE, { knownBedFrames: b.M });
  const r1 = await solveRedaction({ original: a.original, bed: a.bed, marks: m1, configBudget: 200000 });
  const r2 = await solveRedaction({ original: ob, bed: b.bed, marks: m2, configBudget: 200000 });
  assert.equal(r1.verification.allPass, true);
  assert.equal(r2.verification.allPass, true);
  assert.ok(Buffer.from(r1.wavBuffer).equals(Buffer.from(r2.wavBuffer)),
    '公开件替换段不得随被删源码变化：两次交件 WAV 必须逐字节相同');
});

await test('CLI end-to-end on generated demo bundle writes passing artifacts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'redact-cli-'));
  try {
    const bundle = makeDemoBundle(dir);
    const outWav = join(dir, 'out', 'deliverable.wav');
    const outReport = join(dir, 'out', 'report.json');
    const outVerify = join(dir, 'out', 'verification.json');
    const cli = join(process.cwd(), 'tools', 'redact.js');
    const run = spawnSync(process.execPath, [cli, '--bundle', dir, '--out', outWav, '--report', outReport, '--verify', outVerify], { encoding: 'utf8' });
    assert.equal(run.status, 0, `CLI failed: ${run.stderr || run.stdout}`);
    assert.ok(existsSync(outWav), 'deliverable wav missing');
    const wav = readWavBuffer(readFileSync(outWav).buffer.slice(0), 'cli-out');
    assert.equal(wav.frames, bundle.N, 'deliverable length must equal original');
    assert.equal(wav.rate, 16000);
    assert.equal(wav.channels, 2);
    const verification = JSON.parse(readFileSync(outVerify, 'utf8'));
    assert.equal(verification.allPass, true, JSON.stringify(verification.failures));
    const report = JSON.parse(readFileSync(outReport, 'utf8'));
    assert.equal(report.status, 'delivered');
    assert.equal(report.objective.exhaustive, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('CLI pause path exits 2 and writes PAUSED.json without WAV', () => {
  const dir = mkdtempSync(join(tmpdir(), 'redact-pause-'));
  try {
    const N = 800, M = 1200;
    const oc = new Int16Array(N * 2), bc = new Int16Array(M * 2);
    for (let i = 0; i < oc.length; i++) oc[i] = Math.round(0.05 * 32768 * Math.sin(i * 0.05));
    for (let i = 0; i < bc.length; i++) bc[i] = Math.round(0.05 * 32768 * Math.sin(i * 0.03));
    writeFileSync(join(dir, 'original.wav'), Buffer.from(writeWavBuffer({ rate: TINY_RATE, channels: 2, frames: N, codes: oc })));
    writeFileSync(join(dir, 'bed.wav'), Buffer.from(writeWavBuffer({ rate: TINY_RATE, channels: 2, frames: M, codes: bc })));
    writeFileSync(join(dir, 'marks.json'), JSON.stringify({
      rate: TINY_RATE,
      deleteIntervals: [{ start: 300, end: 420 }],
      transition: { leftMaxFrames: 6, rightMaxFrames: 6 },
      windowFrames: 200, hopFrames: 200, gateFloorDb: -90,
      target: { lowDb: -6, highDb: -4 },
      commonGainDb: [-12],
      replacementGainDb: [0],
      junctionMaxDeltaCodes: 5000,
    }));
    const outWav = join(dir, 'deliverable.wav');
    const cli = join(process.cwd(), 'tools', 'redact.js');
    const run = spawnSync(process.execPath, [cli, '--bundle', dir, '--out', outWav], { encoding: 'utf8' });
    assert.equal(run.status, 2, `expected pause exit 2, got ${run.status}: ${run.stdout} ${run.stderr}`);
    assert.ok(existsSync(join(dir, 'PAUSED.json')), 'PAUSED.json missing');
    assert.ok(!existsSync(outWav), 'no deliverable WAV may be written on pause');
    const paused = JSON.parse(readFileSync(join(dir, 'PAUSED.json'), 'utf8'));
    assert.equal(paused.status, 'paused');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} 项检查通过，${failures.length} 项失败。`);
if (failures.length) {
  for (const f of failures) console.error(' -', f.name, f.error?.message);
  process.exit(1);
}
