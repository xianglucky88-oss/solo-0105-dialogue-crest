// 末代母带多代增益链的精确求解器。
//
// 决策：每一代从工单给定的有限档网格中选一个整段双路共用增益档。
// 约束（逐代）：全片绝对峰上限、截平帧上限（双路同帧只计一次）、
// 指定代次/声道保护窗的实码绝对值；末代另需各要求声道的有效窗 RMS 区间。
// 目标（字典序）：1) 各代截平帧总数最小；2) 所要求声道末代码值 RMS 对目标偏差和最小。
//
// 搜索：对档序列做穷举 DFS（档数/代数由工单决定），每条序列的整数码级联
// 都被精确模拟；违反任一代硬约束的分支不继续展开（这些序列不可能合法）。
// 不做目标剪枝，因此得到完整可行叶与“最小截平前沿”，最优性由穷尽枚举保证，
// 并由 bin/verify.js 的独立直接公式穷举再次确认。

import { buildTiers } from './pcm.js';
import { buildChannelWindows } from './windows.js';
import { evaluateSourceWindows, rmsOverWindows, dbfsFromCode } from './metrics.js';
import { buildTierLut, applyGeneration, checkGenerationConstraints, DEFAULT_BOUNDS } from './chain.js';

function validateOrder(order, audio) {
  if (!order || typeof order !== 'object') throw new Error('工单不是 JSON 对象。');
  if (order.schema !== 'dialogue-mastering-workorder/1') throw new Error('工单 schema 不被支持。');
  if (order.rate && order.rate !== audio.rate) throw new Error(`工单采样率 ${order.rate} 与原料 ${audio.rate} 不一致。`);
  if (order.channels && order.channels !== audio.channels) throw new Error('工单声道数与原料不一致。');
  if (!Array.isArray(order.generations) || order.generations.length === 0) throw new Error('工单没有任何代次机器。');
  if (!Array.isArray(order.requirements) || order.requirements.length === 0) {
    throw new Error('工单没有分路 RMS 要求。');
  }
  for (const req of order.requirements) {
    if (![0, 1].includes(req.channel)) throw new Error('RMS 要求的声道标记无效。');
    for (const k of ['rmsMinCode', 'rmsMaxCode', 'rmsTargetCode']) {
      if (!Number.isFinite(req[k])) throw new Error(`声道 ${req.channel} 的 ${k} 必须是有限数。`);
    }
    if (req.rmsMinCode > req.rmsMaxCode) throw new Error(`声道 ${req.channel} RMS 区间上下界颠倒。`);
  }
}

export function solveOrder(order, audio, options = {}) {
  const startedAt = Date.now();
  validateOrder(order, audio);
  const bounds = order.quantization?.codeBounds
    ? { min: order.quantization.codeBounds[0], max: order.quantization.codeBounds[1] }
    : DEFAULT_BOUNDS;
  const tieRule = order.quantization?.tieRule ?? 'half-step-away-from-zero';
  if (tieRule !== 'half-step-away-from-zero') throw new Error('仅支持半步远离零舍入规则。');

  // 1) 同路合并、划窗、源窗有效性（身份固定到收货）。
  const channelWindows = buildChannelWindows(order, audio);
  const analysis = evaluateSourceWindows(order, audio, channelWindows);

  // 2) 分路有效窗数量预检；缺有效窗的要求声道直接无解。
  const preRejections = [];
  for (const req of order.requirements) {
    const valid = analysis.validByChannel.get(req.channel);
    const minWindows = req.minValidWindows ?? 1;
    if (valid.length < minWindows) {
      preRejections.push({
        channel: req.channel,
        reason: `声道 ${req.channel === 0 ? 'L' : 'R'} 有效窗 ${valid.length} 个，少于要求的 ${minWindows} 个。`,
      });
    }
  }
  if (preRejections.length) {
    return {
      feasible: false,
      rejection: { stage: 'source-windows', reasons: preRejections },
      analysis: serializeAnalysis(order, audio, channelWindows, analysis),
      stats: { elapsedMs: Date.now() - startedAt },
    };
  }

  // 3) 每代的有限档与变换 LUT。
  const generations = order.generations.map((gen, gi) => {
    const tiers = buildTiers(gen.ladder);
    const luts = tiers.map((tier) => buildTierLut(tier, bounds));
    return { gen, gi, tiers, luts };
  });
  const sequenceSpace = generations.reduce((n, g) => n * g.tiers.length, 1);

  // 4) 穷举 DFS：只按逐代硬约束剪枝（约束不过的序列不可能合法），
  //    不做目标 incumbent 剪枝，以给出完整可行叶与最小截平前沿。
  let best = null; // {key:[clips,dev], totalClipFrames, devSum, finalChannels, path}
  let optimalTieCount = 0;
  const feasibleCandidates = []; // 全部满足末代 RMS 区间的叶（紧凑摘要）
  const stats = {
    sequenceSpace,
    edgesEvaluated: 0,
    constraintRejectedEdges: 0,
    leavesReached: 0,
    feasibleLeaves: 0,
  };

  function finalEvaluation(path, totalClipFrames, seqIndices) {
    stats.leavesReached++;
    const finalCodes = path[path.length - 1].step.codes;
    const channelsOut = {};
    let devSum = 0;
    let inRangeAll = true;
    for (const req of order.requirements) {
      const windows = analysis.validByChannel.get(req.channel);
      const rms = rmsOverWindows(finalCodes, audio.channels, req.channel, windows);
      const within = rms >= req.rmsMinCode && rms <= req.rmsMaxCode;
      if (!within) inRangeAll = false;
      const weight = Number.isFinite(req.weight) ? req.weight : 1;
      const deviation = Math.abs(rms - req.rmsTargetCode) * weight;
      devSum += deviation;
      channelsOut[req.channel] = {
        channel: req.channel,
        label: req.channel === 0 ? 'L' : 'R',
        validWindowCount: windows.length,
        validFrameCount: windows.reduce((s, w) => s + w.end - w.start, 0),
        rmsCode: rms,
        rmsDbfs: dbfsFromCode(rms),
        rmsMinCode: req.rmsMinCode,
        rmsMaxCode: req.rmsMaxCode,
        rmsTargetCode: req.rmsTargetCode,
        weight,
        deviation,
        withinRange: within,
      };
    }
    if (!inRangeAll) return;
    stats.feasibleLeaves++;
    const key = [totalClipFrames, devSum];
    feasibleCandidates.push({
      seq: seqIndices.slice(),
      gainsDb: path.map((r) => r.db),
      totalClipFrames,
      devSum,
      rms: Object.fromEntries(Object.entries(channelsOut).map(([c, v]) => [c, v.rmsCode])),
    });
    if (!best) {
      best = { key, totalClipFrames, devSum, finalChannels: channelsOut, path: path.slice() };
      optimalTieCount = 1;
    } else if (key[0] < best.key[0] || (key[0] === best.key[0] && key[1] < best.key[1])) {
      best = { key, totalClipFrames, devSum, finalChannels: channelsOut, path: path.slice() };
      optimalTieCount = 1;
    } else if (key[0] === best.key[0] && key[1] === best.key[1]) {
      optimalTieCount++;
    }
  }

  function dfs(gi, state, cumClips, path, seqIndices) {
    if (gi === generations.length) {
      finalEvaluation(path, cumClips, seqIndices);
      return;
    }
    const { gen, tiers, luts } = generations[gi];
    for (let ti = 0; ti < tiers.length; ti++) {
      stats.edgesEvaluated++;
      const step = applyGeneration(state, audio.channels, tiers[ti], luts[ti], bounds, { collectFrames: true });
      const check = checkGenerationConstraints(gen, step, audio);
      if (!check.ok) {
        stats.constraintRejectedEdges++;
        continue;
      }
      path.push({ gi, genId: gen.id, tierIndex: ti, db: tiers[ti].db, multiplier: tiers[ti].multiplier, step, check });
      seqIndices.push(ti);
      dfs(gi + 1, step.codes, cumClips + step.clipFrames, path, seqIndices);
      seqIndices.pop();
      path.pop();
    }
  }

  dfs(0, audio.codes, 0, [], []);
  stats.elapsedMs = Date.now() - startedAt;

  const minClip = feasibleCandidates.reduce((m, c) => Math.min(m, c.totalClipFrames), Infinity);
  const lexSeq = (a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
  };
  const clipOptimal = feasibleCandidates
    .filter((c) => c.totalClipFrames === minClip)
    .sort((a, b) => a.devSum - b.devSum || lexSeq(a.seq, b.seq));
  const frontier = {
    minClipTotalFrames: Number.isFinite(minClip) ? minClip : null,
    clipOptimalCount: clipOptimal.length,
    clipOptimal: clipOptimal.map((c) => ({
      sequenceTierIndices: c.seq,
      gainsDb: c.gainsDb,
      totalClipFrames: c.totalClipFrames,
      rmsDeviationSumCode: c.devSum,
      rmsCode: c.rms,
    })),
  };

  const analysisOut = serializeAnalysis(order, audio, channelWindows, analysis);

  if (!best) {
    return {
      feasible: false,
      rejection: {
        stage: 'optimization',
        reason: '全部有限档序列均不满足逐代硬约束或末代 RMS 区间，按工单拒收。',
        stats,
      },
      analysis: analysisOut,
      stats,
    };
  }

  return {
    feasible: true,
    best,
    optimalTieCount,
    frontier,
    stats,
    analysis: analysisOut,
    bounds,
    tieRule,
    elapsedMs: stats.elapsedMs,
  };
}

// 把窗分析转成可 JSON 序列化的报告结构。
export function serializeAnalysis(order, audio, channelWindows, analysis) {
  const channels = {};
  for (const c of [0, 1]) {
    const bundle = channelWindows.get(c);
    channels[c] = {
      label: c === 0 ? 'L' : 'R',
      mergedRegions: bundle.regions.map((r) => ({
        id: r.id, startFrame: r.start, endFrame: r.end,
        startSeconds: r.start / audio.rate, endSeconds: r.end / audio.rate,
      })),
      windows: analysis.records.get(c).map((w) => ({
        id: w.index,
        startFrame: w.start, endFrame: w.end,
        startSeconds: w.start / audio.rate, endSeconds: w.end / audio.rate,
        speaker: w.speaker,
        speakerRmsCode: w.rmsCode,
        speakerDb: w.db,
        otherRmsCode: w.otherRmsCode,
        otherDb: w.otherDb,
        energyRatio: Number.isFinite(w.ratio) ? w.ratio : null,
        gatePass: w.gatePass,
        ratioPass: w.ratioPass,
        valid: w.valid,
        rejectReasons: w.rejectReasons,
      })),
      validWindowCount: analysis.validByChannel.get(c).length,
      validFrameCount: analysis.validByChannel.get(c).reduce((s, w) => s + w.end - w.start, 0),
    };
  }
  return { floorDb: analysis.floorDb, ratioMultiple: analysis.multiple, channels };
}

// 把最优路径整理成报告用的逐代轨迹（剔除 Int16Array 状态）。
export function serializeTrace(bestPath, audio) {
  return bestPath.map((rec) => ({
    generation: rec.genId,
    generationIndex: rec.gi + 1,
    tierIndex: rec.tierIndex,
    gainDb: rec.db,
    multiplier: rec.multiplier,
    peakCode: rec.step.peak,
    peakDbfs: rec.step.peakDbfs,
    peakFrame: rec.step.peakFrame,
    peakChannel: rec.step.peakChannel,
    peakSeconds: rec.step.peakFrame / audio.rate,
    clipFrames: rec.step.clipFrames,
    clippedFrames: rec.step.clippedFrames,
    constraints: {
      ok: rec.check.ok,
      violations: rec.check.violations,
      protections: rec.check.protections.map((p) => ({
        id: p.id, channel: p.channel,
        startSeconds: p.seconds.start, endSeconds: p.seconds.end,
        requiredAbsCode: p.requiredAbsCode, actualAbsCode: p.actualAbsCode,
        atFrame: p.atFrame, pass: p.pass,
      })),
    },
  }));
}
