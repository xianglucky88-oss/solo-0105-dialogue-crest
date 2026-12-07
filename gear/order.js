// 工单（gear-workorder/1）解析、规范化与校验。
//
// 约定（帧均为源采样帧，区间一律左闭右开 [start,end)）：
// {
//   "schema": "gear-workorder/1",
//   "rmsPrecision": 4,                 // 台账精确等式所用“统一精度”（小数点后位数）
//   "multipliers": [0.5, 1, 2],        // 有限正倍率表；元素可为数字或十进制字符串
//   "tolerances": { "nominalDb": 0.5, "groupDb": 0.5 },
//   "gateDb": -34,                     // 原对白门限（恢复后 RMS，dBFS）
//   "targetDb": -18,                   // 对白电平目标（dBFS）
//   "ceilingDb": -1,                   // 成品样本峰上限（dBFS）
//   "delivery": { "start": 0, "end": 80000 }, // 可选，出件核对范围（默认整段）
//   "channels": [
//     { "id": 0,
//       "shifts":   [ {"start":0,"end":16000,"gear":"G1"} ],
//       "windows":  [ {"id":"L1","start":1000,"end":2000,
//                      "nominalDb": -20} ],          // 或 "nominalRms": 0.1
//                   [ {"id":"L2","start":3000,"end":4000,"group":"g-a"} ],
//       "dialogue": [ {"id":"DL1","start":8000,"end":12000} ] }
//   ],
//   "dialogue": [ {"id":"D1","start":0,"end":1000} ], // 可选：跨双路的共享对白窗
//   "ledgerPairs": [ {"a":"L1","b":"R1"} ]           // 台账精确同电平参考对
// }

import {decimalRat, ratKey} from './decimal.js';

export const ORDER_SCHEMA = 'gear-workorder/1';
export const REPORT_SCHEMA = 'gear-workorder-report/1';

export class WorkOrderError extends Error {}

const DEFAULTS = {
  rmsPrecision: 4,
  nominalDb: 0.5,
  groupDb: 0.5,
  gateDb: -34,
  targetDb: -18,
  ceilingDb: -1,
};

function requireObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new WorkOrderError(`工单 ${label} 必须是对象。`);
  }
  return value;
}

function frameRange(entry, label, frames, rate) {
  let start, end;
  if (entry.start != null && entry.end != null) {
    start = entry.start; end = entry.end;
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      throw new WorkOrderError(`${label} 的 start/end 必须是整数源帧。`);
    }
  } else if (entry.startSec != null && entry.endSec != null) {
    start = Math.round(Number(entry.startSec) * rate);
    end = Math.round(Number(entry.endSec) * rate);
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new WorkOrderError(`${label} 秒数无效。`);
  } else {
    throw new WorkOrderError(`${label} 需要 start/end 源帧或 startSec/endSec 秒数。`);
  }
  if (!(start < end)) throw new WorkOrderError(`${label} 区间必须满足 start < end（左闭右开）。`);
  if (start < 0 || end > frames) {
    throw new WorkOrderError(`${label} 超出源录音帧范围 [0, ${frames})：[${start}, ${end})。`);
  }
  return { start, end };
}

function checkDb(value, label, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new WorkOrderError(`${label} 须为 ${min} 到 ${max} 之间的 dB 数值，收到 ${value}。`);
  }
  return n;
}

// 解析并规范化工单；audio 用于帧边界校验与声道数核对。
export function normalizeOrder(raw, audio) {
  requireObject(raw, '根节点');
  if (raw.schema && raw.schema !== ORDER_SCHEMA) {
    throw new WorkOrderError(`不支持的工单 schema：${raw.schema}（应为 ${ORDER_SCHEMA}）。`);
  }
  if (!audio || !Number.isInteger(audio.frames) || audio.frames <= 0) {
    throw new WorkOrderError('缺少有效的双路录音音频。');
  }
  const rate = audio.rate;
  const frames = audio.frames;

  // 倍率表
  if (!Array.isArray(raw.multipliers) || raw.multipliers.length === 0) {
    throw new WorkOrderError('工单必须提供非空的有限正倍率表 multipliers。');
  }
  const multipliers = [];
  const seen = new Set();
  for (const item of raw.multipliers) {
    const rat = decimalRat(item); // 会校验正数与有限十进制
    const key = ratKey(rat);
    if (seen.has(key)) continue;
    seen.add(key);
    multipliers.push({ value: rat.n === 1n && rat.d === 1n ? 1 : Number(rat.n) / Number(rat.d), rat, key, token: String(item) });
  }
  if (multipliers.length === 0) throw new WorkOrderError('倍率表中没有有效倍率。');

  const tol = requireObject(raw.tolerances ?? {}, 'tolerances');
  const order = {
    schema: ORDER_SCHEMA,
    rmsPrecision: Number.isInteger(raw.rmsPrecision) ? raw.rmsPrecision : DEFAULTS.rmsPrecision,
    multipliers,
    tolerances: {
      nominalDb: checkDb(tol.nominalDb ?? DEFAULTS.nominalDb, '标称容差 nominalDb', 0, 24),
      groupDb: checkDb(tol.groupDb ?? DEFAULTS.groupDb, '同组容差 groupDb', 0, 24),
    },
    gateDb: checkDb(raw.gateDb ?? DEFAULTS.gateDb, '对白门限 gateDb', -96, 0),
    targetDb: checkDb(raw.targetDb ?? DEFAULTS.targetDb, '对白目标 targetDb', -60, 0),
    ceilingDb: checkDb(raw.ceilingDb ?? DEFAULTS.ceilingDb, '峰值上限 ceilingDb', -60, 0),
    delivery: null,
    channels: [],
    dialogue: [],
    ledgerPairs: [],
  };
  if (!Number.isInteger(order.rmsPrecision) || order.rmsPrecision < 0 || order.rmsPrecision > 12) {
    throw new WorkOrderError('rmsPrecision 须为 0–12 的整数。');
  }

  if (raw.delivery != null) {
    const d = requireObject(raw.delivery, 'delivery');
    const range = frameRange(d, '出件范围 delivery', frames, rate);
    order.delivery = range;
  } else {
    order.delivery = { start: 0, end: frames };
  }

  if (!Array.isArray(raw.channels) || raw.channels.length !== audio.count) {
    throw new WorkOrderError(`工单 channels 数量（${Array.isArray(raw.channels) ? raw.channels.length : 0}）须与录音声道数（${audio.count}）一致。`);
  }

  const windowIds = new Map(); // id -> {channel, window}
  const gearNames = new Set();

  raw.channels.forEach((rawChannel, channelIndex) => {
    const ch = requireObject(rawChannel, `channels[${channelIndex}]`);
    const channelId = ch.id == null ? channelIndex : ch.id;
    if (Number(channelId) !== channelIndex) {
      throw new WorkOrderError(`channels[${channelIndex}].id 必须等于声道序号 ${channelIndex}（按原帧序与声道排列）。`);
    }
    const shifts = [];
    if (Array.isArray(ch.shifts)) {
      for (const [i, sh] of ch.shifts.entries()) {
        const s = requireObject(sh, `channels[${channelIndex}].shifts[${i}]`);
        const range = frameRange(s, `换档区间 #${i}（声道 ${channelIndex}）`, frames, rate);
        if (typeof s.gear !== 'string' || !s.gear.trim()) {
          throw new WorkOrderError(`声道 ${channelIndex} 换档区间 #${i} 缺少 gear 名称。`);
        }
        const gear = s.gear.trim();
        gearNames.add(gear);
        shifts.push({ ...range, gear, id: s.id ?? `shift-${channelIndex}-${i}` });
      }
      shifts.sort((a, b) => a.start - b.start || a.end - b.end);
      for (let i = 1; i < shifts.length; i++) {
        if (shifts[i - 1].end > shifts[i].start) {
          throw new WorkOrderError(`声道 ${channelIndex} 的换档区间在源帧 [${shifts[i].start}, ${shifts[i - 1].end}) 重叠；左闭右开登记须互不重叠。`);
        }
      }
    }

    const windows = [];
    if (Array.isArray(ch.windows)) {
      for (const [i, w] of ch.windows.entries()) {
        const wobj = requireObject(w, `channels[${channelIndex}].windows[${i}]`);
        const range = frameRange(wobj, `参考窗 #${i}（声道 ${channelIndex}）`, frames, rate);
        const id = typeof wobj.id === 'string' && wobj.id.trim() ? wobj.id.trim() : `ref-${channelIndex}-${i + 1}`;
        if (windowIds.has(id)) throw new WorkOrderError(`参考窗 id 重复：${id}`);
        const window = {
          id, channel: channelIndex, ...range,
          gearDeclared: typeof wobj.gear === 'string' ? wobj.gear.trim() : null,
          group: typeof wobj.group === 'string' && wobj.group.trim() ? wobj.group.trim() : null,
          nominalDb: wobj.nominalDb == null ? null : checkDb(wobj.nominalDb, `参考窗 ${id} 标称 nominalDb`, -120, 0),
          nominalRms: wobj.nominalRms == null ? null : positiveNumber(wobj.nominalRms, `参考窗 ${id} 标称 nominalRms`),
          registeredRms: wobj.registeredRms == null ? null : positiveNumber(wobj.registeredRms, `参考窗 ${id} 登记 RMS`),
          toleranceDb: wobj.toleranceDb == null ? null : checkDb(wobj.toleranceDb, `参考窗 ${id} 容差`, 0, 24),
        };
        if (window.nominalDb != null && window.nominalRms != null) {
          throw new WorkOrderError(`参考窗 ${id} 不能同时给出 nominalDb 与 nominalRms。`);
        }
        windows.push(window);
        windowIds.set(id, window);
      }
      const sorted = [...windows].sort((a, b) => a.start - b.start);
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i - 1].end > sorted[i].start) {
          throw new WorkOrderError(`同一路（声道 ${channelIndex}）内参考窗 ${sorted[i - 1].id} 与 ${sorted[i].id} 重叠；工单要求互不重叠。`);
        }
      }
    }

    const dialogue = [];
    if (Array.isArray(ch.dialogue)) {
      for (const [i, d] of ch.dialogue.entries()) {
        const dobj = requireObject(d, `channels[${channelIndex}].dialogue[${i}]`);
        const range = frameRange(dobj, `对白窗 #${i}（声道 ${channelIndex}）`, frames, rate);
        dialogue.push({ id: typeof dobj.id === 'string' ? dobj.id.trim() : `dl-${channelIndex}-${i + 1}`, channel: channelIndex, ...range });
      }
    }

    order.channels.push({ id: channelIndex, shifts, windows, dialogue });
  });

  if (Array.isArray(raw.dialogue)) {
    for (const [i, d] of raw.dialogue.entries()) {
      const dobj = requireObject(d, `dialogue[${i}]`);
      const range = frameRange(dobj, `共享对白窗 #${i}`, frames, rate);
      order.dialogue.push({ id: typeof dobj.id === 'string' ? dobj.id.trim() : `dl-shared-${i + 1}`, channels: [0, 1].slice(0, audio.count), ...range });
    }
  }

  if (Array.isArray(raw.ledgerPairs)) {
    for (const [i, pair] of raw.ledgerPairs.entries()) {
      const p = requireObject(pair, `ledgerPairs[${i}]`);
      if (typeof p.a !== 'string' || typeof p.b !== 'string') throw new WorkOrderError(`台账参考对 #${i} 需要 a、b 两个参考窗 id。`);
      if (p.a === p.b) throw new WorkOrderError(`台账参考对 #${i} 不能是同一个窗（${p.a}）。`);
      order.ledgerPairs.push({ id: p.id ?? `pair-${i + 1}`, a: p.a, b: p.b });
    }
  }

  order.windowById = windowIds;
  order.gearNames = [...gearNames].sort();
  return order;
}

function positiveNumber(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new WorkOrderError(`${label} 必须是有限正数，收到 ${value}。`);
  return n;
}

export function readOrderJson(text) {
  let raw;
  try { raw = JSON.parse(text); } catch (error) { throw new WorkOrderError(`工单 JSON 解析失败：${error.message}`); }
  return raw;
}
