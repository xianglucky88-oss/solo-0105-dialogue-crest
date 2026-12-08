import {sampleOffset} from './channels.js';
import {pcm16} from './quantize.js';

// 按选定方案成片：周期可保留、删除或在尾部复制一次；各路（声道）同剪。
// 同步样帧、保护字头与签样窗原样保留。map[成片帧] = 源帧，供签样窗定位与峰计核对。
// 新接合只来自编辑动作：删除造成的贴合，以及复制块两端的贴合；同步点天然接缝不计。
export function assemble(audio, order, choices) {
  const {count, rate, samples} = audio;
  const blocks = [];
  const junctions = [];
  const edits = [];
  let outputFrames = 0;
  let pendingBoundary = null; // 上一个编辑动作要求在下一块首登记的接合
  // 登记一次块发射；pendingBoundary 非空时块首是由编辑动作造成的新接合。
  const emit = (start, end) => {
    if (end <= start) return;
    if (pendingBoundary && outputFrames > 0) {
      junctions.push({outputFrame: outputFrames, left: null, right: start, ...pendingBoundary});
    }
    pendingBoundary = null;
    blocks.push({start, end, outputStart: outputFrames});
    outputFrames += end - start;
  };
  for (let segment = 0; segment < order.syncs.length - 1; segment++) {
    const head = order.syncs[segment], tail = order.syncs[segment + 1];
    emit(head, head + 1); // 同步样帧不改
    let cursor = head + 1;
    const local = order.periods.filter(period => period.start >= head && period.end <= tail)
      .sort((a, b) => a.start - b.start);
    for (const period of local) {
      if (cursor < period.start) emit(cursor, period.start);
      const name = choices.get(period.index);
      if (name === 'retain') {
        emit(period.start, period.end);
        edits.push({kind: 'retain', period: period.index, outputFrame: blocks.at(-1).outputStart});
      } else if (name === 'delete') {
        edits.push({kind: 'delete', period: period.index, outputFrame: outputFrames});
        pendingBoundary = {kind: 'delete-close', period: period.index};
      } else if (name === 'copy') {
        emit(period.start, period.end);
        edits.push({kind: 'copy-first', period: period.index, outputFrame: blocks.at(-1).outputStart});
        pendingBoundary = {kind: 'copy-repeat', period: period.index};
        emit(period.start, period.end);
        edits.push({kind: 'copy-repeat', period: period.index, outputFrame: blocks.at(-1).outputStart});
        pendingBoundary = {kind: 'copy-tail', period: period.index};
      } else throw new Error(`第 ${period.index + 1} 周期缺少选定操作。`);
      cursor = period.end;
    }
    if (cursor < tail) emit(cursor, tail);
    pendingBoundary = null; // 段尾无后续块，接合落在同步帧上，属天然接缝
  }
  const output = new Float32Array(outputFrames * count);
  const map = new Array(outputFrames);
  for (const block of blocks) {
    const length = block.end - block.start;
    output.set(samples.subarray(sampleOffset(audio, block.start), sampleOffset(audio, block.end)), block.outputStart * count);
    for (let frame = 0; frame < length; frame++) map[block.outputStart + frame] = block.start + frame;
  }
  for (const junction of junctions) junction.left = map[junction.outputFrame - 1];
  return {audio: {rate, frames: outputFrames, count, samples: output}, map, blocks, edits,
    junctions: dedupe(junctions), retainedFrames: outputFrames, sourceFrames: audio.frames};
}
function dedupe(junctions) {
  const seen = new Set();
  return junctions.filter(junction => seen.has(junction.outputFrame) ? false : (seen.add(junction.outputFrame), true));
}

// 量化后的逐路码差限：每个新接合两侧相邻样帧，各声道分别守限。
export function junctionCodeChecks(source, assembled, limit) {
  if (limit === null || limit === undefined) return {passed: true, checks: []};
  const codes = new Int16Array(source.samples.length);
  for (let i = 0; i < codes.length; i++) codes[i] = pcm16(source.samples[i]);
  const output = assembled.audio;
  const checks = [];
  for (const junction of assembled.junctions) {
    const at = junction.outputFrame;
    if (at <= 0 || at >= output.frames) continue;
    for (let channel = 0; channel < output.count; channel++) {
      const right = codes[assembled.map[at] * output.count + channel];
      const left = codes[assembled.map[at - 1] * output.count + channel];
      const delta = Math.abs(right - left);
      checks.push({junction: at, channel, delta, limit, passed: delta <= limit});
    }
  }
  return {passed: checks.every(row => row.passed), checks};
}
