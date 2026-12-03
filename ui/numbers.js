export function bounded(input, min, max, integer = false) {
  const n = input.valueAsNumber;
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new Error(`请输入 ${min} 到 ${max} 之间${integer ? '的整数' : '的数值'}。`);
  }
  return n;
}
