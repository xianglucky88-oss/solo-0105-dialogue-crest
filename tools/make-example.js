// 生成“旧记录器恢复”的成套示例数据（确定性，无外部依赖）：
//   examples/recovery/workorder.json + recorder.wav         主例：一致可交件
//   examples/recovery/case-divergence/...                   坏段外分歧 -> 停交
//   examples/recovery/case-incompatible/...                 无相容解释 -> 最早帧
// 主例生成后立即用恢复引擎自检：裁决必须 deliver，且坏段外逐样等于真值。

import {writeFileSync, mkdirSync, rmSync} from 'node:fs';
import {resolve, dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {solveRecovery, readRecorderWav} from '../domain/recover.js';
import {calibrateRecovered, waveInt16} from '../domain/recover-calibrate.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'examples', 'recovery');
rmSync(OUT, {recursive: true, force: true});
mkdirSync(OUT, {recursive: true});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function writeCase(dir, workorder, codeSamples, rate, name) {
  mkdirSync(dir, {recursive: true});
  const wavBuffer = waveInt16({rate, count: 2}, codeSamples);
  writeFileSync(join(dir, 'workorder.json'), JSON.stringify(workorder, null, 2), 'utf8');
  writeFileSync(join(dir, 'recorder.wav'), Buffer.from(wavBuffer));
  return wavBuffer;
}

// ============ 主例 ============
const rate = 16000;
const N = rate * 6; // 6 秒，与内置示例同时基
const θ = 2048;
const ladder = [];
for (let v = -28160; v <= 28160; v += 64) ladder.push(v); // 原样整数档
const ladderIndex = new Map(ladder.map((v, j) => [v, j]));
const snap = x => ladder.reduce((best, v) => Math.abs(v - x) < Math.abs(best - x) ? v : best, ladder[0]);

// 时间轴分段（严格覆盖）。坏段 [44640,47840) 让两个 0.1s 窗分别得到 0.9 / 0.1 覆盖。
const SEG = [
  {id: 'rec-a', start: 0, end: 12000},
  {id: 'rec-b', start: 12000, end: 40000},
  {id: 'rec-c', start: 40000, end: 44640},
  {id: 'drop-bad', start: 44640, end: 47840, bad: true},
  {id: 'rec-d', start: 47840, end: N},
];
const goodSegIndex = [0, 1, 2, 4]; // SEG 中好段的下标
const segOfFrame = new Int32Array(N);
SEG.forEach((s, si) => { for (let f = s.start; f < s.end; f++) segOfFrame[f] = si; });

// 为每个好段、每一档分支、每个原样档分配互不相同的实录码（int16 范围内）。
const CODE_BASE = 1000;
const branchCode = new Map(); // `${segSi}|${tier}|${value}` -> code
goodSegIndex.forEach((si, k) => {
  for (let t = 0; t < 2; t++) {
    ladder.forEach((v, j) => {
      const code = CODE_BASE + ((k * 2 + t) * ladder.length + j);
      branchCode.set(`${si}|${t}|${v}`, code);
    });
  }
});
const codeFor = (si, tier, value) => {
  const c = branchCode.get(`${si}|${tier}|${value}`);
  if (c === undefined) throw new Error(`生成器：档值 ${value} 不在码表分配中`);
  return c;
};

// 1) 先生成对白样流（沿用 0.50–2.25 / 2.50–4.15 对白时轴的包络风格）。
const truthL = new Int32Array(N), truthR = new Int32Array(N);
for (let f = 0; f < N; f++) {
  const t = f / rate;
  const voice = (t > 0.5 && t < 2.15) || (t > 2.5 && t < 4.15);
  const env = voice ? 0.05 + 0.075 * Math.sin(t * 13) ** 2 : 0.002;
  let l = env * (Math.sin(2 * Math.PI * 820 * t) + 0.4 * Math.sin(2 * Math.PI * 1730 * t));
  let r = l * 0.8 + 0.01 * Math.sin(2 * Math.PI * 320 * t);
  if (f >= 44640 && f < 47840) { // 坏段内真值（可能是响亮突发），恢复时不采信、原位写零
    const burst = 0.5 * Math.sin(((f - 44640) / (47840 - 44640)) * Math.PI);
    l += burst * Math.sin(2 * Math.PI * 600 * t);
    r += burst * 0.9 * Math.sin(2 * Math.PI * 600 * t + 0.3);
  }
  truthL[f] = snap(l * 32768);
  truthR[f] = snap(r * 32768);
}
// 2) 整片瞬间峰：4.4s（帧 70400）在对白区间之外，触发实际 PCM 限峰。
truthL[70400] = 28160; truthR[70400] = 0;

// 3) 手工埋设“未来码反向消歧”陷阱簇（S0 帧 999–1003）。
//    陷阱值取自然对白信号达不到的稀有档值，保证被改动的码只在陷阱帧出现。
const TRAP_HI = 12800; // 64 的整数档，远高于自然语音峰值
truthL[999] = 0; truthR[999] = 0;
truthL[1000] = TRAP_HI; truthR[1000] = 0;   // 歧义码候选 [TRAP_HI, 0]；选 0 会使 f1001 走低档
truthL[1001] = TRAP_HI; truthR[1001] = TRAP_HI; // f1001 用高档专属码，低档分支查无此码
truthL[1002] = 0; truthR[1002] = 0;
truthL[1003] = 0; truthR[1003] = 0;
// S1 / S4 各埋一个由旁路锚点钉死的歧义点（同样使用稀有档值）。
truthL[20000] = 16000; truthR[20000] = -16000;
truthL[49000] = -12800; truthR[49000] = 12800;

// 4) 由真值链计算真实档位（帧 f 的档由 f-1 峰决定；帧 0 用初始峰 0）。
const trueTier = new Uint8Array(N);
let prevPeak = 0;
for (let f = 0; f < N; f++) {
  trueTier[f] = prevPeak >= θ ? 1 : 0;
  prevPeak = Math.max(Math.abs(truthL[f]), Math.abs(truthR[f]));
}

// 5) 编码出实录码流（坏段写随机损坏码）。
const rnd = mulberry32(20261207);
const codes = new Int16Array(N * 2);
for (let f = 0; f < N; f++) {
  const si = segOfFrame[f];
  if (SEG[si].bad) {
    codes[f * 2] = Math.floor(rnd() * 65536) - 32768;
    codes[f * 2 + 1] = Math.floor(rnd() * 65536) - 32768;
    continue;
  }
  const t = trueTier[f];
  codes[f * 2] = codeFor(si, t, truthL[f]);
  codes[f * 2 + 1] = codeFor(si, t, truthR[f]);
}

// 6) 组装工单码表：每好段两张备选表（干扰表在前），真表加入歧义候选。
function buildTrueTable(si, id, mutations = []) {
  const tiers = {low: new Map(), high: new Map()};
  for (const t of [0, 1]) {
    const map = {};
    ladder.forEach(v => { map[String(codeFor(si, t, v))] = [v]; });
    tiers[t === 0 ? 'low' : 'high'] = map;
  }
  for (const mut of mutations) mut(tiers);
  return {id, tiers};
}
function buildDecoyTable(si, id) {
  const shift = v => {
    let w = v + 256;
    if (w > ladder.at(-1)) w = v - 256;
    return w;
  };
  const tiers = {low: {}, high: {}};
  for (const t of [0, 1]) {
    const map = {};
    ladder.forEach(v => { map[String(codeFor(si, t, v))] = [shift(v)]; });
    tiers[t === 0 ? 'low' : 'high'] = map;
  }
  return {id, tiers};
}

const workorder = {
  schema: 'recorder-recovery/1',
  name: '旧记录器恢复主例（含歧义/旁路/坏段/覆盖/限峰）',
  rate, channels: 2, frames: N,
  threshold: θ,
  initialPeak: 0,
  levels: ladder,
  segments: SEG.map((s, si) => {
    if (s.bad) return {id: s.id, start: s.start, end: s.end, bad: true, silenceAllowed: true, tables: []};
    const k = goodSegIndex.indexOf(si);
    const trueId = `table-${s.id}-true`;
    const mutations = [];
    if (s.id === 'rec-a') {
      // f1000 左声道所用低档码（稀有值 TRAP_HI 专属）加入“0”这一备选原样。
      const cAmb = codeFor(si, 0, TRAP_HI);
      mutations.push(tiers => { tiers.low[String(cAmb)] = [TRAP_HI, 0]; });
    }
    if (s.id === 'rec-b') {
      const tierAt = trueTier[20000];
      const cAmb = codeFor(si, tierAt, 16000);
      mutations.push(tiers => { tiers[tierAt === 1 ? 'high' : 'low'][String(cAmb)] = [16000, 14080]; });
    }
    if (s.id === 'rec-d') {
      const tierAt = trueTier[49000];
      const cAmb = codeFor(si, tierAt, -12800);
      mutations.push(tiers => { tiers[tierAt === 1 ? 'high' : 'low'][String(cAmb)] = [-12800, -10240]; });
    }
    return {
      id: s.id, start: s.start, end: s.end,
      tables: [buildDecoyTable(si, `table-${s.id}-decoy`), buildTrueTable(si, trueId, mutations)],
    };
  }),
  bypass: [
    {frame: 9000, channel: 0, value: truthL[9000]},
    {frame: 9000, channel: 1, value: truthR[9000]},
    {frame: 20000, channel: 0, value: truthL[20000]},
    {frame: 20000, channel: 1, value: truthR[20000]},
    {frame: 42000, channel: 0, value: truthL[42000]},
    {frame: 42000, channel: 1, value: truthR[42000]},
    {frame: 49000, channel: 0, value: truthL[49000]},
    {frame: 49000, channel: 1, value: truthR[49000]},
    {frame: 50000, channel: 0, value: truthL[50000]},
    {frame: 50000, channel: 1, value: truthR[50000]},
  ],
  dialogue: {
    regionsText: '0.50, 2.25\n2.50, 4.15',
    floorDb: -34, targetDb: -18, ceilingDb: -1,
    windowSeconds: 0.1, minCoverage: 0.8,
  },
};

const mainBuffer = writeCase(OUT, workorder, codes, rate, 'recorder');
writeFileSync(join(OUT, 'ground-truth.json'), JSON.stringify({
  rate, frames: N, threshold: θ, initialPeak: 0,
  spike: {frame: 70400, channel: 0, value: 28160},
  trap: {ambiguousFrame: 1000, expectedLeft: TRAP_HI, decoy: 0, resolvingFrame: 1001},
  badSegment: {start: 44640, end: 47840},
  anchors: workorder.bypass,
}, null, 2), 'utf8');

// 主例自检：经 WAV 字节回读 -> 求解 -> 校准。
const wavBack = readRecorderWav(mainBuffer);
const solved = solveRecovery(workorder, wavBack);
if (solved.verdict !== 'deliver') {
  console.error('主例自检失败：', solved.verdict, solved.reason, solved.divergence ?? '');
  process.exit(1);
}
for (let f = 0; f < N; f++) {
  if (f >= 44640 && f < 47840) {
    if (solved.recovered[f * 2] !== 0 || solved.recovered[f * 2 + 1] !== 0) {
      console.error(`主例自检失败：坏段帧 ${f} 未写零`); process.exit(1);
    }
  } else if (solved.recovered[f * 2] !== truthL[f] || solved.recovered[f * 2 + 1] !== truthR[f]) {
    console.error(`主例自检失败：帧 ${f} 恢复值 ${solved.recovered[f * 2]},${solved.recovered[f * 2 + 1]} != 真值 ${truthL[f]},${truthR[f]}`);
    process.exit(1);
  }
}
const cal = calibrateRecovered(solved, workorder);
const trueTables = solved.segments.filter(s => !s.bad).map(s => ({id: s.id, viable: s.viableTableIds}));
console.log('主例生成并自检通过：', {
  frames: N, wavBytes: mainBuffer.byteLength,
  verdict: solved.verdict,
  trapFrame1000Left: solved.recovered[2000],
  tableChoice: trueTables,
  coverageRejected: cal.report.gate.coverageRejectedWindows,
  acceptedWindows: cal.report.gate.acceptedWindows,
  gainDb: Number(cal.report.gain.applied.toFixed(3)), limited: cal.report.gain.limited,
  peakDb: Number(cal.report.peak.dB.toFixed(3)), peakFrame: cal.report.peak.frame,
  outputDb: Number(cal.report.output.dB.toFixed(3)),
});

// ============ 负例 1：坏段外分歧（最早帧 0，可能值 [0,100]） ============
{
  const n = 3, r = 8000, θ2 = 100;
  const wo = {
    schema: 'recorder-recovery/1', rate: r, channels: 2, frames: n, threshold: θ2, initialPeak: 0,
    levels: [0, 100],
    segments: [{id: 's', start: 0, end: n, tables: [{
      id: 'T', tiers: {
        low: {7: [0, 100], 8: [0], 11: [0]},
        high: {7: [0, 100], 8: [0], 11: [0]},
      },
    }]}],
    bypass: [],
    dialogue: {regionsText: '0, 1', floorDb: -90},
  };
  const c = Int16Array.from([7, 8, 11, 11, 11, 11]);
  writeCase(join(OUT, 'case-divergence'), wo, c, r);
  const got = solveRecovery(wo, readRecorderWav(waveInt16({rate: r, count: 2}, c)));
  if (got.verdict !== 'divergence' || got.earliestFrame !== 0) {
    console.error('分歧负例自检失败：', got.verdict, got.earliestFrame); process.exit(1);
  }
  console.log('分歧负例自检通过：earliestFrame=0 values=', got.divergence.channels[0].values);
}

// ============ 负例 2：无相容解释（初始低档但首帧只有高档码 -> 帧 0 不能延续） ============
{
  const n = 1, r = 8000;
  const wo = {
    schema: 'recorder-recovery/1', rate: r, channels: 2, frames: n, threshold: 10, initialPeak: 9,
    levels: [0, 10, -10],
    segments: [{id: 's', start: 0, end: n, tables: [{
      id: 'T', tiers: {low: {10: [0]}, high: {20: [10], 22: [-10]}},
    }]}],
    bypass: [],
    dialogue: {regionsText: '0, 1', floorDb: -90},
  };
  const c = Int16Array.from([20, 22]);
  writeCase(join(OUT, 'case-incompatible'), wo, c, r);
  const got = solveRecovery(wo, readRecorderWav(waveInt16({rate: r, count: 2}, c)));
  if (got.verdict !== 'incompatible' || got.earliestFrame !== 0) {
    console.error('不相容负例自检失败：', got.verdict, got.earliestFrame); process.exit(1);
  }
  console.log('不相容负例自检通过：earliestFrame=0');
}

console.log(`示例数据已写入 ${OUT}`);
