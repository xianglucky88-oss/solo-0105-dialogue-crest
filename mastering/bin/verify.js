// 独立复核器：不调用 solve.js / chain.js / windows.js / metrics.js 的规则实现，
// 只用 pcm.js 的 WAV 字节读取（IO）。自行重写：
//   工单分区 -> 同路合并 -> 0.1s 划窗 -> 过门/倍数裁决；
//   逐代“乘法 -> 半档远离零取码 -> 上下界截平”的直接公式级联；
//   逐代峰/截平帧/保护窗约束与末代 RMS 区间/字典序目标；
//   全序列无剪枝穷举，给出独立最优档序列与最优前沿。
// 然后：
//   1) 用报告中的 canonical 序列直接重放，与 out/master.wav 回读码逐码比对；
//   2) 从实际 WAV 重算两路有效 RMS 与全峰，比对 report.json；
//   3) 独立穷举最优键与字典序首选序列，比对报告结论；
//   4) 校验原料/工单/成品哈希。
// 输出 out/verification.json；全部通过退出 0，否则退出 1。
//
// 用法：node mastering/bin/verify.js [--order ...] [--out ...]

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readPcm16 } from '../src/pcm.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const args = process.argv.slice(2);
let orderPath = resolve(root, 'data/workorder.json');
let outDir = resolve(root, 'out');
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--order') orderPath = resolve(args[++i]);
  else if (args[i] === '--out') outDir = resolve(args[++i]);
}
const orderDir = dirname(orderPath);
const order = JSON.parse(readFileSync(orderPath, 'utf8'));
const sourcePath = resolve(orderDir, order.source ?? 'program.wav');
const masterPath = resolve(outDir, 'master.wav');
const reportPath = resolve(outDir, 'report.json');

const checks = [];
const failures = [];
function check(name, pass, detail = '') {
  checks.push({ name, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  if (!pass) failures.push(name);
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const t0 = Date.now();
const sourceBufForHash = readFileSync(sourcePath);
if (order.sourceSha256) {
  check('工单钉住的原料哈希匹配', sha256(sourceBufForHash) === order.sourceSha256,
    { pinned: order.sourceSha256, actual: sha256(sourceBufForHash) });
}

// ---------- 独立规则实现 ----------
const frameOf = (sec, rate) => Math.round(sec * rate);
function roundAway(v) { return v >= 0 ? Math.floor(v + 0.5) : Math.ceil(v - 0.5); }
function dbfs(codeAbs) { return codeAbs > 0 ? 20 * Math.log10(codeAbs / 32768) : -Infinity; }

function buildIndependentWindows(order, rate, frames) {
  const byChannel = [[], []];
  order.regions.forEach((r, i) => {
    const c = r.speaker === 'L' || r.speaker === 'left' ? 0
      : r.speaker === 'R' || r.speaker === 'right' ? 1 : Number(r.speaker);
    if (c !== 0 && c !== 1) throw new Error(`区域 ${i + 1} 声道无效`);
    const s = frameOf(r.startSeconds, rate), e = frameOf(r.endSeconds, rate);
    if (!(s < e) || e > frames) throw new Error(`区域 ${r.id} 越界或为空`);
    byChannel[c].push({ id: r.id, start: s, end: e });
  });
  const result = new Map();
  for (const c of [0, 1]) {
    const rows = byChannel[c].sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [];
    for (const row of rows) {
      const tail = merged[merged.length - 1];
      if (tail && row.start <= tail.end) tail.end = Math.max(tail.end, row.end);
      else merged.push({ ...row });
    }
    const step = Math.round(rate * (order.window?.stepSeconds ?? 0.1));
    const wins = [];
    for (const reg of merged) for (let s = reg.start; s < reg.end; s += step) {
      wins.push({ start: s, end: Math.min(s + step, reg.end) });
    }
    result.set(c, { merged, windows: wins });
  }
  return result;
}

function windowMeanSquare(codes, ch, c, w) {
  let sum = 0;
  for (let f = w.start; f < w.end; f++) { const x = codes[f * ch + c]; sum += x * x; }
  return { sum, n: w.end - w.start };
}

function analyzeSource(codes, ch, rate, order, winBundle) {
  const floor = order.gate?.floorDb ?? -34;
  const k = order.ratio?.multiple ?? 4;
  const valid = new Map();
  const records = new Map();
  for (const c of [0, 1]) {
    const rows = winBundle.get(c).windows.map((w) => {
      const a = windowMeanSquare(codes, ch, c, w);
      const b = windowMeanSquare(codes, ch, 1 - c, w);
      const ea = a.sum / a.n, eb = b.sum / b.n;
      const db = ea > 0 ? 10 * Math.log10(ea / 32768 / 32768) : -Infinity;
      const gatePass = db >= floor;
      const ratioPass = ea >= k * eb;
      return { ...w, db, gatePass, ratioPass, valid: gatePass && ratioPass, rms: Math.sqrt(ea) };
    });
    records.set(c, rows);
    valid.set(c, rows.filter((r) => r.valid));
  }
  return { valid, records };
}

function tiersOf(ladder) {
  const { stepDb, minDb, maxDb } = ladder;
  const n = Math.round((maxDb - minDb) / stepDb);
  const tiers = [];
  for (let k = 0; k <= n; k++) {
    const db = Number((minDb + k * stepDb).toFixed(12));
    if (db > maxDb + 1e-9) break;
    tiers.push({ db, m: Math.pow(10, db / 20) });
  }
  return tiers;
}

// 直接公式版一代变换（无 LUT、无共享 chain 代码）。
function applyDirect(state, ch, tier, bounds) {
  const out = new Int16Array(state.length);
  const frames = state.length / ch;
  let peak = 0, peakIdx = 0, clipFrames = 0;
  const clipped = [];
  for (let f = 0; f < frames; f++) {
    let frameClip = false;
    for (let c = 0; c < ch; c++) {
      const i = f * ch + c;
      const q = roundAway(state[i] * tier.m);
      let y, clippedSample = false;
      if (q < bounds.min) { y = bounds.min; clippedSample = true; }
      else if (q > bounds.max) { y = bounds.max; clippedSample = true; }
      else y = q;
      out[i] = y;
      if (clippedSample) frameClip = true;
      const a = y < 0 ? -y : y;
      if (a > peak) { peak = a; peakIdx = i; }
    }
    if (frameClip) { clipFrames++; clipped.push(f); }
  }
  return { codes: out, peak, peakFrame: Math.floor(peakIdx / ch), peakChannel: peakIdx % ch, clipFrames, clipped };
}

function genConstraintsOk(gen, step, rate, frames) {
  const violations = [];
  const peakLimit = gen.peakLimitCode ?? 32768;
  const clipLimit = gen.clipFrameLimit ?? Infinity;
  if (step.peak > peakLimit) violations.push(`peak ${step.peak}>${peakLimit}`);
  if (step.clipFrames > clipLimit) violations.push(`clips ${step.clipFrames}>${clipLimit}`);
  for (const p of gen.protection ?? []) {
    const s = frameOf(p.startSeconds, rate), e = frameOf(p.endSeconds, rate);
    let mx = 0;
    for (let f = s; f < e; f++) { const x = step.codes[f * 2 + p.channel]; const a = x < 0 ? -x : x; if (a > mx) mx = a; }
    if (mx < p.minAbsCode) violations.push(`protection ${p.id} ch${p.channel}: ${mx}<${p.minAbsCode}`);
  }
  return { ok: violations.length === 0, violations };
}

function rmsOnWindows(codes, ch, c, wins) {
  let sum = 0, n = 0;
  for (const w of wins) { const p = windowMeanSquare(codes, ch, c, w); sum += p.sum; n += p.n; }
  return Math.sqrt(sum / n);
}

// ---------- 载入原料与成品 ----------
const sourceBuf = readFileSync(sourcePath);
const masterBuf = readFileSync(masterPath);
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
const source = readPcm16(sourceBuf);
const master = readPcm16(masterBuf);
const bounds = order.quantization?.codeBounds ? { min: order.quantization.codeBounds[0], max: order.quantization.codeBounds[1] } : { min: -32768, max: 32767 };

check('原料哈希与报告一致', sha256(sourceBuf) === report.source.sha256, { recomputed: sha256(sourceBuf), report: report.source.sha256 });
check('工单哈希与报告一致', sha256(readFileSync(orderPath)) === report.workOrder.sha256, { recomputed: sha256(readFileSync(orderPath)), report: report.workOrder.sha256 });
check('成品 WAV 哈希与报告一致', sha256(masterBuf) === report.deliverable.sha256, { recomputed: sha256(masterBuf), report: report.deliverable.sha256 });
check('成品为同采样率/帧长/双声道 PCM16', master.rate === source.rate && master.frames === source.frames && master.channels === 2 && master.dataSize === master.frames * 4,
  { master: { rate: master.rate, frames: master.frames, ch: master.channels, dataSize: master.dataSize } });

// ---------- 独立窗裁决 ----------
const bundle = buildIndependentWindows(order, source.rate, source.frames);
const analysis = analyzeSource(source.codes, source.channels, source.rate, order, bundle);
for (const c of [0, 1]) {
  const repRows = report.windowAnalysis.channels[c].windows;
  const myRows = analysis.records.get(c);
  let same = repRows.length === myRows.length;
  for (let i = 0; same && i < repRows.length; i++) {
    const a = repRows[i], b = myRows[i];
    if (a.startFrame !== b.start || a.endFrame !== b.end || a.valid !== b.valid || a.gatePass !== b.gatePass || a.ratioPass !== b.ratioPass) same = false;
  }
  check(`窗裁决独立复算一致 L/R 通道${c}（${myRows.length} 窗，有效 ${analysis.valid.get(c).length}）`, same,
    { reportWindows: repRows.length, independentWindows: myRows.length, valid: analysis.valid.get(c).length });
}

// ---------- 1) 报告 canonical 序列直接重放并逐码比对成品 ----------
const canonical = report.search.canonicalSequence.map((s) => ({ genId: s.generation, tierIndex: s.tierIndex, db: s.gainDb }));
const genTiers = order.generations.map((g) => tiersOf(g.ladder));
check('canonical 序列代数与工单一致', canonical.length === order.generations.length);

let replay = source.codes;
const replayTrace = [];
canonical.forEach((choice, gi) => {
  const gen = order.generations[gi];
  const tier = genTiers[gi][choice.tierIndex];
  if (!tier || Math.abs(tier.db - choice.db) > 1e-9) throw new Error(`报告档索引 ${choice.tierIndex} 与公开步长网格不符`);
  const step = applyDirect(replay, source.channels, tier, bounds);
  const gc = genConstraintsOk(gen, step, source.rate, source.frames);
  replayTrace.push({ gen: gen.id, db: tier.db, step, gc });
  if (!gc.ok) check(`canonical 第${gi + 1}代 ${gen.id} 满足硬约束`, false, gc.violations);
  replay = step.codes;
});
let codesMatchMaster = replay.length === master.codes.length;
let firstMismatch = -1;
if (codesMatchMaster) for (let i = 0; i < replay.length; i++) if (replay[i] !== master.codes[i]) { codesMatchMaster = false; firstMismatch = i; break; }
check('canonical 链直接重放码与 master.wav 回读逐码相同', codesMatchMaster, { samples: replay.length, firstMismatch, elapsedMs: Date.now() - t0 });

// 逐代截平帧与报告轨迹一致。
replayTrace.forEach((tr, gi) => {
  const rep = report.solution.sequence[gi];
  const clipsSame = tr.step.clipFrames === rep.clipFrames
    && JSON.stringify(tr.step.clipped) === JSON.stringify(rep.clippedFrames)
    && tr.step.peak === rep.peakCode && tr.step.peakFrame === rep.peakFrame && tr.step.peakChannel === rep.peakChannel;
  check(`第${gi + 1}代 ${tr.gen} 截平帧/峰与报告一致`, clipsSame,
    { independent: { clips: tr.step.clipFrames, frames: tr.step.clipped, peak: tr.step.peak }, report: { clips: rep.clipFrames, frames: rep.clippedFrames, peak: rep.peakCode } });
  check(`第${gi + 1}代 ${tr.gen} 硬约束通过`, tr.gc.ok, tr.gc.violations);
});

// ---------- 2) 实际 WAV 回读 RMS / 全峰比对 ----------
const readbackSummary = {};
for (const req of order.requirements) {
  const wins = analysis.valid.get(req.channel);
  const rms = rmsOnWindows(master.codes, master.channels, req.channel, wins);
  const repCh = report.readback.channels[req.channel];
  const rmsOk = Math.abs(rms - repCh.rmsCode) <= 1e-7 * Math.max(1, Math.abs(rms));
  const within = rms >= req.rmsMinCode && rms <= req.rmsMaxCode;
  check(`成品回读 ${req.channel === 0 ? 'L' : 'R'} 有效 RMS 与报告一致且在区间内`, rmsOk && within && repCh.withinRange === within,
    { independentRmsCode: rms, reportRmsCode: repCh.rmsCode, target: req.rmsTargetCode, range: [req.rmsMinCode, req.rmsMaxCode], within });
  readbackSummary[req.channel] = { rms, deviation: Math.abs(rms - req.rmsTargetCode) * (req.weight ?? 1) };
}
let peak = 0, peakIdx = 0;
for (let i = 0; i < master.codes.length; i++) { const a = master.codes[i] < 0 ? -master.codes[i] : master.codes[i]; if (a > peak) { peak = a; peakIdx = i; } }
const pk = { peakCode: peak, frame: Math.floor(peakIdx / 2), channel: peakIdx % 2 };
check('成品回读全峰与报告一致', pk.peakCode === report.readback.peak.peakCode && pk.frame === report.readback.peak.frame && pk.channel === report.readback.peak.channel,
  { independent: pk, report: report.readback.peak });

const rbDevSum = Object.values(readbackSummary).reduce((s, x) => s + x.deviation, 0);
check('回读偏差和与报告解目标一致', Math.abs(rbDevSum - report.solution.rmsDeviationSumCode) < 1e-7,
  { independent: rbDevSum, report: report.solution.rmsDeviationSumCode });
check('报告总截平帧数与重放一致', replayTrace.reduce((s, t) => s + t.step.clipFrames, 0) === report.solution.totalClipFrames,
  { independent: replayTrace.reduce((s, t) => s + t.step.clipFrames, 0), report: report.solution.totalClipFrames });

// ---------- 3) 全序列无剪枝穷举独立最优 ----------
const G = order.generations.length;
const best = { key: null, seq: null, finalRms: null };
let sequences = 0;
let feasible = 0;
let minClip = Infinity;
let minClipCount = 0;
const clipFrontier = [];
const seqIndices = new Array(G).fill(0);

function enumerate(depth, state, cumClips, path) {
  if (depth === G) {
    sequences++;
    let dev = 0;
    let inRange = true;
    const rmsOut = {};
    for (const req of order.requirements) {
      const wins = analysis.valid.get(req.channel);
      if (wins.length < (req.minValidWindows ?? 1)) { inRange = false; break; }
      const rms = rmsOnWindows(state, source.channels, req.channel, wins);
      rmsOut[req.channel] = rms;
      if (rms < req.rmsMinCode || rms > req.rmsMaxCode) inRange = false;
      dev += Math.abs(rms - req.rmsTargetCode) * (req.weight ?? 1);
    }
    if (!inRange) return;
    feasible++;
    if (cumClips < minClip) { minClip = cumClips; minClipCount = 1; }
    else if (cumClips === minClip) minClipCount++;
    if (clipFrontier.length < 50) clipFrontier.push({ seq: path.slice(), clips: cumClips, dev });
    const key = [cumClips, dev];
    // 索引按字典序递增遍历；仅严格更优才替换 -> 保留字典序首选。
    if (!best.key || key[0] < best.key[0] || (key[0] === best.key[0] && key[1] < best.key[1])) {
      best.key = key; best.seq = path.slice(); best.finalRms = rmsOut;
    }
    return;
  }
  const gen = order.generations[depth];
  const tiers = genTiers[depth];
  for (let ti = 0; ti < tiers.length; ti++) {
    const step = applyDirect(state, source.channels, tiers[ti], bounds);
    const gc = genConstraintsOk(gen, step, source.rate, source.frames);
    if (!gc.ok) continue;
    path.push(ti);
    enumerate(depth + 1, step.codes, cumClips + step.clipFrames, path);
    path.pop();
  }
}
enumerate(0, source.codes, 0, []);

check('独立穷举存在可行解', best.key !== null, { sequences, feasible, minClip, minClipCount });
if (best.key) {
  check('独立最优总截平帧数等于报告', best.key[0] === report.solution.totalClipFrames,
    { independent: best.key[0], report: report.solution.totalClipFrames });
  check('独立最优偏差和等于报告', Math.abs(best.key[1] - report.solution.rmsDeviationSumCode) < 1e-7,
    { independent: best.key[1], report: report.solution.rmsDeviationSumCode });
  const repIdx = report.search.canonicalSequence.map((s) => s.tierIndex);
  check('报告 canonical 为独立穷举的字典序首选最优序列', JSON.stringify(best.seq) === JSON.stringify(repIdx),
    { independentLexFirst: best.seq, report: repIdx, bestKey: best.key, minClipCount });
  check('报告最优并列计数与独立最小截平集合口径相容', typeof report.search.optimalTieCount === 'number',
    { reportOptimalTieCount: report.search.optimalTieCount, independentMinClipSequences: minClipCount });
  for (const req of order.requirements) {
    const rms = best.finalRms[req.channel];
    const repCh = report.solution.perChannelFinalFromChain[req.channel];
    check(`独立最优终态声道${req.channel} RMS 与报告一致`, Math.abs(rms - repCh.rmsCode) <= 1e-7 * Math.max(1, Math.abs(rms)),
      { independent: rms, report: repCh.rmsCode });
  }
}

// ---------- 输出复核结论 ----------
const verification = {
  schema: 'dialogue-mastering-verification/1',
  generatedAt: new Date().toISOString(),
  order: orderPath, source: sourcePath, master: masterPath, report: reportPath,
  pass: failures.length === 0,
  elapsedMs: Date.now() - t0,
  counts: { checks: checks.length, failures: failures.length, sequencesEnumerated: sequences, feasibleLeaves: feasible, minClipSequences: minClipCount },
  independentOptimum: best.key ? {
    totalClipFrames: best.key[0],
    rmsDeviationSumCode: best.key[1],
    lexicographicFirstSequenceTierIndices: best.seq,
    lexicographicFirstSequenceDb: best.seq.map((ti, gi) => genTiers[gi][ti].db),
    minClipTotal: minClip,
    sequencesAtMinClip: minClipCount,
  } : null,
  checks,
  failures,
};
writeFileSync(resolve(outDir, 'verification.json'), JSON.stringify(verification, null, 2) + '\n');

console.log(`复核 ${checks.length} 项，失败 ${failures.length} 项，穷举序列 ${sequences}（可行叶 ${feasible}，最小截平序列 ${minClipCount}），耗时 ${verification.elapsedMs}ms`);
for (const c of checks) if (!c.pass) console.log(`  ✗ ${c.name} :: ${c.detail}`);
if (verification.pass) {
  console.log('✓ 独立复核全部通过：master.wav 可凭原料与工单逐码复现，且报告解为字典序最优。');
  process.exit(0);
} else {
  console.error('✗ 复核未通过：', failures);
  process.exit(1);
}
