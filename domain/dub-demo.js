import {demo} from './demo.js';

// 帧点级配音工单示例：两路同剪，含同步点、保护字头、签样窗与三个互不重叠整周期。
export function dubDemo() {
  const audio = demo();
  const rate = audio.rate;
  const at = seconds => Math.round(seconds * rate);
  const order = {
    syncs: [0, at(2.3), at(4.6), audio.frames],
    guards: [[at(0.05), at(0.15)], [at(2.35), at(2.45)]],
    windows: [[at(0.8), at(1.1)], [at(3.0), at(3.3)]],
    codeLimit: 26000,
    periods: [
      {start: at(1.2), end: at(1.6), actions: {
        retain: {allowed: true, cost: 0}, delete: {allowed: true, cost: 4}, copy: {allowed: true, cost: 6}}},
      {start: at(1.7), end: at(2.1), actions: {
        retain: {allowed: true, cost: 0}, delete: {allowed: true, cost: 2}}},
      {start: at(3.4), end: at(3.8), actions: {
        retain: {allowed: true, cost: 0}, delete: {allowed: true, cost: 3}, copy: {allowed: true, cost: 5}}},
    ],
  };
  return {audio, order};
}
