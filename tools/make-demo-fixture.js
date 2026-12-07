// Generates a deterministic, self-consistent synthetic task bundle that exercises
// every clause of the public-redaction contract:
//   - stereo PCM16 original + licensed stereo PCM16 bed, same rate
//   - half-open frame must-delete intervals (incl. an adjacent pair and a
//     keep frame carved at a delete edge)
//   - must-keep frames/ranges (incl. a keep island inside a transition gap)
//   - per-side transition upper limits, finite gain grids
//   - dialogue windows + source gate + target dB range + junction code limit
//
// Usage: node tools/make-demo-fixture.js [dir]   (default examples/synthetic-task)
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { writeWavBuffer } from '../redaction/wav.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RATE = 16000;
const SEC = (s) => Math.round(s * RATE);

// Speech-like band-limited signal with syllable envelope; pooled level tuned
// near -20.5 dBFS over the marked dialogue regions.
function speechSample(t, seedPhase) {
  const syll = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.1 * t + seedPhase) ** 2;
  const env = 0.16 * syll * (0.8 + 0.2 * Math.sin(2 * Math.PI * 0.7 * t));
  const vib = 1 + 0.012 * Math.sin(2 * Math.PI * 5.5 * t);
  const ph = 2 * Math.PI * 142 * t * vib + seedPhase;
  return env * (Math.sin(ph) + 0.42 * Math.sin(2 * ph + 0.7) + 0.18 * Math.sin(3 * ph + 1.9) + 0.07 * Math.sin(5 * ph));
}

// Loud distinctive "banned" material inside delete cores (must never reach the
// public file through any path).
function bannedSample(t, k) {
  return 0.62 * Math.sign(Math.sin(2 * Math.PI * (310 + 40 * k) * t)) * (0.7 + 0.3 * Math.sin(2 * Math.PI * 9 * t))
    + 0.18 * Math.sin(2 * Math.PI * 880 * t + k);
}

// Smooth licensed bed: low-frequency pad + slow LFO + one-pole smoothed noise.
function buildBed(frames) {
  const rnd = mulberry32(20261207);
  const samples = new Float32Array(frames * 2);
  let lpL = 0, lpR = 0;
  for (let f = 0; f < frames; f++) {
    const t = f / RATE;
    const lfo = 0.6 + 0.4 * Math.sin(2 * Math.PI * 0.08 * t);
    const padL = 0.055 * lfo * (Math.sin(2 * Math.PI * 110 * t) + 0.5 * Math.sin(2 * Math.PI * 165 * t + 0.4) + 0.28 * Math.sin(2 * Math.PI * 220 * t + 1.1));
    const padR = 0.05 * lfo * (Math.sin(2 * Math.PI * 110 * t + 0.15) + 0.5 * Math.sin(2 * Math.PI * 164.5 * t + 0.9) + 0.26 * Math.sin(2 * Math.PI * 220 * t + 1.7));
    const nL = rnd() * 2 - 1, nR = rnd() * 2 - 1;
    lpL += 0.08 * (nL - lpL); lpR += 0.08 * (nR - lpR);
    samples[f * 2] = padL + 0.012 * lpL;
    samples[f * 2 + 1] = padR + 0.012 * lpR;
  }
  return samples;
}

export function makeDemoBundle(dir) {
  const outDir = resolve(dir);
  mkdirSync(outDir, { recursive: true });

  const N = SEC(6.0);
  const M = SEC(8.0);

  // Timeline (seconds -> frames)
  const speechRegionsSec = [[0.50, 1.60], [2.90, 4.20], [4.90, 5.60]];
  const deleteSec = [
    [1.80, 2.35],   // D1
    [4.35, 4.625],  // D2
    [4.70, 4.90],   // D3
    [5.75, 5.95],   // D4
  ];
  // Bare must-keep frames inside the preserved speech spans (pure-original
  // frames that the solver must output at the common gain, byte-exact).
  const keepFrames = [12345, 50000, 82000];
  // Keep island inside the D2-D3 transition gap: extensions may not cover it,
  // so the two facing transitions are clamped and must be shortened.
  const keepRangesSec = [[4.65, 4.675]];

  const inSpeech = (f) => speechRegionsSec.some(([a, b]) => f >= SEC(a) && f < SEC(b));
  const inDelete = (f) => deleteSec.some(([a, b]) => f >= SEC(a) && f < SEC(b));

  const original = new Float32Array(N * 2);
  const rnd = mulberry32(424242);
  let roomL = 0, roomR = 0;
  for (let f = 0; f < N; f++) {
    const t = f / RATE;
    // Very low stereo room tone everywhere.
    const nL = rnd() * 2 - 1, nR = rnd() * 2 - 1;
    roomL += 0.05 * (nL - roomL); roomR += 0.05 * (nR - roomR);
    let l = 0.0035 * roomL, r = 0.0035 * roomR;
    if (inSpeech(f)) {
      const ph = 0.6 + (f % 97) * 0.001;
      l += speechSample(t, ph);
      r += speechSample(t * 1.001, ph + 0.35) * 0.92 + 0.006 * Math.sin(2 * Math.PI * 320 * t);
    }
    if (inDelete(f)) {
      const k = deleteSec.findIndex(([a, b]) => f >= SEC(a) && f < SEC(b));
      l += bannedSample(t, k);
      r += bannedSample(t, k + 3) * 0.95;
    }
    // A non-dialogue transient at 0.12 s (outside every marked region). Its
    // amplitude is chosen so the peak ceiling binds the upper common gains,
    // coupling the peak constraint with the dialogue target choice.
    if (f === SEC(0.12)) { l += 0.42; r += 0.38; }
    original[f * 2] = Math.max(-1, Math.min(1, l));
    original[f * 2 + 1] = Math.max(-1, Math.min(1, r));
  }

  const bed = buildBed(M);

  const toCodes = (samples) => {
    const codes = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) codes[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768)));
    return codes;
  };
  writeFileSync(`${outDir}/original.wav`, Buffer.from(writeWavBuffer({ rate: RATE, channels: 2, frames: N, codes: toCodes(original) })));
  writeFileSync(`${outDir}/bed.wav`, Buffer.from(writeWavBuffer({ rate: RATE, channels: 2, frames: M, codes: toCodes(bed) })));

  const marks = {
    schema: 'public-redaction-marks/1',
    rate: RATE,
    timeUnit: 'frames',
    description: '合成审听任务包（确定性生成）：original.wav 原录音，bed.wav 许可底声。',
    deleteIntervals: deleteSec.map(([a, b], i) => ({
      start: SEC(a), end: SEC(b),
      ...(i === 1 ? { leftTransitionMax: 128, rightTransitionMax: 128 } : {}),
    })),
    mustKeepFrames: [
      ...keepFrames.filter((f) => Number.isInteger(f)),
      ...keepRangesSec.map(([a, b]) => ({ start: SEC(a), end: SEC(b) })),
    ],
    transition: { leftMaxFrames: 96, rightMaxFrames: 96, unit: 'frames' },
    dialogueRegions: speechRegionsSec.map(([a, b]) => ({ start: SEC(a), end: SEC(b) })),
    windowFrames: 1600,
    hopFrames: 1600,
    gateFloorDb: -34,
    target: { lowDb: -19.5, highDb: -16.5 },
    ceilingDb: -1.0,
    junctionMaxDeltaCodes: 320,
    commonGainDb: [-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6],
    replacementGainDb: [-12, -9, -6, -3, 0, 3, 6],
    bedLicense: { startMin: 0, startMax: M },
    ramp: 'linear',
  };
  writeFileSync(`${outDir}/marks.json`, JSON.stringify(marks, null, 2));
  writeFileSync(`${outDir}/README.txt`, [
    '合成公开审听任务包',
    'original.wav : 双声道 PCM16, 16000 Hz, 6.000 s, 96000 帧',
    'bed.wav      : 许可底声, 双声道 PCM16, 16000 Hz, 8.000 s, 128000 帧',
    'marks.json   : 必删半开源帧区间 / 必留帧 / 左右过渡上限 / 目标范围 / 门限 / 码差上限 / 有限增益网格',
    '生成器: tools/make-demo-fixture.js (种子固定，可复现)',
  ].join('\n') + '\n');

  // Return the in-memory audio too, for direct tests.
  return { dir: outDir, rate: RATE, N, M, original: { rate: RATE, channels: 2, frames: N, samples: original, codes: toCodes(original) }, bed: { rate: RATE, channels: 2, frames: M, samples: bed, codes: toCodes(bed) }, marks };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] || 'examples/synthetic-task';
  const bundle = makeDemoBundle(resolve(process.cwd(), dir));
  console.log(`已生成合成任务包：${bundle.dir}`);
  console.log(`原录音 ${bundle.N} 帧 / ${RATE}Hz；底声 ${bundle.M} 帧；标记 ${bundle.marks.deleteIntervals.length} 个必删段。`);
}
