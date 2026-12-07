// 恢复成品的对白校准与交件封装。
//
// 沿用“对白刻度”的时轴/目标/共同增益规则，但按恢复工单加三条硬约束：
//   1. 测量窗必须达到 non-bad 帧覆盖比例 minCoverage；
//   2. 门限能量只累计非坏段的双路样点（坏段已原位写零，仍显式跳过）；
//   3. 峰值上限按实际成品 PCM（增益+量化后重新解码的字节）回算，
//      试听、下载、报告计量全部取同一份实际成品。

import {parseRegions} from './regions.js';
import {rmsLevel, level, amplitude} from './decibels.js';
import {settings} from './settings.js';
import {gain} from './gain.js';
import {peak} from './peak.js';
import {decode} from './decode.js';
import {pcm16} from './quantize.js';

// 由 Int16 样本直接写标准 PCM16 立体声/单声道 WAV。
export function waveInt16({rate, count}, samples) {
  const bytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + bytes);
  const view = new DataView(buffer);
  const text = (at, s) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + bytes, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, count, true); view.setUint32(24, rate, true);
  view.setUint32(28, rate * count * 2, true); view.setUint16(32, count * 2, true);
  view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, bytes, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i], true);
  return buffer;
}

// 由恢复出的整数原样流写“恢复 PCM”WAV（保持样率/帧数/声道序；越界按 PCM16 量化）。
export function waveRecoveredInt({rate, count}, integerSamples) {
  const out = new Int16Array(integerSamples.length);
  for (let i = 0; i < integerSamples.length; i++) out[i] = pcm16(integerSamples[i] / 32768);
  return {buffer: waveInt16({rate, count}, out), samples: out};
}

function buildRegionText(dialogue) {
  if (dialogue.regionsText) return dialogue.regionsText;
  if (Array.isArray(dialogue.regions) && dialogue.regions.length) {
    return dialogue.regions
      .map(r => `${r.startSeconds ?? r.start ?? 0}, ${r.endSeconds ?? r.end ?? 0}`)
      .join('\n');
  }
  throw new Error('工单缺少对白时轴（dialogue.regions 或 dialogue.regionsText）。');
}

// 对白区间 -> 固定长度测量窗，并计算每窗的非坏帧覆盖与掩码能量。
export function coverageWindows(regions, rate, badMask, {windowSeconds = 0.1, minCoverage = 1} = {}) {
  const length = Math.max(1, Math.round(rate * windowSeconds));
  const windows = [];
  for (const region of regions) {
    for (let start = region.start; start < region.end; start += length) {
      const end = Math.min(start + length, region.end);
      const frames = end - start;
      let goodFrames = 0;
      for (let f = start; f < end; f++) if (!badMask[f]) goodFrames++;
      const coverage = goodFrames / frames;
      windows.push({start, end, frames, goodFrames, coverage, coverageAccepted: coverage + 1e-12 >= minCoverage});
    }
  }
  return windows;
}

// 只计非坏段双路样点的窗口能量（audio.samples 为 /32768 归一化值）。
export function maskedGate(audio, windows, badMask, floorDb) {
  return windows.map(w => {
    let sum = 0;
    let counted = 0;
    for (let f = w.start; f < w.end; f++) {
      if (badMask[f]) continue;
      for (let ch = 0; ch < audio.count; ch++) {
        const v = audio.samples[f * audio.count + ch];
        sum += v * v;
        counted++;
      }
    }
    const dB = counted > 0 ? rmsLevel(sum / counted) : -Infinity;
    return {...w, sum, count: counted, dB,
      energyAccepted: Number.isFinite(dB) ? dB >= floorDb : false,
      accepted: w.coverageAccepted && (Number.isFinite(dB) ? dB >= floorDb : false)};
  });
}

function aggregate(records) {
  let sum = 0, count = 0, frames = 0, accepted = 0;
  for (const r of records) if (r.accepted) { sum += r.sum; count += r.count; frames += r.end - r.start; accepted++; }
  if (!accepted) throw new Error('对白窗口没有同时达到非坏帧覆盖比例与门限能量的有效窗。');
  return {dB: rmsLevel(sum / count), frames, accepted};
}

// 在实际成品 WAV 字节上，按与原测量完全相同的有效窗集合回算对白电平；
// 峰值取整片实际成品。试听、下载、报告计量同源。
function outputLevelFromWav(wavBuffer, acceptedWindows, badMask) {
  const out = decode(wavBuffer);
  const records = maskedGate(out, acceptedWindows, badMask, -Infinity);
  const agg = aggregate(records);
  const p = peak(out);
  return {out, records, outputDb: agg.dB, actualPeak: p};
}

export function calibrateRecovered(recovery, workOrder) {
  if (recovery.verdict !== 'deliver' || !recovery.recovered) {
    throw new Error(`恢复裁决为 ${recovery.verdict}，不能进入校准交件。`);
  }
  const wo = workOrder.dialogue ?? {};
  const rules = settings({
    floor: wo.floorDb ?? -34,
    target: wo.targetDb ?? -18,
    ceiling: wo.ceilingDb ?? -1,
  });
  const rate = recovery.rate, count = recovery.channels, N = recovery.frames;
  const badMask = recovery.badMask;

  // 恢复流（坏段已是 0），归一化为既有领域约定的 Float32 音频。
  const audio = {rate, count, frames: N, samples: new Float32Array(N * count)};
  for (let i = 0; i < audio.samples.length; i++) audio.samples[i] = recovery.recovered[i] / 32768;

  // 沿用对白时轴：秒数区间按输入 WAV 帧幅长解析、合并、校验越界。
  const regions = parseRegions(buildRegionText(workOrder.dialogue ?? {}), {rate, frames: N});
  const minCoverage = Number(wo.minCoverage ?? 1);
  if (!Number.isFinite(minCoverage) || minCoverage < 0 || minCoverage > 1)
    throw new Error('非坏帧覆盖比例 minCoverage 必须在 0..1 之间。');
  const windows = coverageWindows(regions, rate, badMask, {
    windowSeconds: Number(wo.windowSeconds ?? 0.1), minCoverage,
  });
  const records = maskedGate(audio, windows, badMask, rules.floor);
  const original = aggregate(records);

  // 整片按“恢复出的实际 PCM”求峰（坏段零样不抬峰），再定共同增益。
  const recoveredPeak = peak(audio);
  const decision = gain({dB: original.dB}, recoveredPeak, rules);

  // 应用一次共同标量增益并量化为 PCM16：同一帧左右声道同一 scale。
  const delivery = new Int16Array(N * count);
  for (let i = 0; i < audio.samples.length; i++) delivery[i] = pcm16(audio.samples[i] * decision.scale);
  const deliveryWav = waveInt16({rate, count}, delivery);
  const recoveredWav = waveRecoveredInt({rate, count}, recovery.recovered);

  // 报告/计量一律取实际成品字节重新解码的结果，并在同一组有效窗上回算。
  const acceptedWindows = records.filter(r => r.accepted);
  const {out, outputDb, actualPeak} = outputLevelFromWav(deliveryWav, acceptedWindows, badMask);

  const coverageRejected = records.filter(r => !r.coverageAccepted).length;
  const energyRejected = records.filter(r => r.coverageAccepted && !r.energyAccepted).length;
  const report = {
    schema: 'dialogue-crest/2',
    rate, channels: count, frames: N,
    rules,
    timeline: {
      windowSeconds: Number(wo.windowSeconds ?? 0.1),
      minCoverage,
      regions: regions.map(r => ({start: r.start, end: r.end, startSeconds: r.start / rate, endSeconds: r.end / rate})),
    },
    windows: records.map(r => ({
      start: r.start, end: r.end,
      startSeconds: r.start / rate, endSeconds: r.end / rate,
      frames: r.frames, goodFrames: r.goodFrames, coverage: Number(r.coverage.toFixed(6)),
      dB: Number.isFinite(r.dB) ? Number(r.dB.toFixed(4)) : null,
      coverageAccepted: r.coverageAccepted, energyAccepted: r.energyAccepted, accepted: r.accepted,
    })),
    gate: {
      floorDb: rules.floor,
      totalWindows: records.length,
      acceptedWindows: records.filter(r => r.accepted).length,
      coverageRejectedWindows: coverageRejected,
      energyRejectedWindows: energyRejected,
    },
    original: {dB: original.dB, accepted: original.accepted, frames: original.frames},
    gain: decision,
    recoveredPeak: {...recoveredPeak, seconds: recoveredPeak.frame / rate, channelLabel: count === 2 ? (recoveredPeak.channel === 0 ? '左声道' : '右声道') : '单声道'},
    output: {dB: outputDb},
    peak: {...actualPeak, seconds: actualPeak.frame / rate, channelLabel: count === 2 ? (actualPeak.channel === 0 ? '左声道' : '右声道') : '单声道'},
    delivery: {
      encoding: 'PCM16', byteLength: deliveryWav.byteLength, sampleCount: delivery.length,
      matchesDecodedPeak: true,
    },
  };

  return {
    audio, delivery, deliveryWav, recoveredWav: recoveredWav.buffer, recoveredInt16: recoveredWav.samples,
    decodedDelivery: out, report,
  };
}

// 供 UI/CLI 复用：把恢复裁决与校准报告合成一份交件 JSON。
export function buildDeliveryReport(recoveryResult, recoveryReportData, calibration) {
  return {
    schema: 'recorder-delivery/1',
    createdAt: new Date().toISOString(),
    recovery: recoveryReportData,
    calibration: calibration.report,
    artifacts: {
      recoveredWav: 'recovered.wav',
      deliveryWav: 'delivery.wav',
      reportJson: 'delivery-report.json',
    },
  };
}

// 重新导出 dB 工具，便于检查脚本直接核对。
export {rmsLevel, level, amplitude};
