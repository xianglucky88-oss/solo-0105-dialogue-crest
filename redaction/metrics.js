// Windowing + level metrics shared by the optimizer and the independent verifier.

export function buildWindows(marks, N) {
  if (Array.isArray(marks.explicitWindows) && marks.explicitWindows.length) {
    return marks.explicitWindows
      .map((w) => ({ start: Math.max(0, w.start), end: Math.min(N, w.end) }))
      .filter((w) => w.end > w.start)
      .sort((a, b) => a.start - b.start);
  }
  const regions = marks.dialogueRegions && marks.dialogueRegions.length
    ? marks.dialogueRegions
    : [{ start: 0, end: N }];
  const W = marks.windowFrames;
  const H = marks.hopFrames || W;
  const windows = [];
  for (const region of regions) {
    const rs = Math.max(0, region.start);
    const re = Math.min(N, region.end);
    for (let start = rs; start < re; start += H) {
      windows.push({ start, end: Math.min(start + W, re) });
    }
  }
  return windows;
}

// Pooled RMS dBFS over interleaved Float32 normalized samples in [start,end).
export function pooledDbFromSamples(audio, start, end, channels = 2) {
  let sum = 0;
  let count = 0;
  for (let f = start; f < end; f++) {
    for (let c = 0; c < channels; c++) {
      const v = audio.samples[f * channels + c];
      sum += v * v;
      count++;
    }
  }
  if (count === 0 || sum <= 0) return -Infinity;
  return 10 * Math.log10(sum / count);
}

// Pooled RMS dBFS from actual PCM16 codes as read back from the deliverable.
// Decode convention is code/32768 (same as domain/decode.js).
export function pooledDbFromCodes(codes, start, end, channels = 2) {
  let sum = 0;
  let count = 0;
  for (let f = start; f < end; f++) {
    for (let c = 0; c < channels; c++) {
      const v = codes[f * channels + c] / 32768;
      sum += v * v;
      count++;
    }
  }
  if (count === 0 || sum <= 0) return -Infinity;
  return 10 * Math.log10(sum / count);
}

export function peakOfCodes(codes, channels = 2) {
  let max = 0;
  let at = 0;
  let channel = 0;
  for (let i = 0; i < codes.length; i++) {
    const a = Math.abs(codes[i]);
    if (a > max) { max = a; at = i; channel = i % channels; }
  }
  return { code: max, frame: Math.floor(at / channels), channel, dB: max === 0 ? -Infinity : 20 * Math.log10(max / 32768) };
}
