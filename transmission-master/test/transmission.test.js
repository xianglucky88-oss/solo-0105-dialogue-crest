import test from 'node:test';
import assert from 'node:assert/strict';
import {
  roundHalfAwayFromZero,
} from '../src/audio.js';
import { readMonoPcm16Wav, writeMonoPcm16Wav } from '../src/wav.js';
import { normalizeWorkOrder } from '../src/order.js';
import { simulateReceiver, inspectReservedPair } from '../src/receiver.js';
import { solveTransmissionMaster, buildCandidate, NoFeasibleMasterError } from '../src/engine.js';

function makeFixtureSource() {
  const rate = 8000;
  const frames = 16000;
  const samples = new Int16Array(frames);
  // [2000,10000) is a constant +1000-code program; all other frames are source zero.
  for (let i = 2000; i < 10000; i += 1) samples[i] = 1000;
  return { rate, frames, samples };
}

function makeOrder(overrides = {}) {
  return {
    gainUnit: 'linear',
    gainTiers: [1, 2, 3, 4],
    reservedP: 20000,
    peakLimitCode: 30000,
    targetRmsCode: 2500,
    gate: {
      openThresholdCode: 1000,
      closeThresholdCode: 500,
      openConfirmFrames: 2,
      closeConfirmFrames: 3,
      backfillFrames: 100,
    },
    headWindow: { startFrame: 2000, endFrame: 2600 },
    quietWindows: [{ startFrame: 0, endFrame: 1000 }],
    reviewWindow: { startFrame: 2000, endFrame: 10000 },
    silenceRegions: [{ startFrame: 1000, endFrame: 1500 }],
    leader: { enabled: true, maxPairs: 1 },
    ...overrides,
  };
}

test('half-code rounding moves exact halves away from zero', () => {
  assert.equal(roundHalfAwayFromZero(2.5), 3);
  assert.equal(roundHalfAwayFromZero(-2.5), -3);
  assert.equal(roundHalfAwayFromZero(2.499999999), 2);
  assert.equal(roundHalfAwayFromZero(-2.499999999), -2);
  assert.equal(roundHalfAwayFromZero(0), 0);
});

test('mono PCM16 WAV codec preserves exact codes and rate', () => {
  const source = makeFixtureSource();
  const bytes = writeMonoPcm16Wav(source.samples, source.rate);
  const decoded = readMonoPcm16Wav(bytes);
  assert.equal(decoded.rate, 8000);
  assert.equal(decoded.frames, source.frames);
  assert.deepEqual(Array.from(decoded.samples), Array.from(source.samples));
  assert.throws(() => readMonoPcm16Wav(new Uint8Array(bytes.slice(0, 40))), /长度无效|不完整/);
});

test('receiver confirmation frame uses new state and interrupted runs reset', () => {
  const master = Int16Array.from([200, 200, 0, 0, 0, 100, 0, 100, 100, 0]);
  const result = simulateReceiver(master, {
    openCode: 100,
    closeCode: 50,
    openConfirmFrames: 2,
    closeConfirmFrames: 3,
    backfillFrames: 2,
  });
  // t1 confirms open and t1 itself is open; t4 confirms close and t4 is closed.
  assert.deepEqual(Array.from(result.postState.slice(0, 6)), [0, 1, 1, 1, 0, 0]);
  assert.equal(result.openEvents[0].confirmFrame, 1);
  assert.equal(result.closeEvents[0].confirmFrame, 4);
  // t5 starts a high run, t6 interrupts it; t7-t8 confirm a later open at t8.
  assert.equal(result.openEvents[1].confirmFrame, 8);
  // Backfill from t1 reaches the file head and includes the confirmation frame.
  assert.equal(result.backfillRanges[0].start, 0);
  assert.equal(result.backfillRanges[0].appliedPrecedingFrames, 1);
  assert.equal(result.backfillRanges[0].truncatedAtHead, true);
  // The confirmation frame is in the listening mask.
  assert.equal(result.listenMask[1], 1);
  // The close-confirmation frame uses closed state even though a later backfill may not exist.
  assert.equal(result.listenMask[4], 0);
});

test('reserved inspector accepts one +P,-P pair and rejects isolated codes', () => {
  const valid = Int16Array.from([0, 20000, -20000, 0]);
  const good = inspectReservedPair(valid, 20000);
  assert.equal(good.valid, true);
  assert.equal(good.pairs.length, 1);
  assert.deepEqual(good.isolatedIndices, []);

  const isolated = Int16Array.from([0, 20000, -20000, 20000]);
  const bad = inspectReservedPair(isolated, 20000);
  assert.equal(bad.valid, false);
  assert.deepEqual(bad.isolatedIndices, [3]);
});

test('solver chooses minimum RMS error then fewer leader pairs then smaller gain', () => {
  const source = makeFixtureSource();
  const result = solveTransmissionMaster(source, makeOrder({ targetRmsCode: 2500 }));
  const selected = result.report.selection;
  assert.equal(selected.leaderPairCount, 0);
  assert.ok(Math.abs(selected.gainTier.linear - 2) < 1e-12);
  assert.ok(Math.abs(selected.objective.error - 500) < 1e-9);
  assert.equal(result.master.length, source.frames);
  assert.equal(result.master[2000], 2000);
  assert.equal(result.received[2000], 2000);
  assert.ok(selected.checks.quiet.every((q) => q.stateClosed && q.receivedSilent && q.noBackfill));
  assert.equal(selected.checks.head.failures, 0);
  assert.ok(selected.checks.review.receivedProgramFrameCount > 7000);
});

test('exact target favors the matching gain tier', () => {
  const source = makeFixtureSource();
  const result = solveTransmissionMaster(source, makeOrder({ targetRmsCode: 4000 }));
  assert.ok(Math.abs(result.report.selection.gainTier.linear - 4) < 1e-12);
  assert.ok(result.report.selection.objective.error < 1e-9);
});

test('sanctioned leader candidate is frame-exact, gated, recognized, and muted in received path', () => {
  const source = makeFixtureSource();
  const order = normalizeWorkOrder(makeOrder(), source);
  const candidate = buildCandidate({
    source,
    order,
    tierIndex: 1,
    gainTier: order.gainTiers[1],
    leaderStart: 1200,
  });
  assert.equal(candidate.valid, true, candidate.errors.join('\n'));
  assert.equal(candidate.master[1200], 20000);
  assert.equal(candidate.master[1201], -20000);
  assert.equal(candidate.inspection.pairs.length, 1);
  assert.deepEqual(candidate.inspection.isolatedIndices, []);
  // Leader participates in gate detection.
  assert.ok(candidate.receiver.openEvents.some((e) => e.confirmFrame === 1201));
  // Leader never enters listening.
  assert.equal(candidate.received[1200], 0);
  assert.equal(candidate.received[1201], 0);
  // Head correspondence survives gain quantization and backfill.
  assert.equal(candidate.received[2000], candidate.master[2000]);
  assert.equal(candidate.checks.head.failures, 0);
  assert.ok(candidate.checks.quiet.every((q) => q.stateClosed && q.noBackfill && q.receivedSilent));
  assert.ok(candidate.checks.review.receivedProgramFrameCount > 7000);
});

test('ordinary program code touching reserved ±P is rejected', () => {
  const source = makeFixtureSource();
  const order = makeOrder({ gainTiers: [1, 20], targetRmsCode: 1000 });
  const result = solveTransmissionMaster(source, order);
  assert.ok(Math.abs(result.selected.gainTier.linear - 1) < 1e-12);
  const highGain = result.report.candidates.find((c) => c.gainTier.linear === 20 && c.pairCount === 0);
  assert.ok(highGain);
  assert.equal(highGain.valid, false);
  assert.ok(highGain.errors.some((message) => message.includes('保留码')));
});

test('snake_case ticket aliases and frame arrays are accepted', () => {
  const source = makeFixtureSource();
  const snakeOrder = {
    gain_unit: 'linear',
    gain_choices: [1, 2],
    reserved_code: 12000,
    peak_limit_code: 20000,
    target_rms_code: 2000,
    gate: {
      open_threshold_code: 1000,
      close_threshold_code: 500,
      open_confirm_frames: 2,
      close_confirm_frames: 3,
      backfill_frames: 100,
    },
    head_window: [2000, 2600],
    quiet_windows: [[0, 1000]],
    review_window: [2000, 10000],
    silence_regions: [{ start_frame: 1000, end_frame: 1500 }],
    leader: { enabled: true, max_pairs: 1, leader_start: 1200 },
  };
  const order = normalizeWorkOrder(snakeOrder, source);
  assert.equal(order.reservedP, 12000);
  assert.deepEqual(order.gainTiers.map((tier) => tier.linear), [1, 2]);
  assert.equal(order.gate.openCode, 1000);
  assert.equal(order.gate.closeCode, 500);
  assert.equal(order.gate.openConfirmFrames, 2);
  assert.equal(order.gate.closeConfirmFrames, 3);
  assert.equal(order.gate.backfillFrames, 100);
  assert.deepEqual(order.windows.head, { start: 2000, end: 2600 });
  assert.deepEqual(order.windows.quiet[0], { start: 0, end: 1000 });
  assert.deepEqual(order.leader.allowedStarts, [1200]);

  const candidate = buildCandidate({
    source,
    order,
    tierIndex: 1,
    gainTier: order.gainTiers[1],
    leaderStart: 1200,
  });
  assert.equal(candidate.valid, true, candidate.errors.join('\n'));
  assert.equal(candidate.master[1200], 12000);
  assert.equal(candidate.master[1201], -12000);
  assert.equal(candidate.checks.head.failures, 0);
  assert.ok(candidate.checks.quiet.every((q) => q.stateClosed && q.noBackfill && q.receivedSilent));
});

test('no feasible candidate throws diagnostics and does not produce a selection', () => {
  const source = { rate: 8000, frames: 1000, samples: new Int16Array(1000) };
  source.samples[100] = 1;
  const order = makeOrder({
    gainTiers: [0.1],
    targetRmsCode: 0.1,
    headWindow: { startFrame: 100, endFrame: 101 },
    quietWindows: [{ startFrame: 0, endFrame: 50 }],
    reviewWindow: { startFrame: 100, endFrame: 200 },
    silenceRegions: [{ startFrame: 0, endFrame: 999 }],
    gate: {
      openThresholdCode: 100,
      closeThresholdCode: 50,
      openConfirmFrames: 2,
      closeConfirmFrames: 3,
      backfillFrames: 10,
    },
  });
  assert.throws(() => solveTransmissionMaster(source, order), NoFeasibleMasterError);
});
