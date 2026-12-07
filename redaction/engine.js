// Joint optimizer + renderer for the public audition redaction.
//
// Decision space (all finite / frame-accurate; both channels share frame
// numbers and weights):
//   - one global common gain g from marks.commonGainDb (original only)
//   - per replacement group: bed anchor start s (licensed contiguous bed),
//     replacement gain r from marks.replacementGainDb (bed only)
//   - per outer edge: integer transition length x/y in [0, cap]
//   - partition of effective delete cores into continuous-replacement groups
//     (conflict resolution: shorten transitions or fill the middle continuously)
//
// Objective (lexicographic, exactly as specified):
//   1) maximize pure-original frames  <=> minimize touched coverage C
//   2) among minimum-coverage solutions, minimize |read-back dialogue dB - mid|
//
// The search sweeps coverage levels C ascending and exhaustively enumerates the
// finite length assignments at each level (frame-accurate compositions). Heavy
// per-candidate work is memoized/precomputed; only candidates passing the exact
// target pre-filter and the group junction oracle are fully rendered and
// re-decoded for the independent verifier.

import { pcm16Code, codesFromSamples, writeWavBuffer, readWavBuffer } from './wav.js';
import { normalizeMarks } from './marks.js';
import { buildWindows, pooledDbFromSamples } from './metrics.js';
import { bedWeight } from './ramp.js';
import { verifyDelivery } from './verify.js';

const dBtoScale = (db) => Math.pow(10, db / 20);

// ---------------------------------------------------------------- timeline

// Merge raw must-delete segments (intersecting OR adjacent, half-open),
// retaining the edge caps belonging to the segments defining the outer edges.
export function mergeDeleteSegments(deletes) {
  const sorted = [...deletes].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const d of sorted) {
    const tail = merged[merged.length - 1];
    if (tail && d.start <= tail.end) {
      tail.end = Math.max(tail.end, d.end);
      if (d.start <= tail.start) tail.capLeft = d.capLeft;
      if (d.end >= tail.end) tail.capRight = d.capRight;
      tail.members.push(d);
    } else {
      merged.push({ start: d.start, end: d.end, capLeft: d.capLeft, capRight: d.capRight, members: [d] });
    }
  }
  return merged;
}

function subtractProtected(outer, protectedList) {
  let pieces = [{ start: outer.start, end: outer.end }];
  for (const k of protectedList) {
    const next = [];
    for (const p of pieces) {
      if (k.end <= p.start || k.start >= p.end) { next.push(p); continue; }
      if (k.start > p.start) next.push({ start: p.start, end: Math.min(k.start, p.end) });
      if (k.end < p.end) next.push({ start: Math.max(k.end, p.start), end: p.end });
    }
    pieces = next.filter((p) => p.end > p.start);
  }
  return pieces;
}

// Effective delete cores after carving must-keep frames out of merged deletes.
export function buildCores(marks, N) {
  const mergedDeletes = mergeDeleteSegments(marks.deletes);
  const keepIntervals = marks.keeps;
  const cores = [];
  for (const d of mergedDeletes) {
    if (d.start < 0 || d.end > N || d.start >= d.end) {
      throw new Error(`必删区间 [${d.start},${d.end}) 超出原录音帧范围 [0,${N})。`);
    }
    for (const k of keepIntervals) {
      if (k.start < 0 || k.end > N) throw new Error(`必留帧区间 [${k.start},${k.end}) 超出原录音帧范围。`);
    }
    const pieces = subtractProtected(d, keepIntervals);
    for (const p of pieces) {
      cores.push({
        start: p.start,
        end: p.end,
        parentStart: d.start,
        parentEnd: d.end,
        leftMarkCap: p.start === d.start ? (d.capLeft ?? Number.POSITIVE_INFINITY) : 0,
        rightMarkCap: p.end === d.end ? (d.capRight ?? Number.POSITIVE_INFINITY) : 0,
        preferredStart: d.members[0]?.preferredStart ?? null,
        startCandidates: d.members.flatMap((mm) => mm.startCandidates || []),
      });
    }
  }
  cores.sort((a, b) => a.start - b.start || a.end - b.end);
  if (cores.length === 0) throw new Error('必删区间被必留帧完全覆盖，没有可替换的删声帧。');
  return { mergedDeletes, cores };
}

function mergeAllowedBetween(cores, keeps, j) {
  const gapStart = cores[j].end;
  const gapEnd = cores[j + 1].start;
  return !keeps.some((k) => k.end > gapStart && k.start < gapEnd);
}

// Contiguous partitions of cores; merging across a boundary is allowed only
// when the gap contains no must-keep frame.
export function enumeratePartitions(cores, keeps) {
  const allowed = cores.slice(0, -1).map((_, j) => mergeAllowedBetween(cores, keeps, j));
  const partitions = [];
  const c = cores.length;
  for (let mask = 0; mask < (1 << (c - 1)); mask++) {
    let ok = true;
    for (let j = 0; j < c - 1; j++) if ((mask & (1 << j)) && !allowed[j]) { ok = false; break; }
    if (!ok) continue;
    const groups = [];
    let cur = [0];
    for (let j = 0; j < c - 1; j++) {
      if (mask & (1 << j)) cur.push(j + 1);
      else { groups.push(cur); cur = [j + 1]; }
    }
    groups.push(cur);
    partitions.push(groups.map((idxs, gi) => {
      const groupCores = idxs.map((i) => cores[i]);
      const cs = groupCores[0].start;
      const ce = groupCores[groupCores.length - 1].end;
      return {
        id: `p${partitions.length}-g${gi}`,
        coreIndexes: idxs,
        cores: groupCores,
        cs, ce,
        coreLen: ce - cs,
        leftCap: groupCores[0].leftMarkCap,
        rightCap: groupCores[groupCores.length - 1].rightMarkCap,
        preferredStart: groupCores.length === 1 ? groupCores[0].preferredStart : null,
        startCandidates: groupCores.length === 1 ? groupCores[0].startCandidates : [],
      };
    }));
  }
  return partitions;
}

function nearestKeepBoundary(keeps, frame, side, N) {
  if (side === 'left') {
    let boundary = 0;
    for (const k of keeps) if (k.end <= frame && k.end > boundary) boundary = k.end;
    return boundary;
  }
  let boundary = N;
  for (const k of keeps) if (k.start >= frame && k.start < boundary) boundary = k.start;
  return boundary;
}

// Attach geometric length domains (mark cap AND keep/file margins).
export function attachDomains(partition, keeps, N) {
  for (const g of partition) {
    const lb = nearestKeepBoundary(keeps, g.cs, 'left', N);
    const rb = nearestKeepBoundary(keeps, g.ce, 'right', N);
    const capL = g.leftCap == null ? Number.POSITIVE_INFINITY : g.leftCap;
    const capR = g.rightCap == null ? Number.POSITIVE_INFINITY : g.rightCap;
    g._xMax = Math.max(0, Math.min(capL, g.cs - lb, g.cs));
    g._yMax = Math.max(0, Math.min(capR, rb - g.ce, N - g.ce));
  }
}

// ------------------------------------------------------------ code tables

export function buildCodeTables(audio, gainDbList) {
  return gainDbList.map((db) => {
    const scale = dBtoScale(db);
    const codes = new Int16Array(audio.samples.length);
    for (let i = 0; i < audio.samples.length; i++) codes[i] = pcm16Code(audio.samples[i] * scale);
    return { db, scale, codes };
  });
}

function buildBedJumpTable(bq, J, bedFrames) {
  if (J == null) return null;
  const ok = new Uint8Array(bedFrames);
  for (let p = 1; p < bedFrames; p++) {
    const dl = Math.abs(bq.codes[p * 2] - bq.codes[(p - 1) * 2]);
    const dr = Math.abs(bq.codes[p * 2 + 1] - bq.codes[(p - 1) * 2 + 1]);
    ok[p] = (dl <= J && dr <= J) ? 1 : 0;
  }
  return ok;
}

// Exact PCM-code check of one group's rendered neighbourhood (junction pairs,
// ramp steps, peak). Returns null on success or a reason string.
export function checkGroupExact({ group, x, y, gTable, rTable, s, peakCodeLimit, J, N, orig, bed }) {
  const { cs, ce, coreLen } = group;
  const gScale = gTable.scale, rScale = rTable.scale;
  const codeAt = (f, c) => {
    if (x > 0 && f >= cs - x && f < cs) {
      const k = f - (cs - x);
      const w = bedWeight('left', k, x);
      const bp = s - x + k;
      return pcm16Code((1 - w) * orig.samples[f * 2 + c] * gScale
        + w * bed.samples[bp * 2 + c] * rScale);
    }
    if (f >= cs && f < ce) {
      const bp = s + (f - cs);
      return pcm16Code(bed.samples[bp * 2 + c] * rScale);
    }
    if (y > 0 && f >= ce && f < ce + y) {
      const k = f - ce;
      const w = bedWeight('right', k, y);
      const bp = s + coreLen + k;
      return pcm16Code((1 - w) * orig.samples[f * 2 + c] * gScale
        + w * bed.samples[bp * 2 + c] * rScale);
    }
    return pcm16Code(orig.samples[f * 2 + c] * gScale);
  };
  // Ceiling over the transition frames and the immediate pure neighbours; the
  // bed core peak is covered by the precomputed rPeakMax gate.
  const peakFrames = [];
  for (let f = cs - x; f < cs; f++) peakFrames.push(f);
  for (let f = ce; f < ce + y; f++) peakFrames.push(f);
  if (cs - x - 1 >= 0) peakFrames.push(cs - x - 1);
  if (ce + y < N) peakFrames.push(ce + y);
  for (const f of peakFrames) {
    if (f < 0 || f >= N) continue;
    for (let c = 0; c < 2; c++) {
      const code = codeAt(f, c);
      if (Math.abs(code) > peakCodeLimit) return `peak@${f}:${c}=${code}>${peakCodeLimit}`;
    }
  }
  const boundaries = new Set();
  boundaries.add(x > 0 ? cs - x : cs);
  if (x > 0) boundaries.add(cs);
  if (y > 0) boundaries.add(ce);
  boundaries.add(y > 0 ? ce + y : ce);
  const checkPair = (b) => {
    if (b <= 0 || b >= N || J == null) return null;
    for (let c = 0; c < 2; c++) {
      const d = Math.abs(codeAt(b, c) - codeAt(b - 1, c));
      if (d > J) return `junction@${b} ch${c} delta=${d}>${J}`;
    }
    return null;
  };
  for (const b of boundaries) { const e = checkPair(b); if (e) return e; }
  for (let f = cs - x + 1; f < cs; f++) { const e = checkPair(f); if (e) return e; }
  for (let f = ce + 1; f < ce + y; f++) { const e = checkPair(f); if (e) return e; }
  if (s - x < 0 || s + coreLen + y > bed.frames) return 'bed-span-out-of-range';
  return null;
}

// Find one feasible (replacement gain, bed anchor) for a group geometry/gain.
// Deterministic ordering; first exact-feasible candidate wins.
export function chooseGroupChoice({ group, x, y, gTable, rTables, bedJumpTables, rPeakMax = null, bedPeakLimit, J, N, orig, bed, license }) {
  const { cs, ce, coreLen } = group;
  const xMax = group._xMax ?? x;
  const yMax = group._yMax ?? y;
  if (x > xMax || y > yMax) return { error: 'length-domain' };

  const sLo = Math.max(x, license ? license.startMin : 0);
  const sHi = Math.min(bed.frames - coreLen - y, license ? license.startMax : bed.frames - coreLen - y);
  if (sLo > sHi) return { error: 'bed-license-empty' };

  let sList;
  if (group.startCandidates && group.startCandidates.length) {
    sList = [...new Set(group.startCandidates)].filter((s) => s >= sLo && s <= sHi).sort((a, b) => a - b);
    if (!sList.length) return { error: 'no-licensed-start-candidate' };
  } else {
    const preferred = group.preferredStart;
    if (preferred != null && preferred >= sLo && preferred <= sHi) {
      sList = [preferred];
      for (let d = 1; d <= Math.max(preferred - sLo, sHi - preferred); d++) {
        if (preferred - d >= sLo) sList.push(preferred - d);
        if (preferred + d <= sHi) sList.push(preferred + d);
      }
    } else {
      sList = [];
      for (let s = sLo; s <= sHi; s++) sList.push(s);
    }
  }

  const rOrder = rTables.map((t, i) => ({ i, abs: Math.abs(t.db) })).sort((a, b) => a.abs - b.abs || a.i - b.i);
  for (const { i: rIdx } of rOrder) {
    const rTable = rTables[rIdx];
    const jumpOk = bedJumpTables[rIdx];
    const rPeak = rPeakMax ? rPeakMax[rIdx] : (() => { let m = 0; for (let i = 0; i < rTable.codes.length; i++) { const a = Math.abs(rTable.codes[i]); if (a > m) m = a; } return m; })();
    if (rPeak > bedPeakLimit) continue;
    for (const s of sList) {
      let cheapOk = true;
      if (J != null) {
        if (x >= 2) {
          if (!origPairOk(gTable, cs - x - 1, cs - x, J, N)) cheapOk = false;
        } else if (x === 1 && cs - 2 >= 0) {
          // Single-frame left transition is a full bed weight: outer boundary
          // is the cross pair orig(cs-2) vs bed(s-1).
          for (let c = 0; c < 2 && cheapOk; c++) {
            if (Math.abs(gTable.codes[(cs - 2) * 2 + c] - rTable.codes[(s - 1) * 2 + c]) > J) cheapOk = false;
          }
        }
        if (x > 0) {
          if (jumpOk && !jumpOk[s]) cheapOk = false;
        } else if (cs > 0) {
          for (let c = 0; c < 2 && cheapOk; c++) {
            if (Math.abs(gTable.codes[(cs - 1) * 2 + c] - rTable.codes[s * 2 + c]) > J) cheapOk = false;
          }
        }
        if (y >= 2) {
          if (!origPairOk(gTable, ce + y - 1, ce + y, J, N)) cheapOk = false;
        } else if (y === 1 && ce + 1 < N) {
          // Single-frame right transition: cross pair bed(s+coreLen) vs orig(ce+1).
          const p = s + coreLen;
          for (let c = 0; c < 2 && cheapOk; c++) {
            if (Math.abs(gTable.codes[(ce + 1) * 2 + c] - rTable.codes[p * 2 + c]) > J) cheapOk = false;
          }
        }
        if (y > 0) {
          const p = s + coreLen;
          if (jumpOk && (p < 1 || p >= bed.frames || !jumpOk[p])) cheapOk = false;
        } else if (ce < N) {
          const p = s + coreLen - 1;
          for (let c = 0; c < 2 && cheapOk; c++) {
            if (Math.abs(gTable.codes[ce * 2 + c] - rTable.codes[p * 2 + c]) > J) cheapOk = false;
          }
        }
      }
      if (!cheapOk) continue;
      const err = checkGroupExact({ group, x, y, gTable, rTable, s, peakCodeLimit: bedPeakLimit, J, N, orig, bed });
      if (!err) return { rIdx, rDb: rTable.db, rScale: rTable.scale, s };
    }
  }
  return { error: 'no-feasible-replacement' };
}

function origPairOk(gTable, fA, fB, J, N) {
  if (J == null) return true;
  if (fA < 0 || fB < 0 || fA >= N || fB >= N) return true;
  return Math.abs(gTable.codes[fB * 2] - gTable.codes[fA * 2]) <= J
    && Math.abs(gTable.codes[fB * 2 + 1] - gTable.codes[fA * 2 + 1]) <= J;
}

// --------------------------------------------- length composition enumeration

// Enumerate length assignments for one partition at exactly extension cost E.
function* lengthAssignments(partition, E) {
  const edges = [];
  for (const g of partition) {
    edges.push({ g, side: 'L', max: g._xMax });
    edges.push({ g, side: 'R', max: g._yMax });
  }
  const assign = new Array(edges.length).fill(0);
  function sumMaxAfter(from) { let sum = 0; for (let i = from; i < edges.length; i++) sum += edges[i].max; return sum; }
  function* dfs(idx, remaining) {
    if (idx === edges.length) {
      if (remaining !== 0) return;
      for (let j = 0; j < partition.length - 1; j++) {
        if (partition[j].ce + assign[2 * j + 1] > partition[j + 1].cs - assign[2 * (j + 1)]) return;
      }
      yield assign.map((v, i) => ({ group: edges[i].g, side: edges[i].side, len: v }));
      return;
    }
    const e = edges[idx];
    let upper = e.max;
    if (idx % 2 === 0 && idx > 0) {
      const prevGroup = partition[Math.floor((idx - 1) / 2)];
      const yPrev = assign[idx - 1];
      upper = Math.min(upper, partition[Math.floor(idx / 2)].cs - prevGroup.ce - yPrev);
    }
    const lo = Math.max(0, remaining - sumMaxAfter(idx + 1));
    const hi = Math.min(upper, remaining);
    for (let v = lo; v <= hi; v++) {
      assign[idx] = v;
      yield* dfs(idx + 1, remaining - v);
    }
    assign[idx] = 0;
  }
  yield* dfs(0, E);
}

function placementsFromAssignment(assignment) {
  const placements = [];
  const byGroup = new Map();
  for (const a of assignment) {
    let slot = byGroup.get(a.group.id);
    if (!slot) { slot = { group: a.group, x: 0, y: 0 }; byGroup.set(a.group.id, slot); placements.push(slot); }
    if (a.side === 'L') slot.x = a.len; else slot.y = a.len;
  }
  return placements;
}

// Full renderer with bed access (used by the solver).
function renderDecision({ original, bed, gTable, placements, choices }) {
  const N = original.frames;
  const out = new Float32Array(N * 2);
  const g = gTable.scale;
  for (let i = 0; i < out.length; i++) out[i] = original.samples[i] * g;
  const choiceByGroup = new Map(choices.map((ch) => [ch.slot.group.id, ch.choice]));
  for (const slot of placements) {
    const ch = choiceByGroup.get(slot.group.id);
    const r = ch.rScale, s = ch.s;
    const { cs, ce, coreLen } = slot.group;
    const x = slot.x, y = slot.y;
    for (let f = cs; f < ce; f++) {
      const bp = s + (f - cs);
      out[f * 2] = bed.samples[bp * 2] * r;
      out[f * 2 + 1] = bed.samples[bp * 2 + 1] * r;
    }
    for (let k = 0; k < x; k++) {
      const f = cs - x + k;
      const w = bedWeight('left', k, x);
      const bp = s - x + k;
      for (let c = 0; c < 2; c++) {
        out[f * 2 + c] = (1 - w) * original.samples[f * 2 + c] * g
          + w * bed.samples[bp * 2 + c] * r;
      }
    }
    for (let k = 0; k < y; k++) {
      const f = ce + k;
      const w = bedWeight('right', k, y);
      const bp = s + coreLen + k;
      for (let c = 0; c < 2; c++) {
        out[f * 2 + c] = (1 - w) * original.samples[f * 2 + c] * g
          + w * bed.samples[bp * 2 + c] * r;
      }
    }
  }
  return { rate: original.rate, channels: 2, frames: N, codes: codesFromSamples(out), samples: out };
}

// ---------------------------------------------------------------- solver

export async function solveRedaction({ original, bed, marksInput, marks = null, onLog = () => {}, configBudget = 400000, timeBudgetMs = 120000 }) {
  const m = marks || normalizeMarks(marksInput, original.rate, { knownBedFrames: bed.frames });
  if (bed.rate !== original.rate) throw new Error(`底声采样率 ${bed.rate} 与原录音 ${original.rate} 不同。`);
  if (bed.channels !== 2 || original.channels !== 2) throw new Error('原录音与底声都必须是双声道 PCM16。');

  const N = original.frames;
  const t0 = Date.now();
  const { mergedDeletes, cores } = buildCores(m, N);
  const partitions = enumeratePartitions(cores, m.keeps);
  for (const p of partitions) attachDomains(p, m.keeps, N);
  onLog?.(`合并必删段 ${mergedDeletes.length} 段；有效删核 ${cores.length} 个；调度分区 ${partitions.length} 个。`);

  const peakCodeLimit = m.ceilingDb == null ? 32767 : Math.min(32767, Math.floor(dBtoScale(m.ceilingDb) * 32768));
  const J = m.junctionMaxDeltaCodes;

  const gTables = buildCodeTables(original, m.commonGainDb);
  const rTables = buildCodeTables(bed, m.replacementGainDb);
  const bedJumpTables = rTables.map((t) => buildBedJumpTable(t, J, bed.frames));
  const rPeakMax = rTables.map((t) => { let max = 0; for (let i = 0; i < t.codes.length; i++) { const a = Math.abs(t.codes[i]); if (a > max) max = a; } return max; });

  // Window statistics: source gate is geometry-independent.
  const windows = buildWindows(m, N);
  const windowStats = windows.map((w) => {
    const srcDb = pooledDbFromSamples(original, w.start, w.end, 2);
    const samples = (w.end - w.start) * 2;
    return { ...w, srcDb, gatePass: Number.isFinite(srcDb) && srcDb >= m.gateFloorDb, samples };
  });
  // Exact per-gain sum of squared normalized codes inside each window (pure
  // frames carry exactly the common-gain quantized original codes).
  const gWindowSq = gTables.map((gt) => windowStats.map((w) => {
    let sq = 0;
    for (let f = w.start; f < w.end; f++) for (let c = 0; c < 2; c++) {
      const code = gt.codes[f * 2 + c];
      sq += code * code;
    }
    return sq;
  }));
  onLog?.(`划窗 ${windows.length} 个（窗长 ${m.windowFrames}，步长 ${m.hopFrames}，源门限 ${m.gateFloorDb} dB，目标 [${m.targetLowDb},${m.targetHighDb}]）。`);

  const choiceMemo = new Map();
  const groupChoice = (gIdx, slot) => {
    const key = [gIdx, slot.group.id, slot.group.cs, slot.group.ce, slot.group.coreLen, slot.x, slot.y,
      m.bedLicense ? `${m.bedLicense.startMin}-${m.bedLicense.startMax}` : '-',
      (slot.group.startCandidates || []).join(',')].join('|');
    if (choiceMemo.has(key)) return choiceMemo.get(key);
    const choice = chooseGroupChoice({
      group: slot.group, x: slot.x, y: slot.y, gTable: gTables[gIdx],
      rTables, bedJumpTables, rPeakMax, bedPeakLimit: peakCodeLimit, J, N, orig: original, bed, license: m.bedLicense,
    });
    choiceMemo.set(key, choice);
    return choice;
  };

  let configsTested = 0;
  let budgetExhausted = false;
  let timeExhausted = false;
  const diagnostics = new Set();
  const pauseReasons = new Set();
  let best = null; // {C,targetDist,...}
  const levelStats = [];

  const maxCoverage = Math.max(...partitions.map((p) => p.reduce((s, g) => s + g.coreLen + g._xMax + g._yMax, 0)));

  const evaluateConfig = (partition, assignment, C) => {
    const placements = placementsFromAssignment(assignment);
    const spans = placements.map((p) => ({ start: p.group.cs - p.x, end: p.group.ce + p.y }));
    const admittedIdx = [];
    let gateRejected = 0, pureRejected = 0;
    for (let wi = 0; wi < windowStats.length; wi++) {
      const w = windowStats[wi];
      const pure = !spans.some((s) => w.start < s.end && w.end > s.start);
      if (!w.gatePass) { gateRejected++; continue; }
      if (!pure) { pureRejected++; continue; }
      admittedIdx.push(wi);
    }
    if (admittedIdx.length === 0) {
      pauseReasons.add(`C=${C}：无完整有效窗（门限拒 ${gateRejected}，非纯原声拒 ${pureRejected}）`);
      return;
    }
    const totalSamples = admittedIdx.reduce((s, wi) => s + windowStats[wi].samples, 0);
    for (let gIdx = 0; gIdx < gTables.length; gIdx++) {
      // Exact read-back dialogue level for the pure windows under this gain.
      let sq = 0;
      for (const wi of admittedIdx) sq += gWindowSq[gIdx][wi];
      const outDb = 10 * Math.log10(sq / (totalSamples * 32768 * 32768));
      if (!(outDb >= m.targetLowDb && outDb <= m.targetHighDb)) continue;
      const choices = [];
      let ok = true;
      for (const slot of placements) {
        const ch = groupChoice(gIdx, slot);
        if (ch.error) { diagnostics.add(`${slot.group.id}:${ch.error}`); ok = false; break; }
        choices.push({ slot, choice: ch });
      }
      if (!ok) continue;
      const rendered = renderDecision({ original, bed, gTable: gTables[gIdx], placements, choices });
      const readback = readWavBuffer(writeWavBuffer(rendered), '交件回读');
      const verification = verifyDelivery({
        original, bed, marks: m, placements, choices, gTable: gTables[gIdx], readback, peakCodeLimit,
      });
      if (!verification.allPass) {
        for (const f of verification.failures.slice(0, 3)) diagnostics.add(f);
        continue;
      }
      const targetDist = Math.abs(verification.metrics.dialogueDb - m.targetMidDb);
      const cand = { C, placements, choices, gIdx, gTable: gTables[gIdx], readback, verification,
        targetDb: verification.metrics.dialogueDb, targetDist, admittedIdx, gateRejected, pureRejected };
      if (!best || cand.C < best.C || (cand.C === best.C && cand.targetDist < best.targetDist)) best = cand;
    }
  };

  // Ascending coverage sweep; stop at the first level that yields a fully
  // qualified candidate (that C is the global primary optimum). At that level we
  // still exhaust the enumeration to pick the secondary objective exactly.
  for (let C = 0; C <= maxCoverage && !best; C++) {
    let levelConfigs = 0;
    let levelCandidates = 0;
    for (const partition of partitions) {
      const fixed = partition.reduce((s, g) => s + g.coreLen, 0);
      const E = C - fixed;
      if (E < 0) continue;
      for (const assignment of lengthAssignments(partition, E)) {
        configsTested++; levelConfigs++;
        if (configsTested > configBudget) { budgetExhausted = true; break; }
        if ((configsTested & 255) === 0 && Date.now() - t0 > timeBudgetMs) { timeExhausted = true; break; }
        const before = best;
        evaluateConfig(partition, assignment, C);
        if (best && best.C === C && before !== best) levelCandidates++;
        if (timeExhausted) break;
      }
      if (budgetExhausted || timeExhausted) break;
    }
    // Only record levels that actually contained length assignments (the long
    // run of C below the smallest fixed core coverage is empty).
    if (levelConfigs > 0) levelStats.push({ C, configs: levelConfigs, candidates: levelCandidates });
    if (best && best.C === C) {
      onLog?.(`最小合格覆盖 C=${C}（纯原声 ${N - C} 帧）；本层配置 ${levelConfigs}。`);
      break;
    }
    if (budgetExhausted || timeExhausted) {
      onLog?.(`搜索预算耗尽（configs=${configsTested}, time=${Date.now() - t0}ms）；已找到的最优方案 C=${best?.C ?? '无'}。`);
      break;
    }
  }

  if (!best) {
    const reason = pauseReasons.size ? [...pauseReasons].slice(0, 3).join('；')
      : `有限选择空间内无满足全部硬约束的方案。诊断样例：${[...diagnostics].slice(0, 6).join(' | ')}`;
    const err = new Error(`暂停交件：${reason}`);
    err.pause = true;
    err.diagnostics = [...diagnostics].slice(0, 20);
    err.configsTested = configsTested;
    err.budgetExhausted = budgetExhausted || timeExhausted;
    err.levelStats = levelStats;
    throw err;
  }

  // If the budget stopped us inside the optimal level before exhaustive
  // enumeration, the returned best is still a valid qualified solution but the
  // secondary optimum may not be proven; report that honestly.
  const { placements, choices, gTable, readback, verification, targetDb, targetDist, C } = best;
  const wavBuffer = writeWavBuffer(readback);
  const report = buildReport({
    m, original, bed, mergedDeletes, cores, partitions, placements, choices, gTable,
    readback, verification, targetDb, targetDist, admittedCount: best.admittedIdx.length,
    C, configsTested, budgetExhausted: budgetExhausted || timeExhausted, levelStats, best,
  });
  return { wavBuffer, readback, report, verification, decision: best };
}

function buildReport(args) {
  const { m, original, bed, mergedDeletes, cores, partitions, placements, choices, gTable,
    readback, verification, targetDb, targetDist, admittedCount, C, configsTested, budgetExhausted, levelStats } = args;
  const choiceByGroup = new Map(choices.map((ch) => [ch.slot.group.id, ch.choice]));
  const schedule = placements.map((slot) => {
    const ch = choiceByGroup.get(slot.group.id);
    return {
      group: slot.group.id,
      coreFrames: slot.group.cores.map((c) => ({ start: c.start, end: c.end })),
      mergedCore: { start: slot.group.cs, end: slot.group.ce },
      leftTransition: { lengthFrames: slot.x, capFrames: Number.isFinite(slot.group.leftCap) ? slot.group.leftCap : null, weightLaw: 'linear0to1' },
      rightTransition: { lengthFrames: slot.y, capFrames: Number.isFinite(slot.group.rightCap) ? slot.group.rightCap : null, weightLaw: 'linear1to0' },
      bedAnchorStartFrame: ch.s,
      bedSpanFrames: [ch.s - slot.x, ch.s + slot.group.coreLen + slot.y],
      replacementGainDb: ch.rDb,
      replacementGainScale: ch.rScale,
      sharedChannels: [0, 1],
    };
  });
  return {
    schema: 'public-redaction-delivery/1',
    status: 'delivered',
    generatedBy: 'redaction/engine.js',
    rate: original.rate,
    channels: 2,
    original: { frames: original.frames, durationSec: Number((original.frames / original.rate).toFixed(6)) },
    bed: { frames: bed.frames, durationSec: Number((bed.frames / bed.rate).toFixed(6)) },
    parameters: {
      windowFrames: m.windowFrames, hopFrames: m.hopFrames, gateFloorDb: m.gateFloorDb,
      targetLowDb: m.targetLowDb, targetHighDb: m.targetHighDb, targetMidDb: m.targetMidDb,
      ceilingDb: m.ceilingDb, junctionMaxDeltaCodes: m.junctionMaxDeltaCodes,
      commonGainDbGrid: m.commonGainDb, replacementGainDbGrid: m.replacementGainDb,
      ramp: m.ramp, bedLicense: m.bedLicense,
    },
    mergedDeleteSegments: mergedDeletes.map((d) => ({ start: d.start, end: d.end })),
    mustKeepFrames: m.keeps,
    effectiveCores: cores.map((c) => ({ start: c.start, end: c.end })),
    partitionsConsidered: partitions.map((p) => p.map((g) => g.id)),
    schedule,
    commonGain: { db: gTable.db, scale: gTable.scale, candidateIndex: m.commonGainDb.indexOf(gTable.db) },
    objective: {
      coverageFrames: C,
      pureOriginalFrames: original.frames - C,
      totalFrames: original.frames,
      dialogueDbReadback: Number(targetDb.toFixed(4)),
      targetMidDb: m.targetMidDb,
      targetDistanceDb: Number(targetDist.toFixed(4)),
      admittedWindows: admittedCount,
      configurationsTested: configsTested,
      budgetExhausted,
      exhaustive: !budgetExhausted,
      levelStats,
    },
    verification: verification.summary,
    checks: verification.checks,
  };
}
