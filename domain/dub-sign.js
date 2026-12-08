import {sumSquares} from './energy.js';
import {rmsLevel} from './decibels.js';

// 签样窗校验：每个窗以原完整样帧单独过门；搬移后即便紧邻也各自判定，只测有效窗。
// 成片帧经 map 映回源帧；窗内样帧须连续对应同一原窗，跨编辑块的映射视为破损。
export function signatureChecks(source, assembled, order, floor) {
  void source;
  const output = assembled.audio;
  const windows = order.windows.map((window, index) => {
    const located = locate(assembled.map, window);
    if (!located) return {...window, index, valid: false, accepted: false, reason: '签样窗在成片中不再完整连续。'};
    const sum = sumSquares(output, located.start, located.end);
    const count = (located.end - located.start) * output.count;
    const dB = rmsLevel(sum / count); // 每个窗独立求电平、独立过门，不与邻窗合并
    return {...window, index, outputStart: located.start, outputEnd: located.end,
      frames: located.end - located.start, dB, valid: true, accepted: dB >= floor};
  });
  // 只测有效窗：仅把完整且过门的窗交给后续对白测量。
  const records = windows.filter(window => window.valid && window.accepted)
    .map(({start, end, outputStart, outputEnd, dB}) =>
      ({start: outputStart, end: outputEnd, sourceStart: start, sourceEnd: end, dB, accepted: true}));
  const broken = windows.filter(window => !window.valid);
  const valid = windows.filter(window => window.valid);
  return {windows, broken, valid, records,
    passed: broken.length === 0 && valid.every(window => window.accepted)};
}

// 在成片映射中定位原窗 [start,end)。工单已保证窗内不含任何周期，
// 故窗内样帧既不会被删除也不会被复制，仅随前段删改整体平移；二分找其成片起点。
function locate(map, window) {
  let low = 0, high = map.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (map[middle] < window.start) low = middle + 1;
    else high = middle;
  }
  const start = low;
  const length = window.end - window.start;
  if (start + length > map.length) return null;
  for (let frame = 0; frame < length; frame++) {
    if (map[start + frame] !== window.start + frame) return null;
  }
  return {start, end: start + length};
}
