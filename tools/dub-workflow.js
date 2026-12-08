import assert from 'node:assert/strict';
import {dubDemo} from '../domain/dub-demo.js';
import {dub} from '../domain/dub.js';
import {dubOrder} from '../domain/dub-order.js';
import {decode} from '../domain/decode.js';
import {pcm16} from '../domain/quantize.js';

const prefs = {floor: -34, target: -18, ceiling: -1};
const run = (overrides = {}) => {
  const fixture = dubDemo();
  return dub(fixture.audio, {...fixture.order, ...overrides}, prefs);
};

const checks = {
  solvable() {
    const result = run();
    assert.ok(result.solvable, '示例工单应有解');
    assert.equal(result.output.frames + result.assembled.sourceFrames - result.assembled.retainedFrames,
      result.assembled.sourceFrames);
  },
  cheapest() {
    const result = run();
    // 保留全部周期代价为 0，应胜出；成片帧数与源相同。
    assert.equal(result.cost, 0);
    assert.deepEqual([...result.choices.values()], ['retain', 'retain', 'retain']);
    assert.equal(result.assembled.audio.frames, result.assembled.sourceFrames);
  },
  deleteShrinks() {
    // 禁止保留后，第二段删除代价最低（2 < 3）。
    const noRetain = {periods: dubDemo().order.periods.map(period => ({
      ...period, actions: {delete: {allowed: true, cost: period.actions.delete?.cost ?? 9},
        copy: period.actions.copy ? {allowed: true, cost: period.actions.copy.cost} : undefined}}))};
    const result = run(noRetain);
    assert.ok(result.solvable);
    const removed = result.assembled.sourceFrames - result.assembled.audio.frames;
    assert.ok(removed > 0);
    assert.ok(result.assembled.junctions.some(junction => junction.kind === 'delete-close'));
  },
  copyDoubles() {
    const onlyCopy = {periods: dubDemo().order.periods.map((period, index) => ({
      ...period, actions: {copy: {allowed: true, cost: index}}}))};
    const result = run(onlyCopy);
    assert.ok(result.solvable);
    const added = result.assembled.audio.frames - result.assembled.sourceFrames;
    assert.equal(added, result.order.periods.reduce((sum, period) => sum + (period.end - period.start), 0));
    const repeats = result.assembled.junctions.filter(junction => junction.kind === 'copy-repeat');
    assert.equal(repeats.length, result.order.periods.length);
  },
  channelsTogether() {
    const fixture = dubDemo();
    const result = dub(fixture.audio, fixture.order, prefs);
    const {map} = result.assembled;
    // 每个成片帧的两路样点来自同一源帧，各路同剪、原码不动。
    const output = result.assembled.audio;
    for (let frame = 0; frame < output.frames; frame++) {
      const sourceFrame = map[frame];
      assert.equal(pcm16(output.samples[frame * 2]), pcm16(fixture.audio.samples[sourceFrame * 2]));
      assert.equal(pcm16(output.samples[frame * 2 + 1]), pcm16(fixture.audio.samples[sourceFrame * 2 + 1]));
    }
  },
  signatures() {
    const result = run();
    assert.ok(result.signed.passed);
    for (const window of result.signed.windows) {
      assert.ok(window.valid);
      assert.equal(window.frames, window.end - window.start);
      assert.ok(window.accepted);
    }
  },
  codeLimit() {
    // 码差限收紧到 0：任何非平凡接合都越限，工单无解且报告接合冲突。
    const result = run({codeLimit: 0, periods: dubDemo().order.periods.map(period => ({
      ...period, actions: {delete: {allowed: true, cost: 1}}}))});
    assert.equal(result.solvable, false);
    assert.ok(result.conflicts.some(conflict => conflict.seams?.length));
  },
  guardUntouched() {
    const result = run();
    const {map} = result.assembled;
    for (const guard of result.order.guards) {
      for (let frame = guard.start; frame < guard.end; frame++) {
        assert.ok(map.includes(frame), '保护字头样帧须原样留存');
      }
    }
  },
  syncFrames() {
    const result = run();
    const {map} = result.assembled;
    for (const point of result.order.syncs) {
      if (point < result.assembled.sourceFrames) assert.ok(map.includes(point));
    }
  },
  calibrated() {
    const result = run({...dubDemo().order, periods: dubDemo().order.periods.map((period, index) =>
      index === 0 ? {...period, actions: {copy: {allowed: true, cost: 1}}} : period)});
    assert.ok(result.solvable);
    assert.ok(Number.isFinite(result.gain.applied));
    assert.ok(result.peak.dB <= prefs.ceiling + 1e-9);
    const roundTrip = decode(result.wav);
    assert.equal(roundTrip.rate, result.output.rate);
    assert.equal(roundTrip.frames, result.output.frames);
  },
  invalidOrder() {
    assert.throws(() => dubOrder({syncs: [0, 10], guards: [], windows: [], periods: []}, dubDemo().audio), /同步点/);
    assert.throws(() => {
      const fixture = dubDemo();
      dubOrder({...fixture.order, periods: []}, fixture.audio);
    }, /周期/);
    // 周期跨越同步帧点须被拒绝。
    assert.throws(() => {
      const fixture = dubDemo();
      const crossing = {...fixture.order, periods: [{start: fixture.order.syncs[1] - 10, end: fixture.order.syncs[1] + 10,
        actions: {retain: {allowed: true, cost: 0}}}]};
      dubOrder(crossing, fixture.audio);
    }, /同步点/);
  },
};

const ids = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(checks);
for (const id of ids) {
  if (!Object.hasOwn(checks, id)) throw new Error(`未知流程：${id}`);
  checks[id]();
  console.log(`通过 ${id}`);
}
