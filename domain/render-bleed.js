// 串声渲染：母带 + 当前段接线产生的串声；校验帧整帧静音；再由公共增益档量化为 PCM16。
import {quantizeCode, codeToSample} from './pcm-codes.js';
import {crosstalkCode} from './solver.js';
import {measureWindows, effectiveMeasurement} from './measure-windows.js';

function routeAt(solution, segmentIndex, channel) {
  return solution.segments[segmentIndex][channel];
}

function segmentFor(solution, frame) {
  let segmentIndex = 0;
  while (segmentIndex < solution.switches.length && frame >= solution.switches[segmentIndex]) segmentIndex++;
  return segmentIndex;
}

// 先在浮点域合成「串声母带」（未加公共增益），校验帧输出零。
export function buildMix(order, solution) {
  const count = order.master.count;
  const mix = new Float64Array(order.totalFrames * count);
  const crosstalk = new Int16Array(order.totalFrames * count); // 原强度串声（整数码），供试听
  for (let frame = 0; frame < order.totalFrames; frame++) {
    if (order.checkSet.has(frame)) continue; // 校验帧静音
    const segmentIndex = segmentFor(solution, frame);
    for (let channel = 0; channel < count; channel++) {
      const route = routeAt(solution, segmentIndex, channel);
      const bleed = crosstalkCode(order, frame, route);
      const index = frame * count + channel;
      // 求解器已保证所选接线在其段内不超峰；null 仅作防御性回退到静音。
      crosstalk[index] = bleed ?? 0;
      mix[index] = codeToSample(order.masterCodes[index]) + codeToSample(bleed ?? 0);
    }
  }
  return {mix, crosstalk};
}

// 对一个公共增益档做完整量化回读；越界或超峰则该档淘汰。
function renderTier(order, mix, tier, ceilingCode) {
  const count = order.master.count;
  const codes = new Int16Array(mix.length);
  let peak = 0;
  for (let i = 0; i < mix.length; i++) {
    const code = quantizeCode(mix[i] * tier.linear);
    if (code === null) return null; // 越界淘汰
    if (Math.abs(code) > peak) peak = Math.abs(code);
    codes[i] = code;
  }
  if (ceilingCode !== null && peak > ceilingCode) return null; // 超峰淘汰
  const samples = Float32Array.from(codes, codeToSample);
  return {codes, samples, peak};
}

// 公共增益：按回读有效帧 RMS 最贴近目标，同差取小档；无有效窗或合格档返回 null。
// 距离在整数码域比较，半码以内视为同差，避免浮点路径造成的伪差异。
const EQUAL_DISTANCE_EPSILON = 0.5;
export function chooseCommonGain(order, solution, options = {}) {
  const {mix, crosstalk} = buildMix(order, solution);
  const ceilingCode = options.ceilingDb === undefined || options.ceilingDb === null
    ? null
    : Math.floor(Math.pow(10, options.ceilingDb / 20) * 32768);
  const targetCode = Math.pow(10, order.targetDb / 20) * 32768;
  let best = null;
  for (const tier of order.gainTiers) {
    const rendered = renderTier(order, mix, tier, ceilingCode);
    if (rendered === null) continue; // 越界或超峰淘汰
    const records = measureWindows(order, rendered.samples);
    const measurement = effectiveMeasurement(records);
    if (measurement === null) continue; // 无有效窗淘汰
    const rmsCode = measurement.rms * 32768; // 回读实码域 RMS
    const distance = Math.abs(rmsCode - targetCode);
    const closer = best === null || distance < best.distance - EQUAL_DISTANCE_EPSILON;
    const equidistant = best !== null && Math.abs(distance - best.distance) <= EQUAL_DISTANCE_EPSILON;
    if (closer || (equidistant && tier.linear < best.tier.linear)) {
      best = {tier, distance, records, measurement, ...rendered};
    }
  }
  if (best === null) return {deliverable: false, reason: '无有效窗或合格增益档，停交。', mix, crosstalk};
  return {deliverable: true, mix, crosstalk, ...best};
}
