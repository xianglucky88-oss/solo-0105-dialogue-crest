// Frame-accurate squelch receiver simulation.
//
// The gate consumes the ACTUAL transmitted integer codes, including the two
// leader codes.  State is updated frame by frame; the confirmation frame uses
// the newly entered state.  A failed run resets the consecutive counter.
//
// On open, the receiver's pre-roll/backfill window marks the prescribed number
// of earlier frames as available to the listening path.  At file start the
// requested backfill is clamped to the available frames ("开头截短").
// Backfill only extends the audio mask; it never re-runs or changes gate state.

export class ReceiverError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReceiverError';
  }
}

export function inspectReservedPair(master, P) {
  const plus = P;
  const minus = -P;
  const reservedIndices = [];
  const pairs = [];
  const consumed = new Set();

  for (let i = 0; i < master.length; i += 1) {
    const code = master[i];
    if (code !== plus && code !== minus) continue;
    reservedIndices.push(i);

    if (code === plus && i + 1 < master.length && master[i + 1] === minus) {
      const pair = { start: i, end: i + 2, positiveIndex: i, negativeIndex: i + 1, codes: [plus, minus] };
      pairs.push(pair);
      consumed.add(i);
      consumed.add(i + 1);
      i += 1; // consume the second code in the outer loop as well
    }
  }

  const isolatedIndices = reservedIndices.filter((i) => !consumed.has(i));
  return { P, reservedIndices, pairs, isolatedIndices, valid: isolatedIndices.length === 0 };
}

export function simulateReceiver(master, gate) {
  const n = master.length;
  const openCode = gate.openCode;
  const closeCode = gate.closeCode;
  const openConfirm = gate.openConfirmFrames;
  const closeConfirm = gate.closeConfirmFrames;
  const backfill = gate.backfillFrames;

  if (!Number.isInteger(openCode) || openCode <= 0) throw new ReceiverError('开门阈值码无效。');
  if (!Number.isInteger(closeCode) || closeCode <= 0 || closeCode >= openCode) {
    throw new ReceiverError('关门阈值码必须为正且低于开门阈值。');
  }
  if (!Number.isInteger(openConfirm) || openConfirm < 1) throw new ReceiverError('开门确认帧数无效。');
  if (!Number.isInteger(closeConfirm) || closeConfirm < 1) throw new ReceiverError('关门确认帧数无效。');
  if (!Number.isInteger(backfill) || backfill < 0) throw new ReceiverError('补回前帧数无效。');

  // postState[t] is the gate state that applies to frame t after confirmation.
  const postState = new Uint8Array(n); // 0 closed, 1 open
  const liveMask = new Uint8Array(n);
  const openEvents = [];
  const closeEvents = [];

  let state = 0;
  let openRun = 0;
  let closeRun = 0;

  for (let t = 0; t < n; t += 1) {
    const absolute = Math.abs(master[t]);

    if (state === 0) {
      if (absolute >= openCode) openRun += 1;
      else openRun = 0;

      if (openRun >= openConfirm) {
        state = 1;
        openRun = 0;
        openEvents.push({ confirmFrame: t, thresholdCode: openCode, confirmFrames: openConfirm });
      }
    } else {
      if (absolute < closeCode) closeRun += 1;
      else closeRun = 0;

      if (closeRun >= closeConfirm) {
        state = 0;
        closeRun = 0;
        closeEvents.push({ confirmFrame: t, thresholdCode: closeCode, confirmFrames: closeConfirm });
      }
    }

    postState[t] = state;
    liveMask[t] = state;
  }

  const listenMask = new Uint8Array(liveMask);
  const backfillRanges = [];

  for (const event of openEvents) {
    const openFrame = event.confirmFrame;
    const requestedStart = openFrame - backfill;
    const appliedStart = Math.max(0, requestedStart);
    const precedingAvailable = openFrame - appliedStart;
    const range = {
      openFrame,
      requestedBackfillFrames: backfill,
      appliedPrecedingFrames: precedingAvailable,
      start: appliedStart,
      end: openFrame + 1, // half-open; includes the confirmation frame
      truncatedAtHead: requestedStart < 0,
    };
    backfillRanges.push(range);
    for (let t = appliedStart; t <= openFrame; t += 1) listenMask[t] = 1;
  }

  const received = new Int16Array(n);
  for (let t = 0; t < n; t += 1) {
    if (listenMask[t]) received[t] = master[t];
  }

  return {
    postState,
    liveMask,
    listenMask,
    received,
    openEvents,
    closeEvents,
    backfillRanges,
  };
}

/** Remove recognized leader codes from the listening path while retaining gate evidence. */
export function muteLeaderFromListening(receiver, inspection) {
  const mutedFrames = [];
  for (const pair of inspection.pairs) {
    for (let i = pair.start; i < pair.end; i += 1) {
      if (receiver.received[i] !== 0) {
        receiver.received[i] = 0;
        mutedFrames.push(i);
      }
    }
  }
  return { ...receiver, mutedLeaderFrames: mutedFrames };
}

export function countNonzero(samples, start = 0, end = samples.length) {
  let count = 0;
  for (let i = start; i < end; i += 1) if (samples[i] !== 0) count += 1;
  return count;
}
