// 串声工单主编排：解析 → 求解接线 → 渲染串声 → 公共增益 → 可交性裁决。
import {parseOrder} from './order.js';
import {solve} from './solver.js';
import {chooseCommonGain} from './render-bleed.js';
import {wave} from './wave.js';

// 处理一份工单。返回：
// {deliverable:false, status:'conflict'|'ambiguous'|'halt', ...} 停交
// {deliverable:true,  status:'unique',  wav, output, report, ...} 可交
export function processTicket(rawOrder, options = {}) {
  const order = parseOrder(rawOrder);
  const solved = solve(order);
  if (solved.status !== 'unique') {
    return {deliverable: false, ...solved};
  }
  const gain = chooseCommonGain(order, solved.solution, options);
  if (!gain.deliverable) {
    return {deliverable: false, status: 'halt', reason: gain.reason, order, solution: solved.solution};
  }
  const output = {rate: order.master.rate, frames: order.totalFrames, count: order.master.count, samples: gain.samples};
  const wav = wave(output);
  const report = buildReport(order, solved.solution, gain, output);
  return {deliverable: true, status: 'unique', order, solution: solved.solution, gain, output, wav, report};
}

function buildReport(order, solution, gain, output) {
  return {
    schema: 'dialogue-crest/bleed-1',
    rate: output.rate,
    frames: output.frames,
    channels: output.count,
    switches: solution.switches,
    wiring: solution.segments.map(channels => channels.map(route => ({
      reference: order.references[route.referenceIndex].id,
      delayFrames: route.delay,
      gainDb: route.tier.db,
    }))),
    commonGain: {db: gain.tier.db, linear: gain.tier.linear},
    measurement: {rms: gain.measurement.rms, dB: gain.measurement.dB, windows: gain.measurement.frames},
    peak: gain.peak,
    checkFrames: order.checkFrames,
    windows: gain.records.map(({start, end, dB, accepted}) => ({start, end, dB: Number.isFinite(dB) ? dB : null, accepted})),
  };
}
