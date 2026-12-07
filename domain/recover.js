// 旧记录器 WAV -> 送审 PCM 恢复引擎。
//
// 工单（recorder-recovery/1）给出：
//   - levels        原样整数档：全部可能的原样整数样本（有限字母表）
//   - threshold     高低档阈值 θ：前一帧双路最大绝对原码 >= θ 即高档（等于算高）
//   - initialPeak  初始峰档 m[-1]：第 0 帧之前那一帧的双路最大绝对原码
//   - segments[]    连续段，严格首尾相接覆盖全部帧；每段给出若干“备选码表”
//                   （段内只固定使用其中一张，峰状态跨段不断链）
//   - bypass[]      旁路准确原样锚点 {frame, channel, value}
//
// 码表支持两种形态：
//   1) 分档码表（推荐）：table.tiers.low / table.tiers.high 分别是
//      “实录码(String)->可能原样整数[]”，帧的共享高低档选择分支；
//   2) 平码表：table.map（或 table.codes）对任意档都适用。
//
// 同一实录码可对应多个原样；本模块用“前向可达 + 后向可行”的帧状态 DP
// 求全部相容解释，并在所有完整解上取每样本的可能值并集：
//   - 无完整解：verdict='incompatible'，earliestFrame=前向前沿最先清空的帧；
//   - 坏段外任一样本在完整解间分歧：verdict='divergence'，报最早帧与可能值；
//   - 坏段外全部唯一：verdict='deliver'，坏段原位写零，返回规范整数流。

import {chunks} from './chunks.js';
import {format} from './format.js';

export const RECOVERY_SCHEMA = 'recorder-recovery/1';

const pick = (obj, keys) => {
  for (const key of keys) if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  return undefined;
};

const asInteger = (value, label) => {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) return Number(value);
  throw new Error(`工单字段 ${label} 必须是整数，收到 ${JSON.stringify(value)}。`);
};

const asIntArray = (value, label) => {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`工单字段 ${label} 必须是非空整数数组。`);
  return value.map((v, i) => asInteger(v, `${label}[${i}]`));
};

const uniqueSorted = values => [...new Set(values)].sort((a, b) => a - b);

// 把码表映射归一为 Map<实录码字符串, number[]>。
function normalizeCodeMap(raw, label) {
  if (!raw || typeof raw !== 'object') throw new Error(`码表 ${label} 缺少映射。`);
  const map = new Map();
  for (const [code, candidates] of Object.entries(raw)) {
    const list = Array.isArray(candidates) ? candidates : [candidates];
    const values = list.map((v, i) => asInteger(v, `${label}.${code}[${i}]`));
    map.set(String(code), uniqueSorted(values));
  }
  if (map.size === 0) throw new Error(`码表 ${label} 是空映射。`);
  return map;
}

function normalizeTierMap(raw, label) {
  if (raw && typeof raw === 'object') {
    // 支持 { low: {...}, high: {...} }，也支持直接给 { "code": [..] } 的平映射。
    const hasBranches = pick(raw, ['low', 'high', '0', '1', 'lowTier', 'highTier', 'lowMap', 'highMap']);
    if (hasBranches !== undefined) {
      const lowRaw = pick(raw, ['low', '0', 'lowTier', 'lowMap']);
      const highRaw = pick(raw, ['high', '1', 'highTier', 'highMap']);
      return {
        low: lowRaw ? normalizeCodeMap(lowRaw, `${label}.low`) : new Map(),
        high: highRaw ? normalizeCodeMap(highRaw, `${label}.high`) : new Map(),
      };
    }
  }
  const flat = normalizeCodeMap(raw, label);
  return {low: flat, high: flat};
}

function normalizeTable(raw, segmentIndex, tableIndex) {
  if (!raw || typeof raw !== 'object') throw new Error(`第 ${segmentIndex + 1} 段的第 ${tableIndex + 1} 张备选码表不是对象。`);
  const id = String(pick(raw, ['id', 'name', 'code', 'key']) ?? `t${segmentIndex}-${tableIndex}`);
  let tiers;
  if (pick(raw, ['tiers', 'branches', 'tierMaps', 'highLow']) !== undefined) {
    tiers = normalizeTierMap(pick(raw, ['tiers', 'branches', 'tierMaps', 'highLow']), `段${segmentIndex + 1}.表${id}`);
  } else if (pick(raw, ['low', 'high', 'lowMap', 'highMap']) !== undefined) {
    tiers = normalizeTierMap(raw, `段${segmentIndex + 1}.表${id}`);
  } else {
    const mapRaw = pick(raw, ['map', 'codes', 'mapping', 'table', 'codeMap']);
    if (mapRaw === undefined) throw new Error(`段 ${segmentIndex + 1} 的码表 ${id} 缺少 map/tiers 映射。`);
    const flat = normalizeCodeMap(mapRaw, `段${segmentIndex + 1}.表${id}`);
    tiers = {low: flat, high: flat};
  }
  return {id, tiers};
}

function normalizeChannel(value) {
  if (value === 0 || value === '0' || value === 'L' || value === 'l' || value === 'left' || value === '左') return 0;
  if (value === 1 || value === '1' || value === 'R' || value === 'r' || value === 'right' || value === '右') return 1;
  throw new Error(`旁路锚点声道无法识别：${JSON.stringify(value)}（应为 0/1 或 L/R）。`);
}

// 归一化工单。只做形态归一与别名兼容，帧范围在读到 WAV 后再解析秒数。
export function normalizeWorkOrder(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('工单必须是 JSON 对象。');
  const threshold = asInteger(pick(raw, ['threshold', 'tierThreshold', 'highLowThreshold', 'tierLimit', 'theta']), 'threshold');
  if (threshold < 0) throw new Error('高低档阈值 threshold 不能为负。');

  const levelsRaw = pick(raw, ['levels', 'originalLevels', 'originalTiers', 'integerLevels', 'originalCodes', 'tiers']);
  const levels = levelsRaw === undefined ? null : uniqueSorted(asIntArray(levelsRaw, 'levels'));

  const peakRaw = pick(raw, ['initialPeak', 'initialPeakLevel', 'initialPeakCode', 'peakState', 'initialPeakState', 'initialCrest']);
  let initialPeak = null;
  let initialTierOverride = null;
  if (peakRaw !== undefined) {
    if (typeof peakRaw === 'number' || typeof peakRaw === 'string') {
      if (typeof peakRaw === 'string' && /^(high|low|高|低)$/i.test(peakRaw.trim())) {
        initialTierOverride = /^(high|高)$/i.test(peakRaw.trim()) ? 1 : 0;
      } else initialPeak = asInteger(peakRaw, 'initialPeak');
    } else if (peakRaw && typeof peakRaw === 'object') {
      if (pick(peakRaw, ['tier', 'level']) !== undefined && typeof pick(peakRaw, ['tier', 'level']) === 'string') {
        const t = String(pick(peakRaw, ['tier', 'level'])).toLowerCase();
        if (t === 'high' || t === '高') initialTierOverride = 1;
        else if (t === 'low' || t === '低') initialTierOverride = 0;
        else throw new Error(`初始峰档的 tier 只能是 high/low，收到 ${t}。`);
      } else {
        initialPeak = asInteger(pick(peakRaw, ['value', 'peak', 'level', 'code']), 'initialPeak.value');
      }
    } else throw new Error('初始峰档 initialPeak 形态无法识别。');
    if (initialPeak !== null && initialPeak < 0) throw new Error('初始峰档必须是非负整数（双路最大绝对原码）。');
  }

  const segmentRaw = pick(raw, ['segments', 'ranges', 'sections', 'continuousSegments']);
  if (!Array.isArray(segmentRaw) || segmentRaw.length === 0) throw new Error('工单缺少连续段 segments（至少一段）。');
  const segments = segmentRaw.map((seg, si) => {
    if (!seg || typeof seg !== 'object') throw new Error(`第 ${si + 1} 段不是对象。`);
    const id = String(pick(seg, ['id', 'name', 'label']) ?? `seg-${si}`);
    const startRaw = pick(seg, ['start', 'startFrame', 'frameStart', 'begin']);
    const endRaw = pick(seg, ['end', 'endFrame', 'frameEnd', 'finish']);
    const startSeconds = pick(seg, ['startSeconds', 'startSec', 'startTime']);
    const endSeconds = pick(seg, ['endSeconds', 'endSec', 'endTime']);
    if (startRaw === undefined && startSeconds === undefined) throw new Error(`段 ${id} 缺少 start/startSeconds。`);
    if (endRaw === undefined && endSeconds === undefined) throw new Error(`段 ${id} 缺少 end/endSeconds。`);
    const bad = Boolean(pick(seg, ['bad', 'damaged', 'corrupt', 'broken', 'badSegment', 'isBad']) ?? false)
      || String(pick(seg, ['kind', 'type']) ?? '').toLowerCase() === 'bad';
    const silenceAllowed = Boolean(pick(seg, ['silenceAllowed', 'allowSilence', 'silentOk']) ?? bad);
    let tablesRaw = pick(seg, ['tables', 'codeTables', 'candidateTables', 'choices', 'tableCandidates']);
    // 兼容：段上直接挂一张码表（map/tiers），或码表以 {表id: 表对象} 映射给出。
    if (tablesRaw === undefined && pick(seg, ['map', 'codeMap', 'mapping', 'table', 'codeTable', 'tiers', 'low', 'high']) !== undefined) {
      tablesRaw = [pick(seg, ['map', 'codeMap', 'mapping', 'table', 'codeTable', 'tiers', 'low', 'high'])];
    }
    let tables = [];
    const looksLikeTable = o => o && typeof o === 'object' &&
      ['map', 'codes', 'mapping', 'table', 'codeMap', 'tiers', 'branches', 'low', 'high'].some(k => k in o);
    if (Array.isArray(tablesRaw)) tables = tablesRaw.map((t, ti) => normalizeTable(t, si, ti));
    else if (tablesRaw && typeof tablesRaw === 'object') {
      if (looksLikeTable(tablesRaw)) tables = [normalizeTable(tablesRaw, si, 0)];
      else tables = Object.entries(tablesRaw).map(([tid, t], ti) =>
        normalizeTable({...(t && typeof t === 'object' ? t : {map: t}), id: t?.id ?? tid}, si, ti));
    }
    if (!bad && tables.length === 0) throw new Error(`好段 ${id} 必须给出至少一张备选码表。`);
    return {
      index: si, id,
      startFrame: startRaw === undefined ? null : asInteger(startRaw, `段${id}.start`),
      endFrame: endRaw === undefined ? null : asInteger(endRaw, `段${id}.end`),
      startSeconds: startSeconds === undefined ? null : Number(startSeconds),
      endSeconds: endSeconds === undefined ? null : Number(endSeconds),
      bad, silenceAllowed, tables,
    };
  });

  const bypassRaw = pick(raw, ['bypass', 'anchors', 'bypassSamples', 'exactSamples', 'taps']);
  const bypass = [];
  if (Array.isArray(bypassRaw)) {
    bypassRaw.forEach((a, ai) => {
      if (!a || typeof a !== 'object') throw new Error(`第 ${ai + 1} 条旁路证据不是对象。`);
      const frame = asInteger(pick(a, ['frame', 'f', 'frameIndex']), `bypass[${ai}].frame`);
      const channel = normalizeChannel(pick(a, ['channel', 'ch', 'track']) ?? 0);
      const value = asInteger(pick(a, ['value', 'original', 'sample', 'code', 'level']), `bypass[${ai}].value`);
      bypass.push({frame, channel, value});
    });
  }

  const dialogueRaw = pick(raw, ['dialogue', 'dialog', 'speech', 'calibration']);
  const dialogue = dialogueRaw && typeof dialogueRaw === 'object' ? dialogueRaw : {};
  const regionsRaw = pick(dialogue, ['regions', 'intervals', 'ranges']);
  const regionsText = pick(dialogue, ['regionsText', 'text', 'timeline']);
  const dialogueRegions = Array.isArray(regionsRaw)
    ? regionsRaw.map((r, i) => {
        if (typeof r === 'string') {
          const m = r.trim().match(/^(\d+(?:\.\d+)?)\s*[,，\s]\s*(\d+(?:\.\d+)?)$/);
          if (!m) throw new Error(`对白区间第 ${i + 1} 行格式错误：${r}`);
          return {startSeconds: Number(m[1]), endSeconds: Number(m[2])};
        }
        return {
          startSeconds: Number(pick(r, ['start', 'startSeconds', 'from'])),
          endSeconds: Number(pick(r, ['end', 'endSeconds', 'to'])),
        };
      })
    : null;

  return {
    schema: RECOVERY_SCHEMA,
    name: pick(raw, ['name', 'title', 'job']) ?? null,
    rate: pick(raw, ['rate', 'sampleRate', 'sampleRateHz']) === undefined ? null : asInteger(pick(raw, ['rate', 'sampleRate', 'sampleRateHz']), 'rate'),
    channels: pick(raw, ['channels', 'channelCount', 'count']) === undefined ? null : asInteger(pick(raw, ['channels', 'channelCount', 'count']), 'channels'),
    frames: pick(raw, ['frames', 'frameCount', 'totalFrames']) === undefined ? null : asInteger(pick(raw, ['frames', 'frameCount', 'totalFrames']), 'frames'),
    threshold, levels, initialPeak, initialTierOverride,
    segments, bypass,
    dialogue: {
      regionsText: typeof regionsText === 'string' ? regionsText : null,
      regions: dialogueRegions,
      floorDb: Number(pick(dialogue, ['floorDb', 'floor', 'gateDb']) ?? -34),
      targetDb: Number(pick(dialogue, ['targetDb', 'target']) ?? -18),
      ceilingDb: Number(pick(dialogue, ['ceilingDb', 'ceiling']) ?? -1),
      windowSeconds: Number(pick(dialogue, ['windowSeconds', 'windowLength', 'window']) ?? 0.1),
      minCoverage: Number(pick(dialogue, ['minCoverage', 'coverageRatio', 'minNonBadCoverage', 'coverage']) ?? 1),
    },
  };
}

// 读取旧记录器 WAV 中的“实录码”——PCM16 的整数样本本身就是码。
export function readRecorderWav(buffer) {
  const view = new DataView(buffer);
  const sections = chunks(view);
  const spec = format(view, sections.get('fmt '));
  if (spec.count !== 2) throw new Error(`恢复规则按双路（左右声道）最大绝对原码判定档位，记录器 WAV 为 ${spec.count} 声道，需要立体声。`);
  const pcm = sections.get('data');
  if (!pcm || pcm.size % spec.stride !== 0) throw new Error('WAV 数据未按完整采样帧排列（末尾样本不全）。');
  const frames = pcm.size / spec.stride;
  if (!Number.isFinite(frames) || frames <= 0) throw new Error('记录器 WAV 没有音频帧。');
  const codes = new Int32Array(frames * spec.count);
  for (let i = 0; i < codes.length; i++) codes[i] = view.getInt16(pcm.body + i * 2, true);
  return {rate: spec.rate, count: spec.count, frames, codes};
}

const parseKey = key => {
  const hash = key.indexOf('#');
  return {h: Number(key.slice(0, hash)), token: key.slice(hash + 1)};
};
const keyOf = (h, token) => `${h}#${token}`;
const badToken = si => `${si}#bad`;
const tableToken = (si, tableId) => `${si}#${tableId}`;
const tokenTableId = (token, si) => {
  const prefix = `${si}#`;
  return token.startsWith(prefix) ? token.slice(prefix.length) : token;
};

function diagnoseSegments(segments, rate, viableTokensBySeg = null) {
  return segments.map((seg, si) => ({
    id: seg.id, index: si, start: seg.start, end: seg.end,
    startSeconds: seg.start / rate, endSeconds: seg.end / rate,
    bad: seg.bad, silenceAllowed: seg.silenceAllowed,
    candidateTableIds: seg.tables.map(t => t.id),
    viableTableIds: viableTokensBySeg
      ? [...viableTokensBySeg[si]]
        .map(tok => tokenTableId(tok, si))
        .filter(tid => seg.tables.some(t => t.id === tid))
      : [],
  }));
}

// 核心：全局相容解释求解。返回裁决与规范恢复流。
export function solveRecovery(rawWorkOrder, wav) {
  const wo = normalizeWorkOrder(rawWorkOrder);
  if (wo.rate !== null && wo.rate !== wav.rate) throw new Error(`工单样率 ${wo.rate} 与记录器 WAV 样率 ${wav.rate} 不一致。`);
  if (wo.channels !== null && wo.channels !== wav.count) throw new Error(`工单声道数 ${wo.channels} 与 WAV ${wav.count} 不一致。`);
  if (wo.frames !== null && wo.frames !== wav.frames) throw new Error(`工单帧数 ${wo.frames} 与 WAV 实际帧数 ${wav.frames} 不一致。`);

  const N = wav.frames, θ = wo.threshold;
  const rate = wav.rate;

  // 解析段帧范围（秒按 WAV 时基取整）并校验严格连续覆盖。
  const segments = wo.segments.map((seg, si) => {
    let start = seg.startFrame, end = seg.endFrame;
    if (start === null) start = Math.round(seg.startSeconds * rate);
    if (end === null) end = Math.round(seg.endSeconds * rate);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > N || start >= end)
      throw new Error(`段 ${seg.id} 的帧范围 [${start}, ${end}) 越界或为空（共 ${N} 帧）。`);
    return {...seg, start, end};
  });
  segments.sort((a, b) => a.start - b.start);
  segments.forEach((seg, si) => { seg.index = si; }); // 时间轴顺序即规范段号（token/掩码/诊断共用）
  if (segments[0].start !== 0) throw new Error('连续段必须从第 0 帧开始覆盖时间轴。');
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].end > N) throw new Error(`段 ${segments[i].id} 越过 WAV 末尾（${segments[i].end} > ${N}）。`);
    if (i + 1 < segments.length && segments[i].end !== segments[i + 1].start)
      throw new Error(`连续段在帧 ${segments[i].end} 处出现缺口或重叠（下一段始于 ${segments[i + 1].start}）。`);
  }
  if (segments[segments.length - 1].end !== N) throw new Error(`连续段未覆盖到最后一帧（末段止于 ${segments[segments.length - 1].end}，共 ${N} 帧）。`);

  const segOf = new Int32Array(N);
  const badMask = new Uint8Array(N);
  const badRanges = [];
  segments.forEach((seg, si) => {
    for (let f = seg.start; f < seg.end; f++) segOf[f] = si;
    if (seg.bad) {
      badMask.fill(1, seg.start, seg.end);
      badRanges.push({id: seg.id, start: seg.start, end: seg.end, startSeconds: seg.start / rate, endSeconds: seg.end / rate});
    }
  });

  // 旁路锚点：同一 (帧,声道) 的全部精确值取交集约束；冲突会使该帧无解。
  const anchors = new Map();
  for (const a of wo.bypass) {
    if (a.frame < 0 || a.frame >= N) throw new Error(`旁路锚点帧 ${a.frame} 超出 [0, ${N})。`);
    const k = `${a.frame}:${a.channel}`;
    if (!anchors.has(k)) anchors.set(k, new Set());
    anchors.get(k).add(a.value);
  }
  const anchorAt = (f, ch) => anchors.get(`${f}:${ch}`) ?? null;

  // 初始档 -> 第 0 帧共享高低档（等于阈值算高）。
  let initialTier;
  let initialPeakResolved = wo.initialPeak;
  if (wo.initialTierOverride !== null) initialTier = wo.initialTierOverride;
  else if (wo.initialPeak !== null) initialTier = wo.initialPeak >= θ ? 1 : 0;
  else { initialTier = 0; initialPeakResolved = 0; } // 工单未给时按静默初始峰处理

  const levelsSet = wo.levels === null ? null : new Set(wo.levels);
  const inAlphabet = v => levelsSet === null || levelsSet.has(v);

  // 段内码表索引。
  const tableById = new Map();
  for (const seg of segments) for (const t of seg.tables) tableById.set(tableToken(seg.index, t.id), t);

  // 坏段在无字母表声明时，仅需判断 hOut 可达性。
  const badHReachable = [false, false];
  if (wo.levels === null) {
    badHReachable[0] = θ > 0; // 可取 0
    badHReachable[1] = true; // 可取 θ 或任意大值
  } else {
    for (const v of wo.levels) {
      if (Math.abs(v) < θ) badHReachable[0] = true;
      if (Math.abs(v) >= θ) badHReachable[1] = true;
    }
  }

  // 每帧每档每表的声道候选（带缓存）。
  const candCache = new Map();
  function channelCandidates(f, ch, tier, token) {
    const cacheKey = `${f}|${ch}|${tier}|${token}`;
    const cached = candCache.get(cacheKey);
    if (cached) return cached;
    const si = segOf[f], seg = segments[si];
    let values;
    if (seg.bad || token.endsWith('#bad')) {
      values = wo.levels === null ? (ch === 0 ? [0] : [0]) : wo.levels.slice();
    } else {
      const table = tableById.get(token);
      if (!table) { candCache.set(cacheKey, []); return []; }
      const branch = tier === 1 ? table.tiers.high : table.tiers.low;
      const raw = branch.get(String(wav.codes[f * 2 + ch]));
      if (raw === undefined) values = [];
      else values = raw.filter(inAlphabet);
    }
    const anchor = anchorAt(f, ch);
    if (anchor) {
      // 同一 (帧,声道) 的多条旁路证据必须全部成立；取值互相冲突即该帧无解。
      if (anchor.size > 1) values = [];
      else {
        const exact = anchor.values().next().value;
        values = values.filter(v => v === exact);
      }
    }
    values = uniqueSorted(values);
    candCache.set(cacheKey, values);
    return values;
  }

  // 帧转移只需要输出档 hOut=I(max(|xl|,|xr|)>=θ)。按双路候选集精确求可达 h，
  // 不展开 xl×xr 笛卡尔积（同一码可能对应大量原样档，坏段字母表也可能很大）。
  const hCache = new Map();
  function frameH(f, tierIn, token) {
    const cacheKey = `${f}|${tierIn}|${token}`;
    const cached = hCache.get(cacheKey);
    if (cached) return cached;
    const cl = channelCandidates(f, 0, tierIn, token);
    const cr = channelCandidates(f, 1, tierIn, token);
    const hs = [];
    if (cl.length && cr.length) {
      const clLow = Math.min(...cl.map(Math.abs)) < θ;
      const crLow = Math.min(...cr.map(Math.abs)) < θ;
      const clHigh = Math.max(...cl.map(Math.abs)) >= θ;
      const crHigh = Math.max(...cr.map(Math.abs)) >= θ;
      if (clLow && crLow) hs.push(0);
      if (clHigh || crHigh) hs.push(1);
    } else if (segments[segOf[f]].bad || token.endsWith('#bad')) {
      // 坏段实录码不可信：样本自由，输出档只由原样字母表决定可达性。
      if (badHReachable[0]) hs.push(0);
      if (badHReachable[1]) hs.push(1);
    }
    hCache.set(cacheKey, hs);
    return hs;
  }

  const tokensForFrame = f => {
    const seg = segments[segOf[f]];
    return seg.bad ? [badToken(seg.index)] : seg.tables.map(t => tableToken(seg.index, t.id));
  };

  // ---------- 前向 DP：F[f] = 处理完第 f 帧后可达的边界状态 key(h_f, token) ----------
  const F = new Array(N);
  let earliestDeadFrame = null;
  F[0] = new Set();
  for (const token of tokensForFrame(0))
    for (const h of frameH(0, initialTier, token)) F[0].add(keyOf(h, token));
  if (F[0].size === 0) earliestDeadFrame = 0;
  if (earliestDeadFrame === null) {
    for (let f = 1; f < N; f++) {
      const set = new Set();
      const sameSeg = segOf[f] === segOf[f - 1];
      for (const prevKey of F[f - 1]) {
        const prev = parseKey(prevKey); // prev.h = h_{f-1} = 第 f 帧的共享档
        if (sameSeg) {
          for (const h of frameH(f, prev.h, prev.token)) set.add(keyOf(h, prev.token));
        } else {
          for (const token of tokensForFrame(f))
            for (const h of frameH(f, prev.h, token)) set.add(keyOf(h, token));
        }
      }
      F[f] = set;
      if (set.size === 0) { earliestDeadFrame = f; break; }
    }
  }

  if (earliestDeadFrame !== null) {
    return {
      schema: RECOVERY_SCHEMA, verdict: 'incompatible',
      rate, channels: wav.count, frames: N,
      threshold: θ, initialPeak: initialPeakResolved, initialTier,
      earliestFrame: earliestDeadFrame,
      earliestSeconds: earliestDeadFrame / rate,
      divergence: null, badMask, badRanges, segments: diagnoseSegments(segments, rate),
      recovered: null, viableTableIds: [],
      reason: `第 ${earliestDeadFrame} 帧（${(earliestDeadFrame / rate).toFixed(6)} 秒）不存在能接续全部约束的解释。`,
    };
  }

  // ---------- 后向可行：G[f] = 第 f 帧边界状态中还能走到末尾的 key ----------
  const U = new Array(N); // 每帧所有可能的边界 key（不考虑前缀）
  for (let f = 0; f < N; f++) {
    const set = new Set();
    for (const token of tokensForFrame(f)) for (const t of [0, 1])
      for (const h of frameH(f, t, token)) set.add(keyOf(h, token));
    U[f] = set;
  }
  const G = new Array(N);
  G[N - 1] = new Set(U[N - 1]); // 末帧之后无后缀，任何可产出的末状态都终止可行
  for (let f = N - 2; f >= 0; f--) {
    const set = new Set();
    const sameSeg = segOf[f + 1] === segOf[f];
    for (const k of U[f]) {
      const cur = parseKey(k);
      const nextTokens = sameSeg ? [cur.token] : tokensForFrame(f + 1);
      let extendable = false;
      for (const token of nextTokens) {
        for (const h of frameH(f + 1, cur.h, token)) {
          if (G[f + 1].has(keyOf(h, token))) { extendable = true; break; }
        }
        if (extendable) break;
      }
      if (extendable) set.add(k);
    }
    G[f] = set;
  }

  // ---------- 在全部完整解上提取每帧每声道的可能原样值并集 ----------
  const domL = new Array(N), domR = new Array(N);
  const viableTokensBySeg = segments.map(() => new Set());

  // 对一个“可达前驱上下文”(帧 f、入档 tierIn、段内选定表 token)，
  // 依据 G[f] 中该 token 仍后向可行的输出档，反推每个声道候选值是否存在
  // 配对值使整条边落在完整解上。等价于枚举全部配对，但不产生笛卡尔积。
  function absorbContext(f, tierIn, token) {
    const g0 = G[f].has(keyOf(0, token));
    const g1 = G[f].has(keyOf(1, token));
    const isBad = segments[segOf[f]].bad || token.endsWith('#bad');
    if (!g0 && !g1) return;
    viableTokensBySeg[segOf[f]].add(token);
    const cl = channelCandidates(f, 0, tierIn, token);
    const cr = channelCandidates(f, 1, tierIn, token);
    if (isBad || cl.length === 0 || cr.length === 0) return; // 坏段值域不参与分歧/交件
    const crLow = cr.some(v => Math.abs(v) < θ);
    const crHigh = cr.some(v => Math.abs(v) >= θ);
    const clLow = cl.some(v => Math.abs(v) < θ);
    const clHigh = cl.some(v => Math.abs(v) >= θ);
    for (const xl of cl) {
      const xlLow = Math.abs(xl) < θ;
      const viable = (g0 && xlLow && crLow) || (g1 && (!xlLow || crHigh));
      if (viable) (domL[f] ??= new Set()).add(xl);
    }
    for (const xr of cr) {
      const xrLow = Math.abs(xr) < θ;
      const viable = (g0 && xrLow && clLow) || (g1 && (!xrLow || clHigh));
      if (viable) (domR[f] ??= new Set()).add(xr);
    }
  }

  // 第 0 帧：入档固定为 initialTier。
  for (const token of tokensForFrame(0)) absorbContext(0, initialTier, token);
  for (let f = 1; f < N; f++) {
    const sameSeg = segOf[f] === segOf[f - 1];
    for (const prevKey of F[f - 1]) {
      const prev = parseKey(prevKey);
      const tokens = sameSeg ? [prev.token] : tokensForFrame(f);
      for (const token of tokens) absorbContext(f, prev.h, token);
    }
  }

  // 规范恢复流：坏段原位写零；好段取全部完整解上的唯一值。
  const recovered = new Int32Array(N * 2);
  let divergenceFrame = null;
  const divergenceChannels = [];
  for (let f = 0; f < N; f++) {
    if (badMask[f]) { recovered[f * 2] = 0; recovered[f * 2 + 1] = 0; continue; }
    const dl = domL[f] ? [...domL[f]] : [];
    const dr = domR[f] ? [...domR[f]] : [];
    if (dl.length !== 1 || dr.length !== 1) {
      if (divergenceFrame === null) {
        divergenceFrame = f;
        divergenceChannels.push(
          {channel: 0, label: '左声道', values: uniqueSorted(dl)},
          {channel: 1, label: '右声道', values: uniqueSorted(dr)},
        );
      }
    } else {
      recovered[f * 2] = dl[0];
      recovered[f * 2 + 1] = dr[0];
    }
  }

  const segDiagnostics = diagnoseSegments(segments, rate, viableTokensBySeg);

  if (divergenceFrame !== null) {
    return {
      schema: RECOVERY_SCHEMA, verdict: 'divergence',
      rate, channels: wav.count, frames: N,
      threshold: θ, initialPeak: initialPeakResolved, initialTier,
      earliestFrame: divergenceFrame,
      earliestSeconds: divergenceFrame / rate,
      divergence: {frame: divergenceFrame, seconds: divergenceFrame / rate, channels: divergenceChannels},
      badMask, badRanges, segments: segDiagnostics, recovered: null, viableTableIds: [],
      reason: `坏段外第 ${divergenceFrame} 帧（${(divergenceFrame / rate).toFixed(6)} 秒）存在互不相容的多个原样解释，按工单停交。`,
    };
  }

  // 由规范流（坏段清零）顺推一版确定性档位链，仅供报告与复核。
  const canonicalTier = new Uint8Array(N);
  let prevPeak = initialPeakResolved ?? 0;
  for (let f = 0; f < N; f++) {
    canonicalTier[f] = prevPeak >= θ ? 1 : 0; // 第 f 帧档由“前一帧”峰决定
    prevPeak = Math.max(Math.abs(recovered[f * 2]), Math.abs(recovered[f * 2 + 1]));
  }

  return {
    schema: RECOVERY_SCHEMA, verdict: 'deliver',
    rate, channels: wav.count, frames: N,
    threshold: θ, initialPeak: initialPeakResolved, initialTier,
    earliestFrame: null, earliestSeconds: null, divergence: null,
    badMask, badRanges, segments: segDiagnostics,
    recovered, canonicalTier,
    bypassCount: wo.bypass.length,
    dialogue: wo.dialogue,
    reason: '坏段外样流在全部相容解释上一致，坏段原位写零，准予交件。',
  };
}

// 可 JSON 序列化的恢复报告（不含类型数组与样本流）。
export function recoveryReport(result) {
  return {
    schema: result.schema,
    verdict: result.verdict,
    reason: result.reason,
    rate: result.rate,
    channels: result.channels,
    frames: result.frames,
    tierRule: {
      threshold: result.threshold,
      initialPeak: result.initialPeak,
      initialTier: result.initialTier === 1 ? 'high' : 'low',
      rule: '每帧共享高低档由前一帧双路最大绝对原码决定；max|x| >= threshold 为高（等于算高）；帧 0 用初始峰档。',
    },
    earliestFrame: result.earliestFrame,
    earliestSeconds: result.earliestSeconds,
    divergence: result.divergence,
    badSegments: result.badRanges,
    badFrameCount: result.badMask ? result.badMask.reduce((a, b) => a + b, 0) : 0,
    segments: result.segments,
    bypassCount: result.bypassCount ?? 0,
  };
}
