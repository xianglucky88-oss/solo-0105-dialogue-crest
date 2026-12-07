// 合成串声工单与端到端自测（独立用例，不参与浏览器构建）。
// 运行：node tools/cases/run-cases.js
import assert from 'node:assert/strict';
import {processTicket} from '../../domain/ticket.js';
import {verifyReturnedWav} from '../../domain/verify.js';
import {createApprovalStore} from '../../domain/approval.js';
import {listeningBuffers} from '../../domain/listen-modes.js';
import {quantizeCode, scaleCode, codeToSample} from '../../domain/pcm-codes.js';
import {buildMix} from '../../domain/render-bleed.js';
import {crosstalkCode} from '../../domain/solver.js';
import {measureWindows, effectiveMeasurement} from '../../domain/measure-windows.js';
import {decode} from '../../domain/decode.js';

const rate = 8000;
const frames = 4000;
const count = 2;
// 增益档：0/6/12 dB 与整数线性档 2，覆盖两种档形；与 order.parseTiers 等价补全 linear。
const gainTiers = [
  {db: 0, linear: Math.pow(10, 0 / 20)},
  {linear: 2},
  {db: 12, linear: Math.pow(10, 12 / 20)},
];

function audio(codes, channels = 1) {
  return {rate, frames: codes.length / channels, count: channels, samples: Float32Array.from(codes, c => c / 32768)};
}
// 确定性伪随机码，避免取整到零的巧合。
function pseudo(seed, length, scale = 4000) {
  let state = seed;
  const out = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    out[i] = Math.trunc((((state % 2000) / 1000) - 1) * scale);
  }
  return out;
}

function buildBase(overrides = {}) {
  const refA = pseudo(7, frames, 3000);
  const refB = pseudo(99, frames, 3000);
  const master = new Int16Array(frames * count);
  const leftProgram = pseudo(21, frames, 2000);
  const rightProgram = pseudo(33, frames, 2000);
  for (let f = 0; f < frames; f++) {
    master[f * 2] = leftProgram[f];
    master[f * 2 + 1] = rightProgram[f];
  }
  const order = {
    master: audio(master, count),
    references: [{id: 'A', audio: audio(refA)}, {id: 'B', audio: audio(refB)}],
    checks: [],
    switchRanges: [],
    gate: {windowFrames: 200, floorDb: -60},
    targetDb: -18,
    gainTiers,
    delayMax: 4,
    ...overrides,
  };
  return {order, refA, refB, master};
}

// 依据已知真值生成校验码。
function expectedBleed(refs, frame, route) {
  const source = frame - route.delay;
  if (source < 0) return 0;
  const raw = refs[route.ref][source];
  const value = raw * gainTiers[route.tierIndex].linear;
  if (value > 32767 || value < -32768) return null;
  return value >= 0 ? Math.floor(value + 0.5) : Math.ceil(value - 0.5);
}

// 给基础工单写入可唯一确定接线的校验帧（参考 A/B，左延迟 1、右延迟 2，0dB 档）。
function addDeterministicChecks(order, refA, refB, checkFrameList = [10, 900]) {
  const refs = [refA, refB];
  const routes = [{ref: 0, delay: 1, tierIndex: 0}, {ref: 1, delay: 2, tierIndex: 0}];
  for (const frame of checkFrameList) {
    for (let channel = 0; channel < count; channel++) {
      order.checks.push({frame, channel, code: expectedBleed(refs, frame, routes[channel])});
      order.master.samples[frame * 2 + channel] = 0;
    }
  }
}

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test('唯一解：单段双声道不同参考，校验帧全吻合', () => {
  const {order, refA, refB} = buildBase();
  const refs = [refA, refB];
  const truth = [{routes: [{ref: 0, delay: 1, tierIndex: 0}, {ref: 1, delay: 3, tierIndex: 1}]}];
  const checkFramesList = [10, 500, 1500, 3999];
  for (const frame of checkFramesList) {
    for (let channel = 0; channel < count; channel++) {
      order.checks.push({frame, channel, code: expectedBleed(refs, frame, truth[0].routes[channel])});
      order.master.samples[frame * 2 + channel] = 0;
    }
  }
  const result = processTicket(order);
  assert.equal(result.deliverable, true, result.reason);
  assert.equal(result.status, 'unique');
  assert.deepEqual(result.solution.switches, []);
  assert.equal(result.solution.segments[0][0].referenceIndex, 0);
  assert.equal(result.solution.segments[0][0].delay, 1);
  assert.equal(result.solution.segments[0][1].referenceIndex, 1);
  assert.equal(result.solution.segments[0][1].delay, 3);
  for (const frame of checkFramesList) for (let c = 0; c < count; c++) assert.equal(result.gain.codes[frame * 2 + c], 0);
  const verdict = verifyReturnedWav(order, result.wav);
  assert.equal(verdict.passed, true);
});

test('校验冲突：校验码无法被任何接线解释', () => {
  const {order} = buildBase();
  order.checks = [{frame: 100, channel: 0, code: 30000}];
  order.master.samples[100 * 2] = 0; order.master.samples[100 * 2 + 1] = 0;
  const result = processTicket(order);
  assert.equal(result.deliverable, false);
  assert.equal(result.status, 'conflict');
  const verdict = verifyReturnedWav(order, new ArrayBuffer(0));
  assert.equal(verdict.stage, 'deliverability');
});

test('换线严格递增：两段真值，换线点唯一落在候选范围', () => {
  const {order, refA, refB} = buildBase();
  order.switchRanges = [[900, 1100]];
  const switchAt = 1000;
  const refs = [refA, refB];
  const truth = [
    {routes: [{ref: 0, delay: 0, tierIndex: 0}, {ref: 0, delay: 2, tierIndex: 0}]},
    {routes: [{ref: 1, delay: 1, tierIndex: 0}, {ref: 1, delay: 1, tierIndex: 0}]},
  ];
  const checkFramesList = [50, 500, 999, 1000, 1001, 2500, 3999];
  for (const frame of checkFramesList) {
    const seg = truth[frame >= switchAt ? 1 : 0];
    for (let channel = 0; channel < count; channel++) {
      order.checks.push({frame, channel, code: expectedBleed(refs, frame, seg.routes[channel])});
      order.master.samples[frame * 2 + channel] = 0;
    }
  }
  const result = processTicket(order);
  assert.equal(result.deliverable, true, result.reason);
  assert.deepEqual(result.solution.switches, [switchAt]);
  assert.equal(result.solution.segments[0][0].referenceIndex, 0);
  assert.equal(result.solution.segments[1][0].referenceIndex, 1);
});

test('多解串码不一致：报最早帧及声道', () => {
  const refA = new Int16Array(frames);
  const refB = new Int16Array(frames);
  refA.fill(500); refB.fill(500);
  refA[1200] = 501; // 1200 帧起两参考串码不同
  const order = {
    master: {rate, frames, count: 1, samples: new Float32Array(frames)},
    references: [{id: 'A', audio: audio(refA)}, {id: 'B', audio: audio(refB)}],
    checks: [{frame: 100, channel: 0, code: 500}, {frame: 800, channel: 0, code: 500}],
    switchRanges: [],
    gate: {windowFrames: 200, floorDb: -80},
    targetDb: -18,
    gainTiers: [{db: 0}],
    delayMax: 0,
  };
  const result = processTicket(order);
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.firstDifference.frame, 1200);
  assert.equal(result.firstDifference.channel, 0);
  assert.equal(result.deliverable, false);
});

test('多解但全片串码一致：视为可交', () => {
  const refA = new Int16Array(frames); refA.fill(1200);
  const refB = new Int16Array(frames); refB.fill(1200);
  const order = {
    master: {rate, frames, count: 1, samples: new Float32Array(frames)},
    references: [{id: 'A', audio: audio(refA)}, {id: 'B', audio: audio(refB)}],
    checks: [{frame: 10, channel: 0, code: 1200}],
    switchRanges: [],
    gate: {windowFrames: 200, floorDb: -80},
    targetDb: -18,
    gainTiers: [{db: 0}],
    delayMax: 0,
  };
  const result = processTicket(order);
  assert.equal(result.deliverable, true);
  assert.equal(result.status, 'unique');
});

test('空窗不取：整窗都是校验帧时不参与，仍有其余有效窗', () => {
  const {order, refA, refB} = buildBase({gate: {windowFrames: 100, floorDb: -60}});
  const refs = [refA, refB];
  const routes = [{ref: 0, delay: 1, tierIndex: 0}, {ref: 1, delay: 2, tierIndex: 0}];
  // 首窗 100 帧全部设为校验帧，该窗分母应为零并被跳过；其余窗仍有有效信号。
  for (let frame = 0; frame < 100; frame++) {
    for (let channel = 0; channel < count; channel++) {
      order.checks.push({frame, channel, code: expectedBleed(refs, frame, routes[channel])});
      order.master.samples[frame * 2 + channel] = 0;
    }
  }
  const result = processTicket(order);
  assert.equal(result.deliverable, true);
  assert.equal(result.gain.records[0].denominator, 0);
  assert.equal(result.gain.records[0].accepted, false);
  assert.ok(result.gain.records[0].dB === null || !Number.isFinite(result.gain.records[0].dB));
});

test('无有效窗停交：门限高于一切', () => {
  const {order, refA, refB} = buildBase({gate: {windowFrames: 200, floorDb: 0}});
  const refs = [refA, refB];
  const routes = [{ref: 0, delay: 0, tierIndex: 0}, {ref: 1, delay: 0, tierIndex: 0}];
  for (const frame of [10, 800]) {
    for (let channel = 0; channel < count; channel++) {
      order.checks.push({frame, channel, code: expectedBleed(refs, frame, routes[channel])});
      order.master.samples[frame * 2 + channel] = 0;
    }
  }
  const result = processTicket(order);
  assert.equal(result.deliverable, false);
  assert.equal(result.status, 'halt');
});

test('越界淘汰：全部公共档量化越界时停交', () => {
  // 母带码 20000，串声码 3000；接线档可解，但最小公共档（2 倍）也让混合码越过 32767。
  const refA = new Int16Array(frames); refA.fill(3000);
  const master = new Int16Array(frames); master.fill(20000);
  const order = {
    master: audio(master, 1),
    references: [{id: 'A', audio: audio(refA)}],
    checks: [{frame: 5, channel: 0, code: 3000}],
    switchRanges: [],
    gate: {windowFrames: 200, floorDb: -80},
    targetDb: -6,
    routeTiers: [{db: 0, linear: 1}],
    gainTiers: [{linear: 2}, {db: 12, linear: Math.pow(10, 12 / 20)}],
    delayMax: 0,
  };
  order.master.samples[5] = 0;
  const result = processTicket(order);
  assert.equal(result.deliverable, false);
  assert.equal(result.status, 'halt');
});

test('公共增益按 RMS 最贴目标、同差取小档', async () => {
  const {order, refA, refB} = buildBase();
  const refs = [refA, refB];
  const routes = [{ref: 0, delay: 1, tierIndex: 0}, {ref: 1, delay: 3, tierIndex: 1}];
  for (const frame of [10, 800, 3000]) {
    for (let channel = 0; channel < count; channel++) {
      order.checks.push({frame, channel, code: expectedBleed(refs, frame, routes[channel])});
      order.master.samples[frame * 2 + channel] = 0;
    }
  }
  const result = processTicket(order);
  assert.equal(result.deliverable, true, result.reason);
  // 独立复算：合格档中 |RMS-目标| 最小，同差取线性较小者。
  const target = Math.pow(10, order.targetDb / 20);
  const parsed = result.order;
  const {mix} = buildMix(parsed, result.solution);
  let expected = null;
  for (const tier of parsed.gainTiers) {
    let overflow = false;
    const codes = new Int16Array(mix.length);
    for (let i = 0; i < mix.length; i++) {
      const code = quantizeCode(mix[i] * tier.linear);
      if (code === null) {overflow = true; break;}
      codes[i] = code;
    }
    if (overflow) continue;
    const samples = Float32Array.from(codes, codeToSample);
    const measurement = effectiveMeasurement(measureWindows(parsed, samples));
    if (!measurement) continue;
    const distance = Math.abs(measurement.rms - target);
    if (expected === null || distance < expected.distance ||
      (distance === expected.distance && tier.linear < expected.linear)) {
      expected = {linear: tier.linear, distance};
    }
  }
  assert.equal(result.report.commonGain.linear, expected.linear);
});

test('同差取小档：构造等距两档时选线性较小者', () => {
  // 恒定母带码 1000、无串声；两档线性 1 与 2，目标 RMS 取两者正中（线性 1.5 对应码幅）。
  const frames2 = 200;
  const refA = new Int16Array(frames2);
  const master = new Int16Array(frames2); master.fill(1000);
  const order = {
    master: audio(master, 1),
    references: [{id: 'A', audio: audio(refA)}],
    checks: [{frame: 0, channel: 0, code: 0}],
    switchRanges: [],
    gate: {windowFrames: 50, floorDb: -80},
    targetDb: 20 * Math.log10(1500 / 32768), // 1000*1 与 1000*2 的正中
    routeTiers: [{db: 0, linear: 1}],
    gainTiers: [{linear: 1}, {linear: 2}],
    delayMax: 0,
  };
  order.master.samples[0] = 0;
  const result = processTicket(order);
  assert.equal(result.deliverable, true, result.reason);
  assert.equal(result.report.commonGain.linear, 1); // 同差取小
});

test('半码远离零与越界判定', () => {
  // 样本域：归一化值乘 32768 后半码远离零。
  assert.equal(quantizeCode(1.5 / 32768), 2);
  assert.equal(quantizeCode(-1.5 / 32768), -2);
  assert.equal(quantizeCode(0.4 / 32768), 0);
  assert.equal(quantizeCode(1.0001), null);  // 超过 +32767
  assert.equal(quantizeCode(-1.0001), null); // 低于 -32768
  // 码域：整数码乘线性档后取整，越界返回 null。
  assert.equal(scaleCode(3, 0.5), 2);    // 1.5 → 远离零到 2
  assert.equal(scaleCode(-3, 0.5), -2);  // -1.5 → 远离零到 -2
  assert.equal(scaleCode(20000, 2), null);
  assert.equal(scaleCode(-20000, 2), null);
  assert.equal(scaleCode(5, 0), 0);
});

test('批准与撤校验帧重判：撤掉后可交再批准替换，旧件可取', () => {
  const {order, refA, refB} = buildBase();
  const refs = [refA, refB];
  const routes = [{ref: 0, delay: 1, tierIndex: 0}, {ref: 1, delay: 2, tierIndex: 0}];
  for (const frame of [10, 900]) {
    for (let channel = 0; channel < count; channel++) {
      order.checks.push({frame, channel, code: expectedBleed(refs, frame, routes[channel])});
      order.master.samples[frame * 2 + channel] = 0;
    }
  }
  const store = createApprovalStore();
  const first = store.submit(order);
  assert.equal(first.result.deliverable, true);
  const approved = store.approve(first.result);
  assert.ok(approved.approved.report);
  const revised = store.revise(order, [10]);
  assert.equal(revised.result.order.checkFrames.length, 2); // 帧 900 两声道仍在
  assert.equal(revised.result.deliverable, true);
  const second = store.approve(revised.result);
  assert.ok(second.replaced);
  assert.deepEqual(second.approved.checkFrames.map(c => c.frame), [900, 900]);
  assert.ok(store.current());
  // 撤到零校验帧时应无法唯一裁决，旧批准件仍可取。
  const emptied = store.revise(order, [10, 900]);
  assert.equal(emptied.result.deliverable, false);
  assert.ok(store.current());
});

test('形制错误：截断 WAV 报 format 阶段', () => {
  const {order, refA, refB} = buildBase();
  addDeterministicChecks(order, refA, refB);
  const result = processTicket(order);
  const truncated = result.wav.slice(0, result.wav.byteLength - 4);
  const verdict = verifyReturnedWav(order, truncated);
  assert.equal(verdict.passed, false);
  assert.equal(verdict.stage, 'format');
});

test('实码首差：篡改一个样本报帧与声道', () => {
  const {order, refA, refB} = buildBase();
  addDeterministicChecks(order, refA, refB);
  const result = processTicket(order);
  const bad = result.wav.slice(0);
  new DataView(bad).setInt16(44 + (200 * count + 1) * 2, 1234, true); // 帧 200 右声道
  const verdict = verifyReturnedWav(order, bad);
  assert.equal(verdict.stage, 'samples');
  assert.equal(verdict.firstDifference.frame, 200);
  assert.equal(verdict.firstDifference.channel, 1);
});

test('三种听法帧数声道一致，串声听法不含母带节目', () => {
  const {order, refA, refB} = buildBase();
  addDeterministicChecks(order, refA, refB);
  const result = processTicket(order);
  const buffers = listeningBuffers(result.order, result.solution, result.gain);
  for (const buffer of Object.values(buffers)) {
    const decoded = decode(buffer);
    assert.equal(decoded.frames, frames);
    assert.equal(decoded.count, count);
  }
  const bleedOnly = decode(buffers.bleedOnly);
  assert.equal(Math.round(bleedOnly.samples[200 * 2] * 32768), result.gain.crosstalk[400]);
});

test('片头前参考为零：延迟大于帧号时串声码为零且校验通过', () => {
  const refA = pseudo(3, frames);
  const order = {
    master: {rate, frames, count: 1, samples: new Float32Array(frames)},
    references: [{id: 'A', audio: audio(refA)}],
    checks: [
      {frame: 2, channel: 0, code: 0},                 // 延迟 3 时帧 2 落在片头前，串声为零
      {frame: 100, channel: 0, code: refA[97]},       // 固定参考 A、0dB、延迟 3
    ],
    switchRanges: [],
    gate: {windowFrames: 200, floorDb: -80},
    targetDb: -18,
    gainTiers: [{db: 0, linear: 1}],
    delayMax: 4,
  };
  order.master.samples[2] = 0; order.master.samples[100] = 0;
  const result = processTicket(order);
  assert.equal(result.deliverable, true, result.reason);
  assert.equal(result.solution.segments[0][0].delay, 3);
});

test('两次换线严格递增、三段接线分别还原', () => {
  const {order, refA, refB} = buildBase();
  order.switchRanges = [[600, 800], [2200, 2400]];
  const s0 = 700, s1 = 2300;
  const refs = [refA, refB];
  const truth = [
    {routes: [{ref: 0, delay: 0, tierIndex: 0}, {ref: 0, delay: 1, tierIndex: 0}]},
    {routes: [{ref: 1, delay: 2, tierIndex: 0}, {ref: 1, delay: 0, tierIndex: 0}]},
    {routes: [{ref: 0, delay: 3, tierIndex: 0}, {ref: 1, delay: 1, tierIndex: 0}]},
  ];
  const segOf = frame => frame >= s1 ? 2 : frame >= s0 ? 1 : 0;
  for (const frame of [100, 699, 700, 1500, 2299, 2300, 3000, 3999]) {
    const seg = truth[segOf(frame)];
    for (let channel = 0; channel < count; channel++) {
      order.checks.push({frame, channel, code: expectedBleed(refs, frame, seg.routes[channel])});
      order.master.samples[frame * 2 + channel] = 0;
    }
  }
  const result = processTicket(order);
  assert.equal(result.deliverable, true, result.reason);
  assert.deepEqual(result.solution.switches, [s0, s1]);
  assert.equal(result.solution.segments[0][0].referenceIndex, 0);
  assert.equal(result.solution.segments[1][0].referenceIndex, 1);
  assert.equal(result.solution.segments[2][0].referenceIndex, 0);
  assert.equal(result.solution.segments[2][1].referenceIndex, 1);
});

test('校验帧逐码吻合：所有校验位置成品外的串声码等于工单校验码', async () => {
  const {order, refA, refB} = buildBase();
  const refs = [refA, refB];
  const routes = [{ref: 0, delay: 1, tierIndex: 0}, {ref: 1, delay: 2, tierIndex: 1}];
  const framesToCheck = [5, 333, 1234, 2777, 3990];
  for (const frame of framesToCheck) {
    for (let channel = 0; channel < count; channel++) {
      const code = expectedBleed(refs, frame, routes[channel]);
      order.checks.push({frame, channel, code});
      order.master.samples[frame * 2 + channel] = 0;
    }
  }
  const result = processTicket(order);
  assert.equal(result.deliverable, true, result.reason);
  // 校验帧成品静音；且求解器所选接线在每个校验帧上的串声码必须等于工单校验码。
  let segmentIndex = 0;
  for (const check of order.checks) {
    while (segmentIndex < result.solution.switches.length && check.frame >= result.solution.switches[segmentIndex]) segmentIndex++;
    const route = result.solution.segments[segmentIndex][check.channel];
    assert.equal(crosstalkCode(result.order, check.frame, route), check.code);
    assert.equal(result.gain.codes[check.frame * count + check.channel], 0);
  }
});

test('验回在工单不可交时只报可交性，不解读 WAV', () => {
  const {order} = buildBase();
  order.checks = [{frame: 100, channel: 0, code: 30000}];
  order.master.samples[200] = 0; order.master.samples[201] = 0;
  order.master.samples[100 * 2] = 0; order.master.samples[100 * 2 + 1] = 0;
  const verdict = verifyReturnedWav(order, new ArrayBuffer(123));
  assert.equal(verdict.passed, false);
  assert.equal(verdict.stage, 'deliverability');
  assert.equal(verdict.deliverable, false);
});

test('保留帧数与声道：成品与母带同帧数同声道数', () => {
  const {order, refA, refB} = buildBase();
  addDeterministicChecks(order, refA, refB);
  const result = processTicket(order);
  assert.equal(result.output.frames, order.master.frames);
  assert.equal(result.output.count, order.master.count);
  assert.equal(result.gain.codes.length, order.master.frames * order.master.count);
});

test('超峰淘汰：峰值上限低于成品峰时停交，放宽后可交', () => {
  const length = 400;
  const refA = new Int16Array(length);
  const master = new Int16Array(length); master.fill(10000);
  const order = {
    master: audio(master, 1),
    references: [{id: 'A', audio: audio(refA)}],
    checks: [{frame: 0, channel: 0, code: 0}],
    switchRanges: [],
    gate: {windowFrames: 100, floorDb: -80},
    targetDb: -6,
    routeTiers: [{db: 0, linear: 1}],
    gainTiers: [{db: 0, linear: 1}],
    delayMax: 0,
  };
  order.master.samples[0] = 0;
  // 唯一公共档成品峰为 10000；上限 9000 码 → 超峰淘汰 → 无合格档停交。
  const blocked = processTicket(order, {ceilingDb: 20 * Math.log10(9000 / 32768)});
  assert.equal(blocked.deliverable, false);
  assert.equal(blocked.status, 'halt');
  // 上限放到 12000 码 → 可交且不越限。
  const allowed = processTicket(order, {ceilingDb: 20 * Math.log10(12000 / 32768)});
  assert.equal(allowed.deliverable, true);
  assert.ok(allowed.gain.peak <= 12000);
});

test('接线段内非校验帧超峰即不可用：求解器改用不超峰接线', () => {
  // 参考 A 在帧 500 取大码，2 倍档必超峰；参考 B 全程小码。校验帧只在帧 10。
  const length = 800;
  const refA = new Int16Array(length); refA.fill(1000); refA[500] = 20000;
  const refB = new Int16Array(length); refB.fill(1000);
  const master = new Int16Array(length); // 单声道、母带全程零
  const order = {
    master: audio(master, 1),
    references: [{id: 'A', audio: audio(refA)}, {id: 'B', audio: audio(refB)}],
    checks: [{frame: 10, channel: 0, code: 2000}], // 两参考在帧 10 同为 1000，2 倍档码 2000
    switchRanges: [],
    gate: {windowFrames: 100, floorDb: -80},
    targetDb: -18,
    routeTiers: [{linear: 2}],
    gainTiers: [{db: 0, linear: 1}],
    delayMax: 0,
  };
  order.master.samples[10] = 0;
  const result = processTicket(order);
  // A 的 2 倍档在帧 500 超峰被淘汰，唯一可行接线是参考 B。
  assert.equal(result.deliverable, true, result.reason);
  assert.equal(result.solution.segments[0][0].referenceIndex, 1);
  // 全片不得出现超峰串声码。
  for (const code of result.gain.crosstalk) assert.ok(Math.abs(code) <= 32767);
});

test('接线段内非校验帧超峰且无替代时判冲突', () => {
  const length = 800;
  const refA = new Int16Array(length); refA.fill(1000); refA[500] = 20000;
  const master = new Int16Array(length);
  const order = {
    master: audio(master, 1),
    references: [{id: 'A', audio: audio(refA)}],
    checks: [{frame: 10, channel: 0, code: 2000}],
    switchRanges: [],
    gate: {windowFrames: 100, floorDb: -80},
    targetDb: -18,
    routeTiers: [{linear: 2}],
    gainTiers: [{db: 0, linear: 1}],
    delayMax: 0,
  };
  order.master.samples[10] = 0;
  const result = processTicket(order);
  assert.equal(result.deliverable, false);
  assert.equal(result.status, 'conflict');
});

let passed = 0;
for (const [name, fn] of cases) {
  await fn();
  console.log(`通过 ${name}`);
  passed++;
}
console.log(`\n全部 ${passed} 项串声工单自测通过。`);
