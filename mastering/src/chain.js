// 逐代整数码级联：
//   上代实码 -> 乘本代所选整段双路共用增益档 -> 最近整数码（半档远离零）
//   -> 按上下界截平 -> 本代实码传给下一代。
// 每代输出同时统计：全片绝对峰、截平帧（同一帧左右任一声道截平只计一次）、
// 保护窗峰值。LUT 仅为同一套舍入/截平规则的加速表，复核脚本另有公式实现。

import { PCM_MIN, PCM_MAX, PCM_FULLSCALE_PEAK, CODE_OFFSET, roundTiesAwayFromZero } from './pcm.js';
import { wholePeak, maxAbsInFrameRange, dbfsFromCode } from './metrics.js';
import { secondsToFrame } from './windows.js';

export const DEFAULT_BOUNDS = { min: PCM_MIN, max: PCM_MAX };

// 为一个增益档建立 65536 个输入码的变换表。
export function buildTierLut(tier, bounds = DEFAULT_BOUNDS) {
  const y = new Int16Array(65536);
  const clip = new Uint8Array(65536);
  for (let code = PCM_MIN; code <= PCM_MAX; code++) {
    const q = roundTiesAwayFromZero(code * tier.multiplier);
    const idx = code + CODE_OFFSET;
    if (q < bounds.min) { y[idx] = bounds.min; clip[idx] = 1; }
    else if (q > bounds.max) { y[idx] = bounds.max; clip[idx] = 1; }
    else y[idx] = q;
  }
  return { y, clip };
}

// 应用一代机器，返回新实码数组与本代量测。
export function applyGeneration(state, channels, tier, lut, bounds = DEFAULT_BOUNDS, { collectFrames = true } = {}) {
  const out = new Int16Array(state.length);
  const frames = state.length / channels;
  const clippedFrames = collectFrames ? [] : null;
  let clipFrames = 0;
  let peak = 0;
  let peakIndex = 0;

  for (let frame = 0; frame < frames; frame++) {
    let frameClipped = false;
    for (let c = 0; c < channels; c++) {
      const i = frame * channels + c;
      const key = state[i] + CODE_OFFSET;
      const code = lut.y[key];
      out[i] = code;
      if (lut.clip[key]) frameClipped = true;
      const abs = code < 0 ? -code : code;
      if (abs > peak) { peak = abs; peakIndex = i; }
    }
    if (frameClipped) { clipFrames++; if (collectFrames) clippedFrames.push(frame); }
  }

  return {
    codes: out,
    peak,
    peakFrame: Math.floor(peakIndex / channels),
    peakChannel: peakIndex % channels,
    peakDbfs: dbfsFromCode(peak),
    clipFrames,
    clippedFrames: clippedFrames ?? [],
  };
}

// 核查某一代的硬约束：绝对峰上限、截平帧上限、指定声道保护窗绝对值。
export function checkGenerationConstraints(gen, step, audio) {
  const violations = [];
  const peakLimit = gen.peakLimitCode ?? PCM_FULLSCALE_PEAK;
  const clipLimit = gen.clipFrameLimit ?? Infinity;

  if (step.peak > peakLimit) {
    violations.push({ kind: 'peak', limitCode: peakLimit, actualCode: step.peak,
      limitDbfs: dbfsFromCode(peakLimit), actualDbfs: step.peakDbfs });
  }
  if (step.clipFrames > clipLimit) {
    violations.push({ kind: 'clipFrames', limit: clipLimit, actual: step.clipFrames });
  }

  const protections = (gen.protection ?? []).map((p) => {
    const start = secondsToFrame(p.startSeconds, audio.rate);
    const end = secondsToFrame(p.endSeconds, audio.rate);
    if (start < 0 || end > audio.frames || start >= end) {
      throw new Error(`第 ${gen.id ?? '?'} 代保护窗 ${p.id ?? ''} 时间范围无效。`);
    }
    const hit = maxAbsInFrameRange(step.codes, audio.channels, p.channel, start, end);
    const ok = hit.max >= p.minAbsCode;
    if (!ok) violations.push({ kind: 'protection', id: p.id ?? null, channel: p.channel,
      required: p.minAbsCode, actual: hit.max, atFrame: hit.frame });
    return { id: p.id ?? null, channel: p.channel, startFrame: start, endFrame: end,
      requiredAbsCode: p.minAbsCode, actualAbsCode: hit.max, atFrame: hit.frame,
      seconds: { start: start / audio.rate, end: end / audio.rate }, pass: ok };
  });

  return { ok: violations.length === 0, violations, protections };
}

export function peakReport(codes, channels, rate) {
  const p = wholePeak(codes, channels);
  return { ...p, dbfs: dbfsFromCode(p.peak), seconds: p.frame / rate };
}
