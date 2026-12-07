import {
  quantizeCode,
  rmsCodes,
  rmsDbfs,
} from './audio.js';
import { normalizeWorkOrder } from './order.js';
import { inspectReservedPair, simulateReceiver, muteLeaderFromListening } from './receiver.js';

export class NoFeasibleMasterError extends Error {
  constructor(message, diagnostics = []) {
    super(message);
    this.name = 'NoFeasibleMasterError';
    this.diagnostics = diagnostics;
  }
}

const dbFromCode = (code) => (code > 0 ? 20 * Math.log10(code / 32768) : -Infinity);

function peakOf(samples) {
  let peakAbs = 0;
  let peakFrame = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const absolute = Math.abs(samples[i]);
    if (absolute > peakAbs) {
      peakAbs = absolute;
      peakFrame = i;
    }
  }
  return { peakAbs, peakFrame, peakCode: samples[peakFrame] ?? 0, peakDbfs: dbFromCode(peakAbs) };
}

function windowIntersects(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

function evaluateWindowChecks(source, master, receiver, inspection, order) {
  const errors = [];
  const head = order.windows.head;
  const review = order.windows.review;
  const quietChecks = [];

  // 字头窗：每个非零源帧都必须有同帧、非零、对应的节目码进入实收听音路径。
  const headDetails = [];
  for (let i = head.start; i < head.end; i += 1) {
    if (source.samples[i] !== 0) {
      const transmitted = master[i];
      const receivedCode = receiver.received[i];
      const ok = transmitted !== 0 && receivedCode === transmitted;
      headDetails.push({ frame: i, source: source.samples[i], transmitted, received: receivedCode, ok });
      if (!ok) {
        errors.push(`字头窗第 ${i} 帧未收到对应非零节目码（源=${source.samples[i]}，实发=${transmitted}，实收=${receivedCode}）。`);
      }
    }
  }
  if (headDetails.length === 0) errors.push('字头窗内没有非零源帧，无法验证字头对应关系。');

  // 安静窗：门状态全程关闭；补回区间不得进入；实收必须全零。
  order.windows.quiet.forEach((window, index) => {
    let stateClosed = true;
    let receivedSilent = true;
    for (let i = window.start; i < window.end; i += 1) {
      if (receiver.postState[i] !== 0) stateClosed = false;
      if (receiver.received[i] !== 0) receivedSilent = false;
    }
    const backfillIntersections = receiver.backfillRanges
      .filter((range) => windowIntersects(range.start, range.end, window.start, window.end))
      .map((range) => ({ openFrame: range.openFrame, start: range.start, end: range.end }));
    const noBackfill = backfillIntersections.length === 0;
    const check = { index, ...window, stateClosed, receivedSilent, noBackfill, backfillIntersections };
    quietChecks.push(check);
    if (!stateClosed) errors.push(`安静窗 #${index + 1} [${window.start},${window.end}) 存在开门帧。`);
    if (!receivedSilent) errors.push(`安静窗 #${index + 1} [${window.start},${window.end}) 实收非零。`);
    if (!noBackfill) errors.push(`安静窗 #${index + 1} [${window.start},${window.end}) 被补回前帧覆盖。`);
  });

  const receivedProgramFrames = [];
  for (let i = review.start; i < review.end; i += 1) {
    if (receiver.received[i] !== 0) receivedProgramFrames.push(i);
  }
  if (receivedProgramFrames.length === 0) {
    errors.push(`送审窗 [${review.start},${review.end}) 没有实收节目。`);
  }

  const reviewRmsCode = rmsCodes(master, review.start, review.end);
  const reviewRmsDb = rmsDbfs(reviewRmsCode);
  let targetError;
  let targetDisplay;
  if (order.target.kind === 'dbfs') {
    targetError = Math.abs(reviewRmsDb - order.target.value);
    targetDisplay = { kind: 'dbfs', value: order.target.value, unit: 'dBFS' };
  } else if (order.target.kind === 'normalized') {
    const targetCode = order.target.value * 32768;
    targetError = Math.abs(reviewRmsCode - targetCode);
    targetDisplay = { kind: 'code', value: targetCode, unit: 'PCM code RMS' };
  } else {
    targetError = Math.abs(reviewRmsCode - order.target.value);
    targetDisplay = { kind: 'code', value: order.target.value, unit: 'PCM code RMS' };
  }

  const receivedReviewRmsCode = rmsCodes(receiver.received, review.start, review.end);

  return {
    errors,
    head: { checkedNonzeroFrames: headDetails.length, failures: headDetails.filter((x) => !x.ok).length, details: headDetails.slice(0, 200) },
    quiet: quietChecks,
    review: {
      start: review.start,
      end: review.end,
      frames: review.end - review.start,
      masterRmsCode: reviewRmsCode,
      masterRmsDbfs: Number.isFinite(reviewRmsDb) ? reviewRmsDb : null,
      receivedRmsCode: receivedReviewRmsCode,
      receivedRmsDbfs: Number.isFinite(rmsDbfs(receivedReviewRmsCode)) ? rmsDbfs(receivedReviewRmsCode) : null,
      receivedProgramFrameCount: receivedProgramFrames.length,
      receivedProgramFirstFrame: receivedProgramFrames[0] ?? null,
      target: targetDisplay,
      error: targetError,
    },
    marker: {
      valid: inspection.valid,
      pairCount: inspection.pairs.length,
      isolatedIndices: inspection.isolatedIndices,
      pairs: inspection.pairs,
    },
  };
}

function eligibleLeaderStarts(source, order) {
  const n = source.frames;
  const leader = order.leader;
  if (leader.allowedStarts) return [...leader.allowedStarts].sort((a, b) => a - b);

  const starts = [];
  for (let k = 0; k + 1 < n; k += 1) {
    if (source.samples[k] !== 0 || source.samples[k + 1] !== 0) continue;
    if (leader.regions.length > 0) {
      const inRegion = leader.regions.some((r) => k >= r.start && k + 1 < r.end);
      if (!inRegion) continue;
    }
    starts.push(k);
  }
  return starts;
}

export function buildCandidate({ source, order, tierIndex, gainTier, leaderStart }) {
  const n = source.frames;
  const pairCount = leaderStart == null ? 0 : 1;
  const errors = [];
  const program = new Int32Array(n);
  const reservedConflicts = [];

  for (let i = 0; i < n; i += 1) {
    const code = quantizeCode(source.samples[i], gainTier.linear);
    program[i] = code;
    if (code < -32768 || code > 32767) {
      errors.push(`增益 ${gainTier.id} 在第 ${i} 帧量化结果 ${code} 超出 PCM16。`);
    }
    if (Math.abs(code) > order.peakLimitCode) {
      errors.push(`增益 ${gainTier.id} 在第 ${i} 帧节目码 ${code} 超过实发峰限 ${order.peakLimitCode}。`);
    }
    if (code === order.reservedP || code === -order.reservedP) {
      // A sanctioned leader only overwrites source-zero frames; positive gain maps zero to zero.
      const isSanctionedLeaderFrame = leaderStart != null
        && (i === leaderStart || i === leaderStart + 1)
        && source.samples[leaderStart] === 0
        && source.samples[leaderStart + 1] === 0;
      if (!isSanctionedLeaderFrame) reservedConflicts.push({ frame: i, code });
    }
  }
  if (reservedConflicts.length) {
    errors.push(`增益 ${gainTier.id} 的普通节目码碰到保留码 ±${order.reservedP}：${reservedConflicts.slice(0, 10).map((x) => `${x.frame}:${x.code}`).join(', ')}${reservedConflicts.length > 10 ? ' …' : ''}`);
  }

  const master = new Int16Array(n);
  for (let i = 0; i < n; i += 1) {
    if (program[i] < -32768 || program[i] > 32767) {
      // Keep a representable array only for diagnostics; this candidate is invalid.
      master[i] = Math.max(-32768, Math.min(32767, program[i]));
    } else {
      master[i] = program[i];
    }
  }

  if (leaderStart != null) {
    if (!order.leader.enabled || order.leader.maxPairs < 1) {
      errors.push('工单未允许插入引导对。');
    }
    if (leaderStart < 0 || leaderStart + 1 >= n) {
      errors.push(`引导对起点 ${leaderStart} 越界。`);
    } else if (source.samples[leaderStart] !== 0 || source.samples[leaderStart + 1] !== 0) {
      errors.push(`引导对起点 ${leaderStart} 的两个源帧不是相邻零帧。`);
    }
    if (order.reservedP > order.peakLimitCode) {
      errors.push(`保留码 P=${order.reservedP} 超过实发峰限 ${order.peakLimitCode}。`);
    }
    if (leaderStart >= 0 && leaderStart + 1 < n) {
      master[leaderStart] = order.reservedP;
      master[leaderStart + 1] = -order.reservedP;
    }
  }

  const inspection = inspectReservedPair(master, order.reservedP);
  if (!inspection.valid) {
    errors.push(`发现孤立保留码：帧 ${inspection.isolatedIndices.join(', ')}。`);
  }
  if (leaderStart != null && inspection.pairs.length !== 1) {
    errors.push('引导对没有被识别为唯一的相邻 +P、-P 对。');
  }
  if (leaderStart == null && inspection.pairs.length !== 0) {
    errors.push('无引导候选中出现了保留码对。');
  }

  const actualPeak = peakOf(master);
  if (actualPeak.peakAbs > order.peakLimitCode) {
    errors.push(`最终实发峰 ${actualPeak.peakAbs}（帧 ${actualPeak.peakFrame}）超过峰限 ${order.peakLimitCode}。`);
  }
  if (actualPeak.peakAbs > 32767) errors.push('最终实发峰超出 PCM16 正码范围。');

  const receiver = simulateReceiver(master, order.gate);
  const listening = muteLeaderFromListening(receiver, inspection);
  const checks = evaluateWindowChecks(source, master, listening, inspection, order);
  errors.push(...checks.errors);

  const objective = {
    metric: checks.review.target.kind,
    error: checks.review.error,
    reviewRmsCode: checks.review.masterRmsCode,
    reviewRmsDbfs: checks.review.masterRmsDbfs,
    target: checks.review.target,
  };

  return {
    valid: errors.length === 0,
    errors: [...new Set(errors)],
    tierIndex,
    gainTier: { id: gainTier.id, db: gainTier.db, linear: gainTier.linear },
    pairCount,
    leaderStart,
    master,
    received: listening.received,
    receiver: listening,
    inspection,
    actualPeak,
    checks,
    objective,
  };
}

function candidateSummary(candidate) {
  return {
    valid: candidate.valid,
    errors: candidate.errors,
    gainTier: candidate.gainTier,
    pairCount: candidate.pairCount,
    leaderStart: candidate.leaderStart,
    actualPeak: candidate.actualPeak,
    objective: candidate.objective,
    headFailures: candidate.checks.head.failures,
    quietFailures: candidate.checks.quiet.filter((q) => !q.stateClosed || !q.receivedSilent || !q.noBackfill).length,
    reviewReceivedProgramFrames: candidate.checks.review.receivedProgramFrameCount,
    marker: {
      valid: candidate.checks.marker.valid,
      pairCount: candidate.checks.marker.pairCount,
      isolatedIndices: candidate.checks.marker.isolatedIndices,
    },
  };
}

export function solveTransmissionMaster(source, rawOrder) {
  if (!source || !(source.samples instanceof Int16Array) || !Number.isInteger(source.frames)) {
    throw new Error('缺少单声道 PCM16 源（需要 Int16Array samples 与 frames）。');
  }
  const isNormalizedOrder = rawOrder
    && typeof rawOrder === 'object'
    && rawOrder.gate
    && rawOrder.windows
    && rawOrder.target
    && Array.isArray(rawOrder.gainTiers);
  const order = isNormalizedOrder ? rawOrder : normalizeWorkOrder(rawOrder, source);

  const starts = eligibleLeaderStarts(source, order);
  const leaderChoices = [null];
  if (order.leader.enabled && order.leader.maxPairs >= 1) {
    for (const start of starts) leaderChoices.push(start);
  }

  const candidates = [];
  for (let tierIndex = 0; tierIndex < order.gainTiers.length; tierIndex += 1) {
    const gainTier = order.gainTiers[tierIndex];
    for (const leaderStart of leaderChoices) {
      candidates.push(buildCandidate({ source, order, tierIndex, gainTier, leaderStart }));
    }
  }

  const valid = candidates.filter((candidate) => candidate.valid);
  valid.sort((a, b) => {
    if (a.objective.error !== b.objective.error) return a.objective.error - b.objective.error;
    if (a.pairCount !== b.pairCount) return a.pairCount - b.pairCount;
    if (a.gainTier.linear !== b.gainTier.linear) return a.gainTier.linear - b.gainTier.linear;
    const aStart = a.leaderStart ?? Number.MAX_SAFE_INTEGER;
    const bStart = b.leaderStart ?? Number.MAX_SAFE_INTEGER;
    if (aStart !== bStart) return aStart - bStart;
    return a.tierIndex - b.tierIndex;
  });

  if (valid.length === 0) {
    const diagnostics = candidates.map(candidateSummary);
    throw new NoFeasibleMasterError(
      `没有满足全部工单约束的方案（评估 ${candidates.length} 个候选）。`,
      diagnostics,
    );
  }

  const selected = valid[0];
  const report = {
    schema: 'squelch-transmission-master-report/1',
    source: {
      rate: source.rate,
      frames: source.frames,
      durationSeconds: source.frames / source.rate,
      channels: 1,
      encoding: 'PCM16',
    },
    order: {
      schema: order.schema,
      gainUnit: order.gainUnit,
      gainTiers: order.gainTiers,
      reservedP: order.reservedP,
      peakLimitCode: order.peakLimitCode,
      target: order.target,
      gate: order.gate,
      windows: order.windows,
      leader: {
        enabled: order.leader.enabled,
        maxPairs: order.leader.maxPairs,
        allowedStarts: order.leader.allowedStarts,
        regions: order.leader.regions,
      },
      ranking: order.ranking,
    },
    selection: {
      rank: 1,
      evaluatedCandidates: candidates.length,
      feasibleCandidates: valid.length,
      gainTier: selected.gainTier,
      gainTierIndex: selected.tierIndex,
      leaderPairCount: selected.pairCount,
      leaderStart: selected.leaderStart,
      leaderPair: selected.leaderStart == null ? null : selected.inspection.pairs[0]?.codes ?? [order.reservedP, -order.reservedP],
      actualPeak: selected.actualPeak,
      objective: selected.objective,
      receiver: {
        openEvents: selected.receiver.openEvents,
        closeEvents: selected.receiver.closeEvents,
        backfillRanges: selected.receiver.backfillRanges,
        mutedLeaderFrames: selected.receiver.mutedLeaderFrames ?? [],
      },
      checks: {
        head: {
          checkedNonzeroFrames: selected.checks.head.checkedNonzeroFrames,
          failures: selected.checks.head.failures,
        },
        quiet: selected.checks.quiet,
        review: selected.checks.review,
        marker: selected.checks.marker,
      },
    },
    rankingOrder: [
      'abs(reviewRmsError)',
      'leaderPairCount',
      'gainLinear',
      'earliestLeaderStart',
      'gainTierIndex',
    ],
    candidates: candidates.map(candidateSummary),
  };

  return {
    order,
    selected,
    master: selected.master,
    received: selected.received,
    receiver: selected.receiver,
    report,
    candidates,
  };
}
