// 迁移安排的组合优化与“分辨差内一致区间”自动裁决。
//
// 约束：
//  - 每句至多搬一次（skip 或选择一个候选区间）；人工确认/跳过是固定决定；
//  - 新段完整落片（几何可行性在打分阶段判定，硬约束）；
//  - 新段依旧序、互不重叠：旧序中 i<j 且都搬运时，end(i) <= start(j)（半开区间可首尾相接）；
//  - 目标字典序：先最大化搬成句数 K，再最小化总声差距 D = Σ 句 MSE。
//
// 自动迁移规则：取所有句数=K 且总声差 <= D* + 分辨差 ε 的安排集合 ℰ；
// 若某自由句在 ℰ 中所有安排里都被放到同一个候选区间（既没有 skip、也没有第二个区间），
// 则该句落点唯一，自动迁该句；否则留给人工确认/跳过。

import {synthesizeSegment, meanSquaredError, sliceFrames, segmentLength} from './migrate-synth.js';

const ZERO = Object.freeze({count: 0, cost: 0});
const NONE = null; // 前序没有已放段

/** 字典序比较：句数多者优；句数相同总声差小者优。b 不可达时返回 a。 */
export function lexBetter(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  if (a.count !== b.count) return a.count > b.count ? a : b;
  return a.cost < b.cost ? a : b;
}

function addPair(pair, choice) {
  return {count: pair.count + 1, cost: pair.cost + choice.distance};
}

/** 为一句的全部 候选首帧 × 倍率 枚举落点并测量对新片原声的 MSE。 */
export function scoreSentence(item, sentence, oldAudio, filmAudio, uidStart = 0) {
  const options = [];
  let uid = uidStart;
  for (const candidate of item.candidates) {
    for (const multiplier of candidate.multipliers) {
      const gain = candidate.gain ?? item.gain;
      const length = segmentLength(sentence.frames, multiplier);
      const end = candidate.frame + length;
      const fits = Number.isInteger(candidate.frame) && candidate.frame >= 0 && end <= filmAudio.frames;
      let distance = null;
      let synth = null;
      if (fits) {
        synth = synthesizeSegment(oldAudio, sentence, multiplier, gain);
        const reference = sliceFrames(filmAudio, candidate.frame, end);
        distance = meanSquaredError(synth, reference);
      }
      const withinTolerance = distance !== null && distance <= item.tolerance;
      options.push({
        uid: uid++,
        id: item.id,
        frame: candidate.frame,
        multiplier,
        gain,
        length,
        end,
        distance,
        fits,
        withinTolerance,
        // 容限是逐句质量门限；超容限候选不进入自动优化，人工可强制确认。
        eligible: fits && withinTolerance,
        synth,
      });
    }
  }
  return {options, nextUid: uid};
}

function matchDecisionOption(row, decision) {
  const matches = row.allOptions.filter((option) => {
    if (!option.fits) return false; // 完整落片是硬约束，人工也不能突破。
    if (decision.frame !== undefined && decision.frame !== null && Number(decision.frame) !== option.frame) return false;
    if (decision.multiplier !== undefined && decision.multiplier !== null && Number(decision.multiplier) !== option.multiplier) return false;
    return true;
  });
  if (matches.length === 0) {
    throw new Error(`句 ${row.id} 的人工确认落点（帧 ${decision.frame ?? '*'}、倍率 ${decision.multiplier ?? '*'}）不存在或不能完整落片。`);
  }
  return matches[0]; // 同帧多倍率且未指定时，按工单枚举顺序取首个。
}

/**
 * 组装有效句行并应用人工/已确定决定。
 * locked.kind='confirm' 的句子强制落在 locked.option；'skip' 强制不搬。
 */
export function buildRows({sentences, items, decisions = new Map(), oldAudio, filmAudio}) {
  const itemById = new Map(items.map((item) => [item.id, item]));
  for (const sentence of sentences) {
    if (!itemById.has(sentence.id)) throw new Error(`工单缺少句 ${sentence.id} 的逐句条目。`);
  }
  for (const item of items) {
    if (!sentences.some((sentence) => sentence.id === item.id)) {
      throw new Error(`工单条目 ${item.id} 在旧句清单中没有对应身份。`);
    }
  }
  for (const id of decisions.keys()) {
    if (!sentences.some((sentence) => sentence.id === id)) {
      throw new Error(`人工决定作用于未知原句身份：${id}`);
    }
  }

  const rows = [];
  let uidCount = 0;
  for (const sentence of sentences) {
    const item = itemById.get(sentence.id);
    const scored = scoreSentence(item, sentence, oldAudio, filmAudio, uidCount);
    uidCount = scored.nextUid;
    const row = {
      id: sentence.id,
      order: sentence.order,
      sentence,
      item,
      allOptions: scored.options,
      choices: [],
      forcedPlace: false,
      locked: null,
    };
    const decision = decisions.get(sentence.id);
    if (decision?.action === 'skip') {
      row.locked = {kind: 'skip'};
    } else if (decision?.action === 'confirm') {
      const option = matchDecisionOption(row, decision);
      row.locked = {kind: 'confirm', option};
      row.forcedPlace = true;
      row.choices = [option]; // 人工确认可覆盖容限，但不能突破完整落片硬约束。
    } else {
      row.choices = scored.options.filter((option) => option.eligible);
    }
    rows.push(row);
  }

  // 两个人工确认之间也必须依旧序、不重叠（固定决定互相冲突时直接拒绝重算）。
  const confirmedLocks = rows.filter((row) => row.locked?.kind === 'confirm');
  for (let i = 1; i < confirmedLocks.length; i++) {
    const previous = confirmedLocks[i - 1];
    const current = confirmedLocks[i];
    if (previous.order > current.order) {
      throw new Error(`人工确认次序违反旧序：${previous.id} 在 ${current.id} 之后。`);
    }
    if (previous.locked.option.end > current.locked.option.frame) {
      throw new Error(`人工确认区间重叠：句 ${previous.id} [${previous.locked.option.frame},${previous.locked.option.end}) 与句 ${current.id} [${current.locked.option.frame},${current.locked.option.end})。`);
    }
  }
  return {rows, uidCount};
}

/**
 * 在有效句行上求解最大句数安排，并计算分辨差带内的落点投影与自动裁决。
 */
export function analyzeRows(rows, resolution = 1e-9) {
  const n = rows.length;
  const optionByUid = new Map();
  for (const row of rows) for (const option of row.choices) optionByUid.set(option.uid, option);

  const compatiblePrefix = (states, frame) => {
    let best = null;
    for (const [stateKey, pair] of states) {
      if (stateKey !== NONE) {
        const previous = optionByUid.get(stateKey);
        if (!previous || previous.end > frame) continue; // 半开区间不重叠。
      }
      best = lexBetter(best, pair);
    }
    return best;
  };

  // forward[i]：处理完前 i 句后的状态表。键为 null（无已放段）或最后一段选项 uid。
  const forward = [new Map([[NONE, ZERO]])];
  for (let i = 0; i < n; i++) {
    const row = rows[i];
    const previousStates = forward[i];
    const next = new Map();
    const merge = (key, pair) => {
      const existing = next.get(key);
      next.set(key, existing ? lexBetter(existing, pair) : pair);
    };
    // 跳过本句（强制确认句不允许跳过）。
    if (!row.forcedPlace) {
      for (const [key, pair] of previousStates) merge(key, pair);
    }
    // 放置本句的某个候选。
    for (const choice of row.choices) {
      const prefix = compatiblePrefix(previousStates, choice.frame);
      if (prefix === null) continue;
      merge(choice.uid, addPair(prefix, choice));
    }
    forward.push(next);
  }

  let optimum = null;
  for (const pair of forward[n].values()) optimum = lexBetter(optimum, pair);
  if (optimum === null) {
    throw new Error('固定人工决定互相冲突，不存在满足不重叠约束的安排。');
  }
  const maxMoved = optimum.count;
  const optimalDistance = optimum.cost;
  const band = optimalDistance + resolution;

  // 后缀 DP：suffix(i, boundary) 返回第 i..n-1 句在前段结束于 boundary 下的最优对，不可达为 null。
  const suffixCache = new Map();
  function suffix(i, boundary) {
    const cacheKey = `${i}\u0000${boundary === null ? 'none' : boundary}`;
    const cached = suffixCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const row = i < n ? rows[i] : null;
    let best = null;
    if (row && !row.forcedPlace) best = suffix(i + 1, boundary); // 跳过本句。
    if (row) {
      for (const choice of row.choices) {
        if (boundary !== null && choice.frame < boundary) continue;
        const tail = suffix(i + 1, choice.end);
        if (tail === null) continue;
        best = lexBetter(best, addPair(tail, choice));
      }
    } else {
      best = ZERO;
    }
    suffixCache.set(cacheKey, best);
    return best;
  }

  // 每个选项 / 每句 skip 在 ℰ 中的可行性投影。
  const assignment = new Map();
  const skipInBand = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    const row = rows[i];
    // 本句 skip：前缀状态保持，再接后缀。
    let bestSkip = null;
    for (const [stateKey, prefixPair] of forward[i]) {
      const boundary = stateKey === NONE ? null : optionByUid.get(stateKey).end;
      const tail = suffix(i + 1, boundary);
      if (tail === null) continue;
      bestSkip = lexBetter(bestSkip, {count: prefixPair.count + tail.count, cost: prefixPair.cost + tail.cost});
    }
    skipInBand[i] = bestSkip !== null && bestSkip.count === maxMoved && bestSkip.cost <= band;

    for (const choice of row.choices) {
      const prefix = compatiblePrefix(forward[i], choice.frame);
      const tail = suffix(i + 1, choice.end);
      let possible = false;
      let through = null;
      if (prefix !== null && tail !== null) {
        through = {
          count: prefix.count + 1 + tail.count,
          cost: prefix.cost + choice.distance + tail.cost,
        };
        possible = through.count === maxMoved && through.cost <= band;
      }
      assignment.set(choice.uid, {through, possible});
    }
  }

  // 重建一个确定性的最优安排（并列取枚举顺序靠前分支）。
  const bestPicks = [];
  (function reconstruct(i, boundary) {
    if (i >= n) return;
    const row = rows[i];
    let bestPair = row.forcedPlace ? null : suffix(i + 1, boundary);
    let mode = row.forcedPlace ? null : 'skip';
    let chosen = null;
    for (const choice of row.choices) {
      if (boundary !== null && choice.frame < boundary) continue;
      const tail = suffix(i + 1, choice.end);
      if (tail === null) continue;
      const pair = addPair(tail, choice);
      if (lexBetter(pair, bestPair) === pair) {
        bestPair = pair;
        mode = 'place';
        chosen = choice;
      }
    }
    if (mode === 'place') {
      bestPicks.push({id: row.id, uid: chosen.uid});
      reconstruct(i + 1, chosen.end);
    } else {
      reconstruct(i + 1, boundary);
    }
  })(0, null);

  // 对未锁定（自由）句做“ℰ 中投影唯一区间”裁决。
  const auto = [];
  const projections = [];
  rows.forEach((row, i) => {
    if (row.locked) return;
    const possibleChoices = row.choices.filter((choice) => assignment.get(choice.uid)?.possible);
    const projection = {
      id: row.id,
      skipPossible: skipInBand[i],
      choices: possibleChoices.map((choice) => ({
        uid: choice.uid, frame: choice.frame, multiplier: choice.multiplier,
        length: choice.length, end: choice.end, distance: choice.distance,
      })),
    };
    projections.push(projection);
    if (!skipInBand[i] && possibleChoices.length === 1) {
      auto.push({id: row.id, option: possibleChoices[0], projection});
    }
  });

  return {maxMoved, optimalDistance, resolution, band, bestPicks, auto, projections, assignment, rows};
}
