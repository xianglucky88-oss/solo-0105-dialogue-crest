// Shared tiny deterministic fixtures + an independent naive brute-force reference
// for tools/redact-check.js and debugging.

import { writeWavBuffer, readWavBuffer, pcm16Code } from '../redaction/wav.js';
import { normalizeMarks } from '../redaction/marks.js';

export const TINY_RATE = 8000;

export function makeTinyTask() {
  const N = 800;
  const M = 1200;
  const orig = new Float32Array(N * 2);
  for (let f = 0; f < N; f++) {
    const t = f / TINY_RATE;
    const speech = f >= 120 && f < 700
      ? 0.12 * (0.6 + 0.4 * Math.sin(2 * Math.PI * 2.2 * t) ** 2)
        * (Math.sin(2 * Math.PI * 180 * t) + 0.35 * Math.sin(2 * Math.PI * 360 * t))
      : 0.004 * Math.sin(2 * Math.PI * 40 * t);
    let l = speech + 0.002 * Math.sin(2 * Math.PI * 7 * t);
    let r = speech * 0.9 + 0.003 * Math.sin(2 * Math.PI * 11 * t + 1);
    if (f >= 300 && f < 420) {
      l += 0.5 * Math.sign(Math.sin(2 * Math.PI * 600 * t));
      r += 0.45 * Math.sign(Math.sin(2 * Math.PI * 640 * t + 1));
    }
    orig[f * 2] = Math.max(-1, Math.min(1, l));
    orig[f * 2 + 1] = Math.max(-1, Math.min(1, r));
  }
  const bed = new Float32Array(M * 2);
  for (let f = 0; f < M; f++) {
    const t = f / TINY_RATE;
    const v = 0.08 * (Math.sin(2 * Math.PI * 120 * t) + 0.4 * Math.sin(2 * Math.PI * 180 * t + 0.7));
    bed[f * 2] = v;
    bed[f * 2 + 1] = v * 0.95 + 0.01 * Math.sin(2 * Math.PI * 90 * t);
  }
  const toAudio = (samples, frames) => {
    const codes = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) codes[i] = pcm16Code(samples[i]);
    return readWavBuffer(writeWavBuffer({ rate: TINY_RATE, channels: 2, frames, codes }), 'tiny');
  };
  return {
    N, M,
    original: toAudio(orig, N),
    bed: toAudio(bed, M),
    origRaw: orig,
    bedRaw: bed,
    rebuildFromRaw: (raw, frames) => toAudio(raw, frames),
  };
}

export function tinyMarks(over = {}) {
  return {
    schema: 'test-marks/1', rate: TINY_RATE, timeUnit: 'frames',
    deleteIntervals: [{ start: 300, end: 420 }],
    mustKeepFrames: [],
    transition: { leftMaxFrames: 6, rightMaxFrames: 6, unit: 'frames' },
    windowFrames: 200, hopFrames: 200, gateFloorDb: -40,
    target: { lowDb: -32, highDb: -14 },
    ceilingDb: -0.5,
    junctionMaxDeltaCodes: 500,
    commonGainDb: [-4, -2, 0, 2, 4],
    replacementGainDb: [-6, 0, 3],
    bedLicense: { startMin: 0, startMax: 1200 },
    ...over,
  };
}

// Independent naive reference: exhaustive Cartesian search with its own render
// and constraint code. Returns the lexicographic optimum {C, dist, ...} plus a
// count of explored (x,y,g) cells and failure reasons for diagnosis.
export function naiveReference(task, marksInput) {
  const m = normalizeMarks(marksInput, TINY_RATE, { knownBedFrames: task.M });
  const { original: O, bed: B } = task;
  const N = task.N, M = task.M;
  const D0 = m.deletes[0].start, D1 = m.deletes[0].end;
  const Lc = D1 - D0;
  const cap = m.capLeft ?? 6;
  const limit = Math.min(32767, Math.floor(10 ** (m.ceilingDb / 20) * 32768));
  const J = m.junctionMaxDeltaCodes;
  const W = m.windowFrames, H = m.hopFrames;
  const windows = [];
  for (let s = 0; s < N; s += H) windows.push({ start: s, end: Math.min(s + W, N) });
  const gateOk = windows.map((w) => {
    let sq = 0, c = 0;
    for (let f = w.start; f < w.end; f++) for (let ch = 0; ch < 2; ch++) { const v = O.samples[f * 2 + ch]; sq += v * v; c++; }
    return 10 * Math.log10(sq / c) >= m.gateFloorDb;
  });
  const q = (v) => pcm16Code(v);
  const best = { C: Infinity, dist: Infinity };
  const cellLog = [];
  for (let x = 0; x <= cap; x++) for (let y = 0; y <= cap; y++) {
    const cs = D0, ce = D1;
    if (cs - x < 0 || ce + y > N) continue;
    const span = { start: cs - x, end: ce + y };
    const admitted = windows.filter((w, i) => gateOk[i] && !(w.start < span.end && w.end > span.start));
    if (!admitted.length) { cellLog.push({ x, y, why: 'no-admitted' }); continue; }
    const Ccov = Lc + x + y;
    for (const gDb of m.commonGainDb) {
      const g = 10 ** (gDb / 20);
      let sq = 0, cnt = 0;
      for (const w of admitted) for (let f = w.start; f < w.end; f++) for (let ch = 0; ch < 2; ch++) {
        const code = q(O.samples[f * 2 + ch] * g); const v = code / 32768; sq += v * v; cnt++;
      }
      const db = 10 * Math.log10(sq / cnt);
      if (db < m.targetLowDb || db > m.targetHighDb) { cellLog.push({ x, y, gDb, db, why: 'target' }); continue; }
      const dist = Math.abs(db - m.targetMidDb);
      // Peak of the PURE frames only: frames outside the replacement span keep
      // the common-gain original; delete-core frames are overwritten by bed.
      let purePeak = 0;
      for (let f = 0; f < cs - x; f++) for (let ch = 0; ch < 2; ch++) { const c = q(O.samples[f * 2 + ch] * g); if (Math.abs(c) > purePeak) purePeak = Math.abs(c); }
      for (let f = ce + y; f < N; f++) for (let ch = 0; ch < 2; ch++) { const c = q(O.samples[f * 2 + ch] * g); if (Math.abs(c) > purePeak) purePeak = Math.abs(c); }
      if (purePeak > limit) { cellLog.push({ x, y, gDb, why: 'pure-peak' }); continue; }
      let found = false;
      let lastWhy = null;
      for (const rDb of m.replacementGainDb) {
        const r = 10 ** (rDb / 20);
        const sLo = Math.max(x, m.bedLicense?.startMin ?? 0);
        const sHi = Math.min(M - Lc - y, m.bedLicense?.startMax ?? M - Lc - y);
        for (let s = sLo; s <= sHi; s++) {
          let corePeak = 0;
          for (let p = 0; p < Lc; p++) for (let ch = 0; ch < 2; ch++) {
            const c = q(B.samples[(s + p) * 2 + ch] * r); if (Math.abs(c) > corePeak) corePeak = Math.abs(c);
          }
          if (corePeak > limit) { lastWhy = 'core-peak'; continue; }
          const codeAt = (f, ch) => {
            if (x > 0 && f >= cs - x && f < cs) {
              const k = f - (cs - x); const w = x === 1 ? 1 : k / (x - 1); const bp = s - x + k;
              return q((1 - w) * O.samples[f * 2 + ch] * g + w * B.samples[bp * 2 + ch] * r);
            }
            if (f >= cs && f < ce) { const bp = s + (f - cs); return q(B.samples[bp * 2 + ch] * r); }
            if (y > 0 && f >= ce && f < ce + y) {
              const k = f - ce; const w = y === 1 ? 1 : 1 - k / (y - 1); const bp = s + Lc + k;
              return q((1 - w) * O.samples[f * 2 + ch] * g + w * B.samples[bp * 2 + ch] * r);
            }
            return q(O.samples[f * 2 + ch] * g);
          };
          let ok = true; let why = null;
          const bounds = new Set([x > 0 ? cs - x : cs, ...(x > 0 ? [cs] : []), ...(y > 0 ? [ce] : []), y > 0 ? ce + y : ce]);
          const checkB = (b) => {
            if (b <= 0 || b >= N) return true;
            for (let ch = 0; ch < 2; ch++) if (Math.abs(codeAt(b, ch) - codeAt(b - 1, ch)) > J) return false;
            return true;
          };
          for (const b of bounds) if (!checkB(b)) { ok = false; why = `junction@${b}`; break; }
          if (ok) for (let f = cs - x + 1; f < cs; f++) if (!checkB(f)) { ok = false; why = `rampL@${f}`; break; }
          if (ok) for (let f = ce + 1; f < ce + y; f++) if (!checkB(f)) { ok = false; why = `rampR@${f}`; break; }
          if (!ok) { lastWhy = why; continue; }
          found = true;
          if (Ccov < best.C || (Ccov === best.C && dist < best.dist - 1e-9)) {
            best.C = Ccov; best.dist = dist; best.db = db; best.gDb = gDb; best.x = x; best.y = y; best.rDb = rDb; best.s = s;
          }
          break; // first feasible s for this r is enough for the objective
        }
        if (found) break;
      }
      if (!found) cellLog.push({ x, y, gDb, db, why: lastWhy || 'no-r-s' });
    }
  }
  best.cellLog = cellLog;
  return best;
}
