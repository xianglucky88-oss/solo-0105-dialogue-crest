// 迁移流程中的划窗与门限测量：复用刻度台的 0.1 秒窗与 dB 门限语义。
// 每个句子都从自身首帧独立划窗（把该句区间单独交给 windows），不跨句合并。

import {windows} from './windows.js';
import {gate} from './gate.js';
import {rmsLevel} from './decibels.js';

/** 对若干独立区间分别从各自起点划窗并过门限。 */
export function measureRegions(audio, regions, floor) {
  const slices = [];
  for (const region of regions) slices.push(...windows([region], audio.rate));
  return gate(audio, slices, floor);
}

/** 汇总门限记录（不抛异常；全部低能时 dB 为 -Infinity）。 */
export function summarizeRecords(records) {
  let sum = 0;
  let count = 0;
  let accepted = 0;
  for (const record of records) {
    sum += record.sum;
    count += record.count;
    if (record.accepted) accepted += 1;
  }
  return {
    dB: count > 0 ? rmsLevel(sum / count) : Number.NEGATIVE_INFINITY,
    windows: records.length,
    accepted,
    rejected: records.length - accepted,
    passed: records.length > 0 && accepted === records.length,
  };
}

export function serializeRecords(records) {
  return records.map(({start, end, dB, accepted}) => ({
    start, end,
    dB: Number.isFinite(dB) ? Number(dB.toFixed(6)) : null,
    accepted,
  }));
}
