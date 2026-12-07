// 生成工单的原料节目（确定性、无外部数据）：
// 16 kHz 双声道 PCM16，12 秒。L/R 轮流承担对白（r1..r6），
// 另有一段“标错讲话声道/被串音压倒”的落选区 r7、一段低能落选区 r8，
// 以及对白区间之外的两个瞬时峰（仍计入全片峰与截平统计）。
//
// 用法：node mastering/bin/make-material.js [输出WAV路径]
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writePcm16Wav } from '../src/pcm.js';

const here = dirname(fileURLToPath(import.meta.url));
const defaultOut = resolve(here, '../data/program.wav');
const outPath = process.argv[2] ? resolve(process.argv[2]) : defaultOut;

const RATE = 16000;
const SECONDS = 12;
const FRAMES = RATE * SECONDS;
const CHANNELS = 2;
const codes = new Int16Array(FRAMES * CHANNELS);

// 确定性伪随机（仅用于床位噪声，保证原料可逐字节再生）。
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261207);
const noiseL = new Float64Array(FRAMES);
const noiseR = new Float64Array(FRAMES);
for (let i = 0; i < FRAMES; i++) { noiseL[i] = rand() * 2 - 1; noiseR[i] = rand() * 2 - 1; }

const frameOf = (sec) => Math.round(sec * RATE);

// 语音样段：基频+谐波，带音节起伏与短淡入淡出；返回逐帧浮点激励（单声道）。
function voiceTrack(startSec, endSec, { f0, amplitude, syllables = 4, seedPhase = 0 }) {
  const s = frameOf(startSec), e = frameOf(endSec);
  const track = new Float64Array(e - s);
  const dur = (e - s) / RATE;
  for (let i = 0; i < e - s; i++) {
    const t = i / RATE;
    // 音节包络：若干高斯音节，最低保持 0.55，避免 100ms 窗跌破门限。
    let syl = 0.55;
    for (let k = 0; k < syllables; k++) {
      const center = (k + 0.5) * dur / syllables;
      const w = dur / syllables * 0.42;
      syl += 0.45 * Math.exp(-((t - center) ** 2) / (2 * w * w));
    }
    const attack = Math.min(1, t / 0.025);
    const release = Math.min(1, (dur - t) / 0.025);
    const env = Math.min(attack, release) * syl;
    const phase = 2 * Math.PI * f0 * t + seedPhase;
    const harmonic = Math.sin(phase)
      + 0.5 * Math.sin(2 * phase + 0.3)
      + 0.25 * Math.sin(3 * phase - 0.2)
      + 0.12 * Math.sin(4 * phase + 0.1);
    track[i] = amplitude * env * harmonic / 1.87; // 归一谐波峰值约到 amplitude
  }
  return { s, track };
}

// 用浮点混音缓冲累加，最后统一编码为 PCM16 原料码。
const mix = new Float64Array(FRAMES * CHANNELS);
function addFloat(channel, startFrame, track, gain = 1) {
  for (let i = 0; i < track.length; i++) {
    const idx = (startFrame + i) * CHANNELS + channel;
    mix[idx] += track[i] * gain;
  }
}
function addSample(channel, frame, value) { mix[frame * CHANNELS + channel] += value; }

// 1) 全片低能立体声床位（约 -40 dB，单独存在时不过 -34 门限）。
for (let f = 0; f < FRAMES; f++) {
  const t = f / RATE;
  addSample(0, f, 0.010 * Math.sin(2 * Math.PI * 196 * t)
    + 0.006 * Math.sin(2 * Math.PI * 293.66 * t) + 0.004 * noiseL[f]);
  addSample(1, f, 0.010 * Math.sin(2 * Math.PI * 196 * t + 0.7)
    + 0.006 * Math.sin(2 * Math.PI * 392 * t) + 0.004 * noiseR[f]);
}

// 2) 轮流对白区 r1..r6：主讲话声道强，另一声道只有 8% 串音 + 床位。
const dialogue = [
  { id: 'r1', start: 0.5, end: 1.6, speaker: 0, f0: 120, amp: 0.34, syl: 4 },
  { id: 'r2', start: 1.8, end: 2.9, speaker: 1, f0: 140, amp: 0.32, syl: 4 },
  { id: 'r3', start: 3.1, end: 4.2, speaker: 0, f0: 105, amp: 0.36, syl: 5 },
  { id: 'r4', start: 4.4, end: 5.5, speaker: 1, f0: 150, amp: 0.33, syl: 4 },
  { id: 'r5', start: 5.7, end: 6.8, speaker: 0, f0: 125, amp: 0.35, syl: 5 },
  { id: 'r6', start: 7.0, end: 8.1, speaker: 1, f0: 135, amp: 0.34, syl: 4 },
];
for (const r of dialogue) {
  const v = voiceTrack(r.start, r.end, { f0: r.f0, amplitude: r.amp, syllables: r.syl, seedPhase: r.f0 });
  addFloat(r.speaker, v.s, v.track, 1);
  addFloat(1 - r.speaker, v.s, v.track, 0.08); // 另一声道串音
}

// 3) 落选区 r7（工单标 L，但实际强声在 R：倍数裁决失败；L 本身也近门限）。
{
  const strongR = voiceTrack(8.4, 9.3, { f0: 148, amplitude: 0.30, syllables: 3, seedPhase: 1.1 });
  addFloat(1, strongR.s, strongR.track, 1);
  const whisperL = voiceTrack(8.4, 9.3, { f0: 118, amplitude: 0.016, syllables: 3, seedPhase: 2.0 });
  addFloat(0, whisperL.s, whisperL.track, 1);
}
// 4) 落选区 r8（工单标 R，双方都只有床位+耳语：过门失败）。
{
  const whisperR = voiceTrack(9.5, 10.2, { f0: 160, amplitude: 0.012, syllables: 2, seedPhase: 0.4 });
  addFloat(1, whisperR.s, whisperR.track, 1);
}

// 5) 对白区之外的瞬时峰（全片峰/截平统计必须覆盖它们）。
function pulse(channel, atSec, peakFloat, widthSamples = 7) {
  const center = frameOf(atSec);
  for (let k = -Math.floor(widthSamples / 2); k <= Math.floor(widthSamples / 2); k++) {
    const f = center + k;
    if (f < 0 || f >= FRAMES) continue;
    const shape = 1 - Math.abs(k) / (widthSamples / 2 + 0.5); // 三角脉冲
    addSample(channel, f, peakFloat * Math.max(0, shape));
  }
}
pulse(0, 10.50, 0.92);   // L 正峰，编码后约 +30146
pulse(1, 11.15, -0.95); // R 负峰，编码后约 -31130

// 编码为原料 PCM16（标准四舍五入 + 合法上下界）。
for (let i = 0; i < mix.length; i++) {
  const v = mix[i];
  let q = Math.round(v * 32768);
  if (q < -32768) q = -32768;
  if (q > 32767) q = 32767;
  codes[i] = q;
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, writePcm16Wav({ rate: RATE, channels: CHANNELS, codes }));
console.log(`原料已写出：${outPath}（${FRAMES} 帧 / ${CHANNELS} 声道 / ${SECONDS}s / PCM16）`);

// 同时把工单草稿所需的区域清单打印出来，便于核对。
const orderRegions = [
  ...dialogue.map((r) => ({ id: r.id, startSeconds: r.start, endSeconds: r.end, speaker: r.speaker === 0 ? 'L' : 'R' })),
  { id: 'r7', startSeconds: 8.4, endSeconds: 9.3, speaker: 'L' },
  { id: 'r8', startSeconds: 9.5, endSeconds: 10.2, speaker: 'R' },
];
console.log(JSON.stringify(orderRegions, null, 2));
