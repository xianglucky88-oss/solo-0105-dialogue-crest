// 量测：源窗能量/过门/倍数判定，末代码 RMS，全片峰，保护窗峰值。
// 能量口径与仓库 domain/gate.js + domain/decibels.js 一致：
// dB = 10*log10(均方幅度)，幅度 = 整型码 / 32768。

import { PCM_MAX, CODE_OFFSET } from './pcm.js';

export const amplitudeDbFromCodeMeanSquare = (meanCodeSquare) =>
  meanCodeSquare > 0 ? 10 * Math.log10(meanCodeSquare / (32768 * 32768)) : -Infinity;

// 某声道在帧区间 [start,end) 上的整型码平方和与样本数。
export function channelSumSquares(codes, channels, channel, start, end) {
  let sum = 0;
  for (let frame = start; frame < end; frame++) {
    const code = codes[frame * channels + channel];
    sum += code * code;
  }
  return { sum, samples: (end - start) };
}

// 对工单两路窗逐窗做“指定路过门 + 均方能量倍数”有效性裁决。
export function evaluateSourceWindows(order, audio, channelWindows) {
  const floorDb = order.gate?.floorDb ?? -34;
  const multiple = order.ratio?.multiple ?? 4;
  const records = new Map();
  const validByChannel = new Map();

  for (const c of [0, 1]) {
    const { windows } = channelWindows.get(c);
    const rows = windows.map((w) => {
      const mine = channelSumSquares(audio.codes, audio.channels, c, w.start, w.end);
      const other = channelSumSquares(audio.codes, audio.channels, 1 - c, w.start, w.end);
      const meanMine = mine.sum / mine.samples;
      const meanOther = other.sum / other.samples;
      const db = amplitudeDbFromCodeMeanSquare(meanMine);
      const gatePass = db >= floorDb; // 现有 gate 的 accepted: dB>=floor
      const ratioPass = meanMine >= multiple * meanOther;
      const valid = gatePass && ratioPass;
      return {
        ...w,
        speaker: c,
        rmsCode: Math.sqrt(meanMine),
        db,
        otherRmsCode: Math.sqrt(meanOther),
        otherDb: amplitudeDbFromCodeMeanSquare(meanOther),
        ratio: meanOther > 0 ? meanMine / meanOther : Infinity,
        gatePass,
        ratioPass,
        valid,
        rejectReasons: [
          ...(!gatePass ? ['未过门'] : []),
          ...(!ratioPass ? [`均方比<${multiple}`] : []),
        ],
      };
    });
    records.set(c, rows);
    validByChannel.set(c, rows.filter((r) => r.valid));
  }
  return { floorDb, multiple, records, validByChannel };
}

// 实际码在一组（有效）窗上的分路 RMS（码值）。
export function rmsOverWindows(codes, channels, channel, windows) {
  let sum = 0;
  let samples = 0;
  for (const w of windows) {
    const part = channelSumSquares(codes, channels, channel, w.start, w.end);
    sum += part.sum;
    samples += part.samples;
  }
  if (samples === 0) return null;
  return Math.sqrt(sum / samples);
}

// 全片绝对峰（双路所有实码），返回码绝对值及位置。
export function wholePeak(codes, channels) {
  let peak = 0;
  let index = -1;
  for (let i = 0; i < codes.length; i++) {
    const abs = codes[i] < 0 ? -codes[i] : codes[i];
    if (abs > peak) { peak = abs; index = i; }
  }
  if (index < 0) return { peak: 0, frame: 0, channel: 0 };
  return { peak, frame: Math.floor(index / channels), channel: index % channels };
}

// 指定声道/时间窗内的最大绝对实码（保护窗核查用）。
export function maxAbsInFrameRange(codes, channels, channel, start, end) {
  let max = 0;
  let atFrame = start;
  for (let frame = start; frame < end; frame++) {
    const code = codes[frame * channels + channel];
    const abs = code < 0 ? -code : code;
    if (abs > max) { max = abs; atFrame = frame; }
  }
  return { max, frame: atFrame };
}

export function dbfsFromCode(codeAbs) {
  return codeAbs > 0 ? 20 * Math.log10(codeAbs / 32768) : -Infinity;
}

// 供自检测试使用：直接公式版单样本变换（与 LUT 路径相互印证）。
export function transformSampleDirect(code, multiplier, bounds, roundAway) {
  const raw = code * multiplier;
  const q = roundAway(raw);
  if (q < bounds.min) return { code: bounds.min, clipped: true, raw, rounded: q };
  if (q > bounds.max) return { code: bounds.max, clipped: true, raw, rounded: q };
  return { code: q, clipped: false, raw, rounded: q };
}

export { PCM_MAX, CODE_OFFSET };
