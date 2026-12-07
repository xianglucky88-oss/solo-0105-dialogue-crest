// Shared crossfade weight law. Both channels always receive the identical
// per-frame weight sequence; frame numbers are identical for L and R.
//
// Endpoint-exact linear ramp: for length len>=2 the weights run 0 -> 1
// (left edge, original -> bed) or 1 -> 0 (right edge, bed -> original), so
// the endpoint frames reproduce the neighbouring pure zones in the float mix.
// A single-frame transition resolves to a full bed weight.
export function bedWeight(kind, k, len) {
  if (len <= 1) return 1;
  if (kind === 'left') return k / (len - 1);
  return 1 - k / (len - 1);
}

export function rampDescription(kind, len) {
  if (len <= 1) return 'single-frame bed weight 1';
  return kind === 'left' ? `linear 0..1 over ${len} frames` : `linear 1..0 over ${len} frames`;
}
