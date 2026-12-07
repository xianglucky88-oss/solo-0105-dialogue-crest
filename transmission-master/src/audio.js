// Exact-code-domain quantization and gain-tier normalization.

/** Round to nearest integer; an exact half moves away from zero. */
export function roundHalfAwayFromZero(value) {
  if (!Number.isFinite(value)) throw new RangeError('不能量化非有限数值。');
  if (value === 0) return 0;
  const magnitude = Math.abs(value);
  const floor = Math.floor(magnitude);
  const fraction = magnitude - floor;
  const rounded = fraction >= 0.5 ? floor + 1 : floor;
  return Math.sign(value) * rounded;
}

/** Parse a positive number or an exact "numerator/denominator" string. */
export function parsePositiveNumberOrRatio(raw) {
  if (typeof raw === 'number') return raw;
  const text = String(raw).trim();
  if (text.includes('/')) {
    const [numerator, denominator] = text.split('/').map(Number);
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
      throw new Error(`无效比值：${raw}`);
    }
    return numerator / denominator;
  }
  return Number(text);
}

/**
 * Convert a work-order gain tier to a positive linear sample multiplier.
 * Accepted forms:
 *   1.25                         // numeric linear multiplier (when gainUnit='linear')
 *   12                           // numeric dB (when gainUnit='db' or gainDbTiers)
 *   { db: 6 } / { gainDb: 6 }
 *   { linear: 1.25 } / { gain: 1.25 }
 *   { linear: '5/4' } or { linear: '1.25' } exact decimal/rational strings
 */
export function normalizeGainTier(tier, defaultUnit = 'db') {
  let db = null;
  let linear = null;
  let label;

  if (typeof tier === 'number') {
    if (!Number.isFinite(tier) || tier <= 0) throw new Error('增益档必须为正数。');
    if (defaultUnit === 'linear') linear = tier;
    else db = tier;
    label = String(tier);
  } else if (typeof tier === 'string') {
    const text = tier.trim();
    if (!text) throw new Error('增益档为空。');
    if (text.includes('/')) {
      const [a, b] = text.split('/').map(Number);
      if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0 || a <= 0) {
        throw new Error(`无效有理增益档：${tier}`);
      }
      linear = a / b;
    } else {
      const n = Number(text);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`无效增益档：${tier}`);
      if (defaultUnit === 'linear') linear = n;
      else db = n;
    }
    label = text;
  } else if (tier && typeof tier === 'object') {
    label = tier.label ?? tier.name ?? JSON.stringify(tier);
    if (tier.db !== undefined || tier.gainDb !== undefined || tier.dB !== undefined) {
      db = Number(tier.db ?? tier.gainDb ?? tier.dB);
    } else if (tier.linear !== undefined || tier.gainLinear !== undefined || tier.scale !== undefined) {
      linear = parsePositiveNumberOrRatio(tier.linear ?? tier.gainLinear ?? tier.scale);
    } else if (tier.gain !== undefined) {
      // Object form with a bare gain uses the order's declared unit.
      if (defaultUnit === 'linear') linear = Number(tier.gain);
      else db = Number(tier.gain);
    } else {
      throw new Error(`无法识别增益档：${JSON.stringify(tier)}`);
    }
  } else {
    throw new Error('增益档必须是数字、字符串或对象。');
  }

  if (db !== null) {
    if (!Number.isFinite(db)) throw new Error('增益 dB 必须为有限数。');
    linear = Math.pow(10, db / 20);
  }
  if (!Number.isFinite(linear) || linear <= 0) throw new Error('增益线性值必须为正。');
  return { id: label, db: 20 * Math.log10(linear), linear };
}

export function quantizeCode(sourceCode, gainLinear) {
  return roundHalfAwayFromZero(sourceCode * gainLinear);
}

/** RMS of integer PCM codes in a half-open frame interval. */
export function rmsCodes(samples, start = 0, end = samples.length) {
  if (end <= start) return 0;
  let sumSquares = 0;
  for (let i = start; i < end; i += 1) {
    const x = samples[i];
    sumSquares += x * x;
  }
  return Math.sqrt(sumSquares / (end - start));
}

export function rmsDbfs(rmsCode, fullScale = 32768) {
  return rmsCode > 0 ? 20 * Math.log10(rmsCode / fullScale) : -Infinity;
}
