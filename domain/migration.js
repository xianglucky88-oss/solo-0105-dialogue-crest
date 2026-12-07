// 对白迁移总流程（纯领域编排，浏览器与 CLI 共用）。
//
// 输入旧片/剪辑版音频对象与工单（可含旧句区间）及人工决定；
// 输出优化裁决、逐句候选声差、迁移成品 WAV（PCM16，同采样率同声道）与 JSON 报告。
//
// 交付纪律：只有“已确定”的句子（分辨差带内区间唯一而自动迁移，或人工确认）才写入成品；
// 没有任何已确定取样时停交（delivered:false，不产出 WAV）。
// 试听、测量与 WAV 的参照基底始终是同一份剪辑版新片。

import {decode} from './decode.js';
import {level} from './decibels.js';
import {gain as sharedGain} from './gain.js';
import {writePcm16} from './migrate-wav.js';
import {
  normalizeOrder,
  normalizeSentences,
  normalizeDecisions,
  assertSameFormat,
} from './migrate-order.js';
import {buildRows, analyzeRows} from './migrate-plan.js';
import {synthesizeSegment} from './migrate-synth.js';
import {measureRegions, summarizeRecords, serializeRecords} from './migrate-windows.js';

export const MIGRATION_SCHEMA = 'dialogue-migration/1';

function isAudioLike(value) {
  return Boolean(value && typeof value === 'object' && value.samples && Number.isFinite(value.rate) && Number.isInteger(value.frames));
}

function regionPeak(audio, regions) {
  let value = 0;
  let frame = -1;
  let channel = 0;
  for (const region of regions) {
    for (let frameIndex = region.start; frameIndex < region.end; frameIndex++) {
      for (let c = 0; c < audio.count; c++) {
        const sample = Math.abs(audio.samples[frameIndex * audio.count + c]);
        if (sample > value) {
          value = sample;
          frame = frameIndex;
          channel = c;
        }
      }
    }
  }
  return {value, dB: level(value), frame, channel};
}

function acceptedDb(records) {
  let sum = 0;
  let count = 0;
  let accepted = 0;
  for (const record of records) {
    if (!record.accepted) continue;
    sum += record.sum;
    count += record.count;
    accepted += 1;
  }
  return {dB: count > 0 ? 10 * Math.log10(sum / count) : Number.NEGATIVE_INFINITY, accepted};
}

function serializeCandidate(option) {
  return {
    uid: option.uid,
    frame: option.frame,
    multiplier: option.multiplier,
    gain: option.gain,
    length: option.length,
    end: option.end,
    fits: option.fits,
    distance: option.distance,
    withinTolerance: option.withinTolerance,
    eligible: option.eligible,
  };
}

/**
 * 执行一次迁移重算。支持两种调用形式：
 *   runMigration({oldAudio, filmAudio, order, sentences?, decisions?, wavName?})
 *   runMigration(oldAudio, filmAudio, order, decisions?)
 *
 * @param {object} input 选项对象，或旧片音频对象
 * @param {object} [filmAudioArg] 位置形式下的剪辑版新片
 * @param {object} [orderArg] 位置形式下的工单原始 JSON
 * @param {Array|Map|object} [decisionsArg] 位置形式下的人工决定
 */
export function runMigration(inputOrOld, filmAudioArg, orderArg, decisionsArg) {
  const input = isAudioLike(inputOrOld)
    ? {oldAudio: inputOrOld, filmAudio: filmAudioArg, order: orderArg, decisions: decisionsArg}
    : inputOrOld;
  const {oldAudio, filmAudio} = input;
  if (!oldAudio || !filmAudio) throw new Error('迁移需要旧片与剪辑版新片两份音频。');
  assertSameFormat(oldAudio, filmAudio);

  // 允许直接传入 normalizeOrder 的产物，避免二次归一化。
  const order = input.order && Array.isArray(input.order.items) && input.order.raw
    ? input.order
    : normalizeOrder(input.order);
  const sentenceRows = input.sentences ?? order.raw?.sentences ?? input.order?.sentences;
  const sentences = normalizeSentences(sentenceRows, oldAudio);
  const decisions = normalizeDecisions(input.decisions);

  const {rows} = buildRows({sentences, items: order.items, decisions, oldAudio, filmAudio});
  const analysis = analyzeRows(rows, order.resolution);

  const confirmed = [];
  const skipped = [];
  const undecided = [];
  for (const row of rows) {
    if (row.locked?.kind === 'skip') {
      skipped.push(row.id);
    } else if (row.locked?.kind === 'confirm') {
      confirmed.push({id: row.id, row, option: row.locked.option, source: 'manual'});
    } else {
      const auto = analysis.auto.find((entry) => entry.id === row.id);
      if (auto) confirmed.push({id: row.id, row, option: auto.option, source: 'auto'});
      else undecided.push(row.id);
    }
  }

  const autoIds = analysis.auto.map((entry) => entry.id);
  const bestArrangement = analysis.bestPicks.map((pick) => {
    const row = rows.find((candidateRow) => candidateRow.id === pick.id);
    const option = row.choices.find((choice) => choice.uid === pick.uid)
      ?? row.allOptions.find((choice) => choice.uid === pick.uid);
    return {
      id: pick.id,
      frame: option.frame,
      multiplier: option.multiplier,
      length: option.length,
      end: option.end,
      distance: option.distance,
    };
  });

  const sentenceReports = rows.map((row) => {
    const autoEntry = analysis.auto.find((entry) => entry.id === row.id);
    let decision;
    if (row.locked?.kind === 'skip') {
      decision = {status: 'manual-skipped'};
    } else if (row.locked?.kind === 'confirm') {
      const option = row.locked.option;
      decision = {
        status: 'manual-confirmed', frame: option.frame, multiplier: option.multiplier,
        length: option.length, end: option.end, distance: option.distance,
        toleranceOverridden: !option.withinTolerance,
      };
    } else if (autoEntry) {
      decision = {
        status: 'auto', frame: autoEntry.option.frame, multiplier: autoEntry.option.multiplier,
        length: autoEntry.option.length, end: autoEntry.option.end, distance: autoEntry.option.distance,
        unanimous: true,
      };
    } else {
      const projection = analysis.projections.find((item) => item.id === row.id);
      decision = {
        status: 'undecided',
        skipPossible: projection?.skipPossible ?? false,
        alternativeIntervals: (projection?.choices ?? []).map((choice) => ({
          frame: choice.frame, multiplier: choice.multiplier, length: choice.length, distance: choice.distance,
        })),
      };
    }
    return {
      id: row.id,
      order: row.order,
      old: {start: row.sentence.start, frames: row.sentence.frames, end: row.sentence.start + row.sentence.frames},
      gain: row.item.gain,
      tolerance: Number.isFinite(row.item.tolerance) ? row.item.tolerance : null,
      candidates: row.allOptions.map(serializeCandidate),
      decision,
    };
  });

  const baseReport = {
    schema: MIGRATION_SCHEMA,
    generatedAt: new Date().toISOString(),
    audio: {
      rate: filmAudio.rate,
      channels: filmAudio.count,
      oldFrames: oldAudio.frames,
      filmFrames: filmAudio.frames,
    },
    resolution: order.resolution,
    gateFloor: order.gateFloor,
    optimization: {
      maxMoved: analysis.maxMoved,
      optimalTotalDistance: analysis.optimalDistance,
      resolutionBand: analysis.band,
      bestArrangement,
      auto: autoIds,
      skipped,
      undecided,
    },
    sentences: sentenceReports,
  };

  if (confirmed.length === 0) {
    return {
      delivered: false,
      wav: null,
      output: null,
      decoded: null,
      report: {
        ...baseReport,
        delivery: {delivered: false, reason: '无已确定取样，停交。', confirmed: [], wav: null},
        gate: null,
        calibration: null,
      },
    };
  }

  // 以同一份新片为基底，仅覆写已确定句子的半开区间；其余样点原样保留。
  const outputSamples = filmAudio.samples.slice();
  const outputAudio = {rate: filmAudio.rate, count: filmAudio.count, frames: filmAudio.frames, samples: outputSamples};
  const regions = confirmed.map((entry) => ({id: entry.id, start: entry.option.frame, end: entry.option.end}));
  for (const entry of confirmed) {
    const {row, option} = entry;
    const segment = synthesizeSegment(oldAudio, row.sentence, option.multiplier, option.gain);
    if (segment.frames !== option.length) throw new Error(`句 ${entry.id} 合成长度与裁决长度不一致。`);
    const channelCount = filmAudio.count;
    for (let i = 0; i < segment.samples.length; i++) {
      outputSamples[option.frame * channelCount + i] = segment.samples[i];
    }
  }

  const wav = writePcm16(outputAudio);
  const decoded = decode(wav); // 成品经 PCM16 量化回读，门限过窗针对真实导出 WAV。

  // 迁移后的对白按新片门限独立划窗过窗。
  const gateReports = [];
  const allOutputRecords = [];
  for (const entry of confirmed) {
    const region = {start: entry.option.frame, end: entry.option.end};
    const records = measureRegions(decoded, [region], order.gateFloor);
    allOutputRecords.push(...records);
    gateReports.push({
      id: entry.id,
      region,
      summary: summarizeRecords(records),
      windows: serializeRecords(records),
    });
  }

  // 仅用已确定的新片原声，从各句首帧独立划窗做校准测量。
  const filmGateReports = [];
  const allFilmRecords = [];
  for (const region of regions) {
    const records = measureRegions(filmAudio, [region], order.gateFloor);
    allFilmRecords.push(...records);
    filmGateReports.push({
      id: region.id,
      region: {start: region.start, end: region.end},
      summary: summarizeRecords(records),
      windows: serializeRecords(records),
    });
  }
  const filmSummary = summarizeRecords(allFilmRecords);
  const accepted = acceptedDb(allFilmRecords);
  const peak = regionPeak(filmAudio, regions);
  let calibration = {
    source: 'confirmed-new-film-original',
    floor: order.gateFloor,
    allWindows: filmSummary,
    acceptedWindows: {dB: Number.isFinite(accepted.dB) ? accepted.dB : null, count: accepted.accepted},
    peak,
  };
  if (order.calibration && Number.isFinite(accepted.dB)) {
    const decision = sharedGain(
      {dB: accepted.dB},
      peak,
      {target: order.calibration.target, ceiling: order.calibration.ceiling},
    );
    calibration.suggestedGain = decision;
  }

  const delivery = {
    delivered: true,
    wav: input.wavName ?? 'migrated.wav',
    confirmed: confirmed.map((entry) => ({
      id: entry.id,
      source: entry.source,
      frame: entry.option.frame,
      multiplier: entry.option.multiplier,
      gain: entry.option.gain,
      length: entry.option.length,
      end: entry.option.end,
      distance: entry.option.distance,
    })),
    skipped,
    undecided,
  };

  return {
    delivered: true,
    wav,
    output: outputAudio,
    decoded,
    report: {
      ...baseReport,
      delivery,
      gate: {floor: order.gateFloor, perSentence: gateReports, overall: summarizeRecords(allOutputRecords)},
      calibration: {
        ...calibration,
        perSentence: filmGateReports,
      },
    },
  };
}

export {normalizeDecisions, normalizeOrder, normalizeSentences} from './migrate-order.js';
export {readPcm16, writePcm16} from './migrate-wav.js';
export {synthesizeSegment, meanSquaredError, sliceFrames, segmentLength, roundHalfUp} from './migrate-synth.js';
