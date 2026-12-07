// 工单换档校准主流程：
//  工单 + 原录 PCM 音频 -> 证据裁决 -> 逐帧档位恢复（浮点域）->
//  对白门限/目标 + 恢复后整段双路峰限制的共同节目增益 -> PCM16 交付或停交报告。

import {amplitude, level} from '../domain/decibels.js';
import {wave} from '../domain/wave.js';
import {decode} from '../domain/decode.js';
import {peak as audioPeak} from '../domain/peak.js';
import {normalizeOrder, REPORT_SCHEMA, ORDER_SCHEMA, WorkOrderError} from './order.js';
import {resolveEvidence} from './evidence.js';
import {measureChannels, wholePeak} from './measure.js';
import {dbFromLinear} from './evidence.js';

const DB_EPS = 1e-9;

// 把每声道的换档区间补成覆盖整段 [0, frames) 的原子段（含无档空隙）。
export function buildFramePlan(order, resolution, frames) {
  const plan = new Map();
  for (const ch of order.channels) {
    const segments = [];
    let pos = 0;
    for (const sh of ch.shifts) {
      if (sh.start > pos) {
        segments.push({ start: pos, end: sh.start, gear: null, proven: false, multiplier: null, reason: 'unregistered-frame' });
      }
      const verdict = resolution.gearVerdicts.get(sh.gear);
      const proven = verdict?.proven === true && Number.isFinite(verdict.multiplier);
      segments.push({
        start: sh.start, end: sh.end, gear: sh.gear,
        proven,
        multiplier: proven ? verdict.multiplier : null,
        reason: proven ? null : (verdict?.reason ?? 'gear-not-resolved'),
      });
      pos = sh.end;
    }
    if (pos < frames) {
      segments.push({ start: pos, end: frames, gear: null, proven: false, multiplier: null, reason: 'unregistered-frame' });
    }
    plan.set(ch.id, segments);
  }
  return plan;
}

function rangeTouchesUnproven(plan, channel, start, end) {
  const segments = plan.get(channel) ?? [];
  const hits = [];
  for (const seg of segments) {
    if (seg.end <= start || seg.start >= end) continue;
    if (!seg.proven) hits.push(seg);
  }
  return hits;
}

// 汇总出件核对范围内的未证帧，合并成最大连续源帧区间。
export function collectBlockedRanges(order, plan) {
  const [d0, d1] = [order.delivery.start, order.delivery.end];
  const merged = [];
  for (const ch of order.channels) {
    for (const seg of plan.get(ch.id)) {
      const s = Math.max(seg.start, d0);
      const e = Math.min(seg.end, d1);
      if (s >= e || seg.proven) continue;
      const last = merged.at(-1);
      const gears = seg.gear ? [seg.gear] : [];
      const reasons = [seg.reason];
      if (last && last.channel === ch.id && last.end === s) {
        last.end = e;
        last.frames = last.end - last.start;
        for (const g of gears) if (!last.gears.includes(g)) last.gears.push(g);
        for (const r of reasons) if (!last.reasons.includes(r)) last.reasons.push(r);
      } else {
        merged.push({ channel: ch.id, start: s, end: e, frames: e - s, gears, reasons });
      }
    }
  }
  for (const row of merged) {
    row.startSec = row.start / order._rate;
    row.endSec = row.end / order._rate;
  }
  return merged.sort((a, b) => a.channel - b.channel || a.start - b.start);
}

// 浮点域逐档恢复：已证档区间样本乘唯一倍率；未证段保持原录（仅供试听/报告）。
export function restoreGears(audio, order, plan) {
  const samples = new Float32Array(audio.samples.length);
  samples.set(audio.samples);
  let scaledSamples = 0;
  for (const ch of order.channels) {
    for (const seg of plan.get(ch.id)) {
      if (!seg.proven) continue;
      const m = seg.multiplier;
      for (let frame = seg.start; frame < seg.end; frame++) {
        const idx = frame * audio.count + ch.id;
        samples[idx] = audio.samples[idx] * m;
        scaledSamples++;
      }
    }
  }
  return { samples, frames: audio.frames, count: audio.count, rate: audio.rate, scaledSamples };
}

function buildDialogueAnalysis(order, restored, plan) {
  const windows = [];
  const definitions = [];
  for (const ch of order.channels) {
    for (const d of ch.dialogue) definitions.push({ ...d, channels: [ch.id] });
  }
  for (const d of order.dialogue) definitions.push(d);

  let totalSumSquares = 0;
  let totalSamples = 0;
  let acceptedCount = 0;
  let excludedUnproven = 0;
  let rejectedLow = 0;

  for (const def of definitions) {
    const channels = def.channels;
    const touched = channels.flatMap(c => rangeTouchesUnproven(plan, c, def.start, def.end));
    const base = {
      id: def.id, start: def.start, end: def.end,
      startSec: def.start / order._rate, endSec: def.end / order._rate,
      channels, frames: def.end - def.start,
    };
    if (touched.length > 0) {
      excludedUnproven++;
      windows.push({ ...base, used: false, accepted: false, excludedReason: 'crosses-unproven-gear',
        touchedSegments: touched.map(t => ({ gear: t.gear, start: t.start, end: t.end, reason: t.reason })) });
      continue;
    }
    const measured = measureChannels(restored, channels, def.start, def.end);
    const rmsDb = dbFromLinear(measured.rms);
    const accepted = rmsDb >= order.gateDb - DB_EPS;
    if (accepted) {
      totalSumSquares += measured.sumSquares;
      totalSamples += measured.sampleCount;
      acceptedCount++;
    } else {
      rejectedLow++;
    }
    windows.push({
      ...base, used: accepted, accepted, excludedReason: null,
      rms: measured.rms, rmsDb: Number.isFinite(rmsDb) ? rmsDb : null,
      peak: measured.peak, peakFrame: measured.peakFrame, peakChannel: measured.peakChannel,
    });
  }

  const dialogueRms = totalSamples > 0 ? Math.sqrt(totalSumSquares / totalSamples) : 0;
  const dialogueDb = dialogueRms > 0 ? dbFromLinear(dialogueRms) : -Infinity;
  return {
    windows, acceptedCount, rejectedLow, excludedUnproven,
    rms: dialogueRms, dB: Number.isFinite(dialogueDb) ? dialogueDb : null,
    sampleCount: totalSamples,
  };
}

function buildGainDecision(order, dialogue, restoredPeak) {
  if (dialogue.acceptedCount === 0 || !Number.isFinite(dialogue.dB)) {
    return null;
  }
  const wantedDb = order.targetDb - dialogue.dB;
  const targetScale = amplitude(wantedDb);
  // 与既有 PCM16 交付约定一致：把上限量化到可表示的 PCM16 幅值，避免末段舍入触顶。
  const quantizedCeiling = Math.floor(amplitude(order.ceilingDb) * 32768) / 32768;
  const ceilingDb = level(quantizedCeiling);
  const peakDb = level(restoredPeak.value);
  const limitDb = ceilingDb - peakDb;
  const appliedDb = Math.min(wantedDb, limitDb);
  const limited = limitDb < wantedDb - DB_EPS;
  return {
    gateDb: order.gateDb, targetDb: order.targetDb, ceilingDb: order.ceilingDb,
    dialogueDb: dialogue.dB,
    wantedGainDb: wantedDb, wantedScale: targetScale,
    peakRestored: { ...restoredPeak, dB: peakDb, seconds: restoredPeak.frame / order._rate },
    quantizedCeiling, ceilingQuantizedDb: ceilingDb,
    limitGainDb: limitDb,
    appliedGainDb: appliedDb,
    scale: amplitude(appliedDb),
    limited,
  };
}

function secondsOrNull(v, rate) { return v == null ? null : v / rate; }

export function processWorkOrder(rawOrder, audio) {
  if (!audio || !audio.samples || typeof audio.samples.length !== 'number' || !audio.frames) {
    throw new WorkOrderError('缺少音频数据。');
  }
  const order = normalizeOrder(rawOrder, audio);
  order._rate = audio.rate; // 仅供报告换算，不参与序列化

  const resolution = resolveEvidence(order, audio);
  const plan = buildFramePlan(order, resolution, audio.frames);
  const blockedRanges = collectBlockedRanges(order, plan);
  const restored = restoreGears(audio, order, plan);
  const restoredPeak = wholePeak(restored);
  const dialogue = buildDialogueAnalysis(order, restored, plan);
  const gain = buildGainDecision(order, dialogue, restoredPeak);

  const deliverable = blockedRanges.length === 0 && gain != null;
  const stopReason = blockedRanges.length > 0
    ? 'unproven-samples'
    : gain == null ? 'no-valid-dialogue' : null;

  // 试听渲染：浮点恢复结果直接写 PCM16（未加节目增益；未证段为原录）。
  const auditionWav = wave(restored);

  let wav = null;
  let output = null;
  let outputPeak = null;
  let outputDialogueDb = null;
  if (deliverable) {
    const finalSamples = new Float32Array(restored.samples.length);
    for (let i = 0; i < restored.samples.length; i++) finalSamples[i] = restored.samples[i] * gain.scale;
    const finalAudio = { samples: finalSamples, frames: audio.frames, count: audio.count, rate: audio.rate };
    wav = wave(finalAudio);
    output = decode(wav);
    outputPeak = audioPeak(output);
    // 回测：在交付 PCM 上重测已采纳对白窗的合池 RMS。
    let sum = 0, n = 0;
    for (const w of dialogue.windows) {
      if (!w.accepted) continue;
      const m = measureChannels(output, w.channels, w.start, w.end);
      sum += m.sumSquares; n += m.sampleCount;
    }
    if (n > 0) outputDialogueDb = dbFromLinear(Math.sqrt(sum / n));
  }

  const report = buildReport({ order, audio, resolution, plan, blockedRanges, restoredPeak, dialogue, gain,
    deliverable, stopReason, output, outputPeak, outputDialogueDb, auditionWav });

  return {
    schema: REPORT_SCHEMA,
    deliverable,
    stopReason,
    report,
    order,
    audio,
    resolution,
    plan,
    blockedRanges,
    restored,
    restoredPeak,
    dialogue,
    gain,
    wav,
    output,
    outputPeak,
    outputDialogueDb,
    auditionWav,
  };
}

function buildReport(ctx) {
  const { order, audio, resolution, blockedRanges, restoredPeak, dialogue, gain,
    deliverable, stopReason, output, outputPeak, outputDialogueDb } = ctx;

  const measuredWindows = resolution.records.map(r => ({
    id: r.id,
    channel: r.channel,
    start: r.start, end: r.end,
    startSec: secondsOrNull(r.start, audio.rate), endSec: secondsOrNull(r.end, audio.rate),
    gear: r.gear,
    rms: r.rms,
    rmsDb: Number.isFinite(dbFromLinear(r.rms)) ? dbFromLinear(r.rms) : null,
    registeredRms: r.registeredRmsText,
    peak: r.measured.peak,
    peakFrame: r.measured.peakFrame,
    peakChannel: r.measured.peakChannel,
    fullScale: r.measured.fullScale,
    zeroRms: r.measured.zeroRms,
    eligible: r.eligible,
    reasons: r.reasons,
    group: r.group,
    nominalDb: r.nominalDb ?? (r.nominalRms != null ? dbFromLinear(r.nominalRms) : null),
    nominalRms: r.nominalRms,
    toleranceDb: r.toleranceDb ?? order.tolerances.nominalDb,
  }));

  const pairReports = resolution.pairResults.map(p => ({
    id: p.id, a: p.a, b: p.b,
    usable: p.usable,
    reason: p.reason,
    registeredRms: p.usable ? [p.recordA.registeredRmsText, p.recordB.registeredRmsText] : null,
    gears: p.usable ? [p.recordA.gear, p.recordB.gear] : null,
    exactCandidatePairs: p.satisfying.length,
    satisfying: p.satisfying,
  }));

  const gearReports = order.gearNames.map(name => {
    const verdict = resolution.gearVerdicts.get(name) ?? { gear: name, proven: false, reason: 'no-valid-reference', multiplier: null, possibleMultipliers: [], componentId: null };
    const intervals = [];
    for (const ch of order.channels) {
      for (const sh of ch.shifts.filter(s => s.gear === name)) {
        intervals.push({ channel: ch.id, id: sh.id, start: sh.start, end: sh.end,
          startSec: sh.start / audio.rate, endSec: sh.end / audio.rate });
      }
    }
    return { ...verdict, intervals };
  });

  return {
    schema: REPORT_SCHEMA,
    workOrderSchema: ORDER_SCHEMA,
    generatedBy: 'gear-calibration/1',
    audio: {
      rate: audio.rate, frames: audio.frames, channels: audio.count,
      durationSec: audio.frames / audio.rate,
    },
    parameters: {
      rmsPrecision: order.rmsPrecision,
      multipliers: order.multipliers.map(m => m.value),
      tolerances: order.tolerances,
      gateDb: order.gateDb,
      targetDb: order.targetDb,
      ceilingDb: order.ceilingDb,
      deliveryRange: { ...order.delivery, startSec: order.delivery.start / audio.rate, endSec: order.delivery.end / audio.rate },
    },
    evidence: {
      validWindows: resolution.validCount,
      excludedWindows: resolution.invalidCount,
      absoluteAnchorPresent: resolution.anchoredAny,
      windows: measuredWindows,
      groups: resolution.groups,
      ledgerPairs: pairReports,
      components: resolution.components,
    },
    gears: gearReports,
    delivery: {
      possible: deliverable,
      stopReason,
      blockedRanges: blockedRanges.map(r => ({ ...r })),
      blockedFrameCount: blockedRanges.reduce((acc, r) => acc + r.frames, 0),
      dialogue: {
        gateDb: order.gateDb,
        targetDb: order.targetDb,
        windows: dialogue.windows,
        accepted: dialogue.acceptedCount,
        rejectedLowEnergy: dialogue.rejectedLow,
        excludedCrossingUnproven: dialogue.excludedUnproven,
        pooledRms: dialogue.rms,
        pooledDb: dialogue.dB,
        gain,
      },
      gearRestoredPeak: gain ? gain.peakRestored : {
        value: restoredPeak.value, dB: Number.isFinite(level(restoredPeak.value)) ? level(restoredPeak.value) : null,
        frame: restoredPeak.frame, channel: restoredPeak.channel, seconds: restoredPeak.frame / audio.rate,
      },
      output: output ? {
        frames: output.frames, channels: output.count, rate: output.rate,
        peak: { ...outputPeak, dB: outputPeak.dB, seconds: outputPeak.frame / audio.rate },
        dialogueDb: outputDialogueDb,
      } : null,
      audition: { written: true, note: '浮点域档位恢复后的试听 PCM16；未含共同节目增益，未证档保持原录。' },
    },
    notes: buildNotes({ deliverable, stopReason, resolution, blockedRanges, dialogue }),
  };
}

function buildNotes({ deliverable, stopReason, resolution, blockedRanges, dialogue }) {
  const notes = [];
  if (!resolution.anchoredAny) notes.push('全部证据组均缺少有效绝对标称锚，倍率不能绝对定标。');
  for (const c of resolution.components) {
    if (c.status === 'conflict') notes.push(`证据组 ${c.id} 无法在容差与精确等式下相容，已挂起相连档位 ${c.gears.join('、')}。`);
    if (c.status === 'unanchored') notes.push(`证据组 ${c.id} 只有相对关系、没有有效绝对锚，档位 ${c.gears.join('、')} 不作定标。`);
    for (const [g, v] of Object.entries(c.gearVerdicts)) {
      if (!v.proven && v.reason === 'multiplier-not-unique') {
        notes.push(`档 ${g} 在相容校准中倍率不唯一（可取 ${v.possibleMultipliers.join('、')}），按未证处理。`);
      }
    }
  }
  if (blockedRanges.length) {
    notes.push(`出件范围内存在 ${blockedRanges.length} 段未证源帧（共 ${blockedRanges.reduce((a, r) => a + r.frames, 0)} 帧），停止交付 PCM16，详见 blockedRanges。`);
  }
  if (dialogue.excludedUnproven > 0) notes.push(`有 ${dialogue.excludedUnproven} 个对白窗跨越未证档，未用于节目增益。`);
  if (!deliverable && stopReason === 'no-valid-dialogue') notes.push('没有通过原对白门限的有效对白窗，无法按目标设置共同节目增益。');
  if (deliverable) notes.push('已在浮点域完成档位恢复与共同增益，按原帧序、原声道顺序写出 PCM16。');
  return notes;
}

export {WorkOrderError};
