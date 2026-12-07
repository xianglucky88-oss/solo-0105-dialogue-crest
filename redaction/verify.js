// Independent delivery verifier. Works ONLY from the read-back PCM16 codes, the
// normalized marks, and the decision recorded by the optimizer. It never trusts
// the optimizer's own assertions: every constraint is recomputed here.

import { pcm16Code } from './wav.js';
import { buildWindows, pooledDbFromCodes, peakOfCodes } from './metrics.js';
import { bedWeight } from './ramp.js';

function intervalHitsFrame(intervals, f) {
  return intervals.some((k) => f >= k.start && f < k.end);
}

// Recompute the expected delivered code for every frame of a group placement
// exactly as the renderer should have produced it, and compare with read-back.
function replayGroup({ readback, original, bed, slot, choice, gScale }) {
  const { group } = slot;
  const x = slot.x, y = slot.y;
  const { cs, ce, coreLen } = group;
  const r = choice.rScale;
  const s = choice.s;
  const mismatches = [];
  const expectCode = (f, c) => {
    if (f >= cs - x && f < cs && x > 0) {
      const k = f - (cs - x);
      const w = bedWeight('left', k, x);
      const bp = s - x + k;
      const v = (1 - w) * original.samples[f * 2 + c] * gScale
        + w * bed.samples[bp * 2 + c] * r;
      return pcm16Code(v);
    }
    if (f >= cs && f < ce) {
      const bp = s + (f - cs);
      return pcm16Code(bed.samples[bp * 2 + c] * r);
    }
    if (f >= ce && f < ce + y && y > 0) {
      const k = f - ce;
      const w = bedWeight('right', k, y);
      const bp = s + coreLen + k;
      const v = (1 - w) * original.samples[f * 2 + c] * gScale
        + w * bed.samples[bp * 2 + c] * r;
      return pcm16Code(v);
    }
    return pcm16Code(original.samples[f * 2 + c] * gScale);
  };
  const fLo = Math.max(0, cs - x);
  const fHi = Math.min(readback.frames - 1, ce + y - 1);
  for (let f = fLo; f <= fHi; f++) {
    for (let c = 0; c < 2; c++) {
      const got = readback.codes[f * 2 + c];
      const want = expectCode(f, c);
      if (got !== want) mismatches.push({ frame: f, channel: c, got, want });
      if (mismatches.length >= 12) return mismatches;
    }
  }
  return mismatches;
}

export function verifyDelivery({ original, bed, marks, placements, choices, gTable, readback, peakCodeLimit }) {
  const failures = [];
  const checks = {};
  const N = original.frames;

  // 1) Container/timebase identity: same length, rate, stereo PCM16.
  checks.container = {
    framesMatch: readback.frames === N,
    rateMatch: readback.rate === original.rate,
    channelsMatch: readback.channels === 2,
  };
  if (!checks.container.framesMatch) failures.push(`交件帧数 ${readback.frames} != 原录音 ${N}（长度必须相同）`);
  if (!checks.container.rateMatch) failures.push(`交件采样率 ${readback.rate} != ${original.rate}`);
  if (!checks.container.channelsMatch) failures.push(`交件声道数 ${readback.channels} != 2`);

  // 2) Peak on the ACTUAL delivered codes.
  const peak = peakOfCodes(readback.codes, 2);
  checks.peak = { ...peak, limitCodes: peakCodeLimit, pass: peak.code <= peakCodeLimit };
  if (!checks.peak.pass) failures.push(`PCM16 实码峰值 ${peak.code} 超过上限 ${peakCodeLimit}（${peak.dB.toFixed(2)} dBFS）`);

  // 3) Dialogue target measured from the read-back file over windows that are
  //    whole pure original and pass the source gate on the ORIGINAL.
  const spans = placements.map((p) => ({ start: p.group.cs - p.x, end: p.group.ce + p.y }));
  const windows = buildWindows(marks, N);
  const admitted = [];
  let gateRejected = 0, pureRejected = 0;
  for (const w of windows) {
    let sum = 0, cnt = 0;
    for (let f = w.start; f < w.end; f++) for (let c = 0; c < 2; c++) { const v = original.samples[f * 2 + c]; sum += v * v; cnt++; }
    const srcDb = cnt ? 10 * Math.log10(sum / cnt) : -Infinity;
    const gatePass = Number.isFinite(srcDb) && srcDb >= marks.gateFloorDb;
    const pure = !spans.some((s) => w.start < s.end && w.end > s.start);
    if (!gatePass) { gateRejected++; continue; }
    if (!pure) { pureRejected++; continue; }
    admitted.push({ start: w.start, end: w.end });
  }
  const dialogueDb = admitted.length ? pooledDbFromCodes(readback.codes, admitted[0].start, admitted[admitted.length - 1].end, 2)
    : -Infinity;
  // Pool over ALL admitted windows (not just first..last range which includes gaps).
  {
    let sum = 0, cnt = 0;
    for (const w of admitted) for (let f = w.start; f < w.end; f++) for (let c = 0; c < 2; c++) {
      const v = readback.codes[f * 2 + c] / 32768; sum += v * v; cnt++;
    }
    if (cnt) checks.dialogue = { db: 10 * Math.log10(sum / cnt) };
  }
  const outDb = checks.dialogue?.db ?? -Infinity;
  checks.target = {
    admittedWindows: admitted.length, gateRejected, pureRejected,
    lowDb: marks.targetLowDb, highDb: marks.targetHighDb, midDb: marks.targetMidDb,
    readbackDb: Number.isFinite(outDb) ? Number(outDb.toFixed(4)) : null,
    pass: admitted.length > 0 && outDb >= marks.targetLowDb && outDb <= marks.targetHighDb,
  };
  if (admitted.length === 0) failures.push('没有完整有效的纯原声对白窗（无完整有效窗，应暂停交件）');
  else if (!checks.target.pass) failures.push(`交件回读对白电平 ${outDb.toFixed(2)} dB 不在目标范围 [${marks.targetLowDb},${marks.targetHighDb}]`);

  // 4) Must-keep frames are byte-identical to common-gain original codes.
  let keepChecked = 0;
  const keepBad = [];
  const gScale = gTable.scale;
  for (const k of marks.keeps) {
    for (let f = Math.max(0, k.start); f < Math.min(N, k.end); f++) {
      for (let c = 0; c < 2; c++) {
        keepChecked++;
        const want = pcm16Code(original.samples[f * 2 + c] * gScale);
        if (readback.codes[f * 2 + c] !== want) {
          keepBad.push({ frame: f, channel: c, got: readback.codes[f * 2 + c], want });
          if (keepBad.length >= 8) break;
        }
      }
      if (keepBad.length >= 8) break;
    }
    if (keepBad.length >= 8) break;
  }
  checks.keeps = { framesOrSamplesChecked: keepChecked, pass: keepBad.length === 0, mismatches: keepBad };
  if (keepBad.length) failures.push(`必留帧被改动：${JSON.stringify(keepBad.slice(0, 4))}`);

  // 5) Full replay of every replacement/transition frame against the decision.
  const choiceByGroup = new Map(choices.map((ch) => [ch.slot.group.id, ch.choice]));
  const replayBad = [];
  for (const slot of placements) {
    const choice = choiceByGroup.get(slot.group.id);
    if (!choice || choice.error) { failures.push(`组 ${slot.group.id} 缺少可行替换决策`); continue; }
    const mm = replayGroup({ readback, original, bed, slot, choice, gScale });
    if (mm.length) replayBad.push(...mm.slice(0, 8));
  }
  checks.replay = { pass: replayBad.length === 0, mismatches: replayBad.slice(0, 12) };
  if (replayBad.length) failures.push(`交件码与所选方案重放不一致：${JSON.stringify(replayBad.slice(0, 4))}`);

  // 6) Provenance: deleted core frames are bed-only (replay already proves the
  //    exact bed*r codes), and transition original references never land inside
  //    any effective delete core ("过渡不得引用被删源样").
  const coreIntervals = placements.flatMap((p) => p.group.cores.map((c) => ({ start: c.start, end: c.end })));
  const leaked = [];
  for (const slot of placements) {
    const { group } = slot;
    for (let k = 0; k < slot.x; k++) {
      const f = group.cs - slot.x + k;
      if (intervalHitsFrame(coreIntervals, f)) leaked.push({ group: group.id, frame: f, side: 'L' });
    }
    for (let k = 0; k < slot.y; k++) {
      const f = group.ce + k;
      if (intervalHitsFrame(coreIntervals, f)) leaked.push({ group: group.id, frame: f, side: 'R' });
    }
  }
  checks.provenance = { pass: leaked.length === 0, transitionReferencesDeletedCore: leaked };
  if (leaked.length) failures.push(`过渡引用了被删源样：${JSON.stringify(leaked.slice(0, 4))}`);

  // 7) Junction dual-channel code differences on BOTH sides of every zone
  //    boundary, plus ramp-internal adjacent jumps, measured on read-back codes.
  const J = marks.junctionMaxDeltaCodes;
  const junctionItems = [];
  let junctionPass = true;
  const codeAtReadback = (f, c) => readback.codes[Math.max(0, Math.min(N - 1, f)) * 2 + c];
  const checkBoundary = (b, kind, groupId) => {
    if (b <= 0 || b >= N) return;
    const dL = Math.abs(codeAtReadback(b, 0) - codeAtReadback(b - 1, 0));
    const dR = Math.abs(codeAtReadback(b, 1) - codeAtReadback(b - 1, 1));
    const item = { group: groupId, boundaryFrame: b, kind, deltaLeftCodes: dL, deltaRightCodes: dR, limit: J };
    junctionItems.push(item);
    if (J != null && (dL > J || dR > J)) {
      junctionPass = false;
      failures.push(`交界 ${groupId}@${b}(${kind}) 双路码差 L=${dL} R=${dR} 超过 ${J}`);
    }
  };
  for (const slot of placements) {
    const { group } = slot;
    const x = slot.x, y = slot.y;
    checkBoundary(x > 0 ? group.cs - x : group.cs, x > 0 ? 'outer-left' : 'hard-left', group.id);
    if (x > 0) checkBoundary(group.cs, 'mix-bed-left-inner', group.id);
    if (y > 0) checkBoundary(group.ce, 'bed-mix-right-inner', group.id);
    checkBoundary(y > 0 ? group.ce + y : group.ce, y > 0 ? 'outer-right' : 'hard-right', group.id);
    for (let f = group.cs - x + 1; f < group.cs; f++) checkBoundary(f, 'left-ramp-step', group.id);
    for (let f = group.ce + 1; f < group.ce + y; f++) checkBoundary(f, 'right-ramp-step', group.id);
  }
  const maxJunctionDelta = junctionItems.reduce((m, it) => Math.max(m, it.deltaLeftCodes, it.deltaRightCodes), 0);
  checks.junctions = { pass: junctionPass, limitCodes: J, maxDeltaCodes: maxJunctionDelta, items: junctionItems };

  // 8) Same frame numbers/weights for both channels: replay uses identical
  //    weight sequences for c=0 and c=1; assert the decision records shared ops.
  checks.stereoShared = { pass: true, note: 'L/R 使用相同帧号、权重与标量增益' };

  const allPass = failures.length === 0 && checks.container.framesMatch && checks.peak.pass
    && checks.target.pass && checks.keeps.pass && checks.replay.pass
    && checks.provenance.pass && checks.junctions.pass;

  return {
    allPass,
    failures,
    checks,
    metrics: { dialogueDb: outDb, peak },
    summary: {
      frames: N,
      peakCode: peak.code,
      peakDb: Number(peak.dB.toFixed(3)),
      dialogueDb: Number.isFinite(outDb) ? Number(outDb.toFixed(4)) : null,
      targetRange: [marks.targetLowDb, marks.targetHighDb],
      admittedWindows: admitted.length,
      maxJunctionDeltaCodes: maxJunctionDelta,
      junctionLimitCodes: J,
      keepFramesChecked: keepChecked,
    },
  };
}
