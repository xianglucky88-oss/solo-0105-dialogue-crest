import {dubOrder} from './dub-order.js';
import {segmentPlans, actionSignature} from './dub-plan.js';
import {assemble, junctionCodeChecks} from './dub-assemble.js';
import {signatureChecks} from './dub-sign.js';
import {gate} from './gate.js';
import {measurement} from './measurement.js';
import {peak} from './peak.js';
import {gain} from './gain.js';
import {render} from './render.js';
import {wave} from './wave.js';
import {decode} from './decode.js';

// 帧点级配音编辑总流程：先按原码及次序成片并守全部硬约束，再用现有门限、目标、峰限校准。
// 先最小化编辑总代价；同价比较所选操作的录入序号序列，前缀相等取短。
// 无解时保留旧件并标出冲突点、窗或接合。
export function dub(source, raw, preferences, previous = null) {
  const order = dubOrder(raw, source);
  const conflicts = [];
  const candidates = enumerate(order);
  for (const candidate of candidates) {
    const assembled = assemble(source, order, candidate.choices);
    const seam = junctionCodeChecks(source, assembled, order.limit);
    if (!seam.passed) {conflicts.push({key: candidate.key, seams: seam.checks.filter(row => !row.passed)}); continue;}
    const signed = signatureChecks(source, assembled, order, preferences.floor);
    if (!signed.passed) {conflicts.push({key: candidate.key, windows: signed.broken.concat(signed.valid.filter(w => !w.accepted))}); continue;}
    const calibrated = calibrateAssembled(assembled, signed, preferences);
    return {...candidate, order, assembled, ...seam, signed, ...calibrated, solvable: true};
  }
  return {solvable: false, order, conflicts, previous};
}

function enumerate(order) {
  const segmentCount = order.syncs.length - 1;
  const perSegment = [];
  for (let segment = 0; segment < segmentCount; segment++) {
    perSegment.push(segmentPlans({start: order.syncs[segment], end: order.syncs[segment + 1]}, order.periods));
  }
  const indexById = Object.fromEntries(order.periods.map(period => [period.index, period.index]));
  const combos = [];
  const chosen = [];
  const visit = segment => {
    if (segment === segmentCount) {
      const choices = new Map();
      let cost = 0;
      const signature = [];
      for (const [seg, plan] of chosen.entries()) {
        cost += plan.cost;
        plan.actions.forEach((name, at) => choices.set(plan.periods[at], name));
        signature.push(...actionSignature(plan, indexById));
      }
      combos.push({cost, signature, choices, key: chosen.map((plan, seg) => `${seg}:${plan.actions.join('.')}`).join('|')});
      return;
    }
    for (const plan of perSegment[segment]) {
      chosen[segment] = plan;
      visit(segment + 1);
    }
  };
  visit(0);
  combos.sort((a, b) => (a.cost - b.cost) || compareSignature(a.signature, b.signature));
  return combos;
}

function compareSignature(left, right) {
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) if (left[i] !== right[i]) return left[i] - right[i];
  return left.length - right.length;
}

function calibrateAssembled(assembled, signed, preferences) {
  const audio = assembled.audio;
  // 只测有效窗：签名校验已保证全部过门，这里仍以门限记录作为对白测量集。
  const windows = signed.records.map(({start, end}) => ({start, end}));
  const records = gate(audio, windows, preferences.floor).filter(record => record.accepted);
  const original = measurement(records);
  const highest = peak(audio);
  const decision = gain(original, highest, preferences);
  const rendered = render(audio, decision.scale);
  const wav = wave(rendered);
  const output = decode(wav);
  const actual = peak(output);
  // 全片峰计实际留存和重复样点：成片峰帧映回源帧，再据块表判断该源帧是否被重复。
  actual.sourceFrame = assembled.map[actual.frame] ?? null;
  actual.repeated = isRepeated(assembled.blocks, actual.sourceFrame);
  const after = measurement(gate(output, windows, -Infinity));
  return {rendered, wav, output, gain: decision, peak: actual, dialog: {original, after}};
}

// 同一源帧被两个不同块覆盖，即来自尾部复制的重复样点。
function isRepeated(blocks, sourceFrame) {
  if (sourceFrame === null || sourceFrame === undefined) return false;
  let hits = 0;
  for (const block of blocks) {
    if (sourceFrame >= block.start && sourceFrame < block.end) {
      hits += 1;
      if (hits > 1) return true;
    }
  }
  return false;
}
