// PCM16 整数码域工具：串声求解与量化都在整数码上进行，避免浮点歧义。
export function toCodes(audio) {
  const codes = new Int16Array(audio.samples.length);
  for (let i = 0; i < codes.length; i++) codes[i] = Math.round(audio.samples[i] * 32768);
  return codes;
}
// 半码远离零：+0.5 向上、-0.5 向下。
export function roundHalfAway(value) {
  return value >= 0 ? Math.floor(value + 0.5) : Math.ceil(value - 0.5);
}
// 把浮点样本（-1..1 归一化）量化为 PCM16 整数码；越界返回 null 交由上层淘汰该档。
export function quantizeCode(value) {
  const code = roundHalfAway(value * 32768);
  return code < -32768 || code > 32767 ? null : code;
}
// 码域量化：参考整数码乘增益档线性系数后，按半码远离零取整；越界返回 null。
export function scaleCode(code, linear) {
  const scaled = roundHalfAway(code * linear);
  return scaled < -32768 || scaled > 32767 ? null : scaled;
}
export function codeToSample(code) {return code / 32768;}
