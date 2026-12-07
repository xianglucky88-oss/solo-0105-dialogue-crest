// 精确十进制 / 有理数运算。
// 台账精确同电平等式要求“按工单统一精度登记的实测 RMS 乘各自倍率，精确相等”，
// 不能用二进制浮点直接比较（例如 0.1*3 !== 0.3）。
// 工单里的倍率与登记 RMS 都是有限十进制数，这里把它们解析成 BigInt 分数后精确比较。

export class DecimalError extends Error {}

// 把 JSON 数字或十进制字符串解析为精确分数 { n: BigInt(分子), d: BigInt(分母) }（正数）。
export function decimalRat(value) {
  let text;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) throw new DecimalError(`倍率/读数必须是有限正数：${value}`);
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
    if (!/^\+?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) {
      throw new DecimalError(`无法解析的十进制数：${value}`);
    }
  } else {
    throw new DecimalError(`倍率/读数必须是数字或十进制字符串：${String(value)}`);
  }

  const match = text.match(/^([+-]?\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) throw new DecimalError(`无法解析的十进制数：${text}`);
  let digits = match[1] + (match[2] ?? '');
  let fractional = (match[2] ?? '').length;
  const exponent = match[3] ? Number(match[3]) : 0;
  if (!Number.isFinite(exponent) || Math.abs(exponent) > 1000) throw new DecimalError(`十进制指数超出范围：${text}`);

  let numerator = BigInt(digits.replace(/^\+/, ''));
  let denominator = 10n ** BigInt(fractional);
  // 应用科学计数法指数：指数为正则乘 10^e，为负则乘分母。
  if (exponent >= 0) numerator *= 10n ** BigInt(exponent);
  else denominator *= 10n ** BigInt(-exponent);
  if (numerator <= 0n) throw new DecimalError(`倍率/读数必须为正数：${text}`);

  // 约分（仅用于键与展示，比较时交叉相乘即可）。
  const g = gcd(numerator, denominator);
  return { n: numerator / g, d: denominator / g, text };
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

export function ratKey(rat) {
  return `${rat.n}/${rat.d}`;
}

export function ratEqual(a, b) {
  return a.n * b.d === b.n * a.d;
}

// a * b 与 c * d 是否相等（四个分数）。
export function ratProductEqual(a, b, c, d) {
  return a.n * b.n * c.d * d.d === c.n * d.n * a.d * b.d;
}

// 把实测浮点 RMS 按工单统一精度（小数点后位数）登记为十进制字符串（四舍五入，正数半值向上）。
export function registerRms(value, precision) {
  if (!Number.isFinite(value) || value < 0) throw new DecimalError(`实测 RMS 非法：${value}`);
  if (!Number.isInteger(precision) || precision < 0 || precision > 12) {
    throw new DecimalError(`rmsPrecision 须为 0–12 的整数，收到 ${precision}`);
  }
  if (value === 0) return (0).toFixed(precision);
  // 用 BigInt 做半值向上的定点舍入，避免 Number 乘法的二进制误差。
  const scale = 10n ** BigInt(precision);
  // 先把 value 转成足够长的十进制近似：使用 toFixed(12) 取得稳定的十进制展开。
  const long = value.toFixed(12);
  const [intPart, fracPart = ''] = long.split('.');
  const padded = (fracPart + '0'.repeat(precision + 1)).slice(0, precision + 1);
  const scaled = BigInt(intPart) * scale + BigInt(padded.slice(0, precision) || '0');
  const nextDigit = Number(padded[precision] ?? '0');
  let rounded = scaled;
  if (nextDigit >= 5) rounded += 1n;
  const intDigits = rounded / scale;
  const fracDigits = (rounded % scale).toString().padStart(precision, '0');
  return precision === 0 ? intDigits.toString() : `${intDigits.toString()}.${fracDigits}`;
}

export function ratToNumber(rat) {
  return Number(rat.n) / Number(rat.d);
}
