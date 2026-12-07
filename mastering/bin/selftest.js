// 领域规则与求解器的离线自测（无外部依赖、无网络）。
// 运行：node mastering/bin/selftest.js
// 覆盖：半步远离零舍入、增益网格取码/截平、WAV 往返与截断拒绝、
// 现有合并/划窗规则、同帧双路截平只计一次、LUT 与直接公式一致、
// 小规模端到端最优解、以及无解工单的拒收返回与 CLI 退出码 3。
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  roundTiesAwayFromZero, quantizeGainDb, buildTiers,
  writePcm16Wav, readPcm16,
} from '../src/pcm.js';
import { buildChannelWindows } from '../src/windows.js';
import { buildTierLut, applyGeneration } from '../src/chain.js';
import { transformSampleDirect } from '../src/metrics.js';
import { solveOrder } from '../src/solve.js';

const here = dirname(fileURLToPath(import.meta.url));
const binDir = here;
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { console.error(`  ✗ ${name}\n    ${err.stack?.split('\n').slice(0, 4).join('\n    ')}`); process.exitCode = 1; }
}

console.log('舍入与增益网格：');
test('半档中点远离零（含负数）', () => {
  assert.equal(roundTiesAwayFromZero(0.5), 1);
  assert.equal(roundTiesAwayFromZero(-0.5), -1);
  assert.equal(roundTiesAwayFromZero(1.5), 2);
  assert.equal(roundTiesAwayFromZero(-1.5), -2);
  assert.equal(roundTiesAwayFromZero(2.499), 2);
  assert.equal(roundTiesAwayFromZero(-2.499), -2);
  assert.equal(roundTiesAwayFromZero(32767.4), 32767);
});
test('公开步长网格最近码、中点远离零、上下界截平', () => {
  assert.equal(quantizeGainDb(0.75, 0.5, -6, 6), 1);   // 0.75 是 0.5/1.0 中点 -> 远离零取 1
  assert.equal(quantizeGainDb(-0.75, 0.5, -6, 6), -1); // 负中点 -> -1
  assert.equal(quantizeGainDb(0.2, 0.5, -6, 6), 0);    // 距 0 为 0.2、距 0.5 为 0.3 -> 取 0
  assert.equal(quantizeGainDb(0.3, 0.5, -6, 6), 0.5);  // 距 0.5 更近
  assert.equal(quantizeGainDb(99, 1, -6, 6), 6);
  assert.equal(quantizeGainDb(-99, 1, -6, 6), -6);
  const tiers = buildTiers({ stepDb: 1, minDb: -6, maxDb: 6 });
  assert.equal(tiers.length, 13);
  assert.equal(tiers[0].db, -6);
  assert.equal(tiers[12].db, 6);
  assert.ok(Math.abs(tiers.find((t) => t.db === 0).multiplier - 1) < 1e-15);
});

console.log('WAV 读写与截断：');
test('PCM16 立体声写出后逐码回读一致', () => {
  const codes = new Int16Array([100, -200, 32767, -32768, 1, -1]);
  const buf = writePcm16Wav({ rate: 8000, channels: 2, codes });
  const back = readPcm16(buf);
  assert.equal(back.rate, 8000);
  assert.equal(back.frames, 3);
  assert.deepEqual([...back.codes], [...codes]);
});
test('data 末尾样本不全时拒绝', () => {
  const good = writePcm16Wav({ rate: 8000, channels: 2, codes: new Int16Array(400) });
  const truncated = good.subarray(0, good.byteLength - 3); // 破坏容器/数据长度对齐
  assert.throws(() => readPcm16(truncated), /长度无效|样本不全|区块长度/);
});
test('非 PCM16 格式拒绝', () => {
  const codes = new Int16Array(400).fill(1234);
  const buf = Buffer.from(writePcm16Wav({ rate: 8000, channels: 2, codes }));
  buf.writeUInt16LE(3, 20); // fmt wFormatTag 改为 IEEE float
  assert.throws(() => readPcm16(buf), /PCM16/);
});

console.log('现有合并/划窗规则（按声道独立）：');
test('同路相交/相接合并，跨声道不合并，0.1s 切块', () => {
  const audio = { rate: 1000, frames: 1000, channels: 2, codes: new Int16Array(2000) };
  const order = {
    schema: 'dialogue-mastering-workorder/1',
    window: { stepSeconds: 0.1 },
    regions: [
      { id: 'a', startSeconds: 0.1, endSeconds: 0.5, speaker: 'L' },
      { id: 'b', startSeconds: 0.4, endSeconds: 0.8, speaker: 'L' },   // 与 a 相交 -> 合并 [100,800)
      { id: 'c', startSeconds: 0.8, endSeconds: 1.0, speaker: 'L' }, // 相接 -> 并入 [100,1000)
      { id: 'd', startSeconds: 0.2, endSeconds: 0.9, speaker: 'R' },
    ],
    requirements: [{ channel: 0, rmsMinCode: 0, rmsMaxCode: 40000, rmsTargetCode: 100 }],
    generations: [{ id: 'G1', ladder: { stepDb: 1, minDb: 0, maxDb: 0 }, peakLimitCode: 32768, clipFrameLimit: 99 }],
  };
  const cw = buildChannelWindows(order, audio);
  assert.deepEqual(cw.get(0).regions.map((r) => [r.start, r.end]), [[100, 1000]]);
  assert.equal(cw.get(0).windows.length, 9); // 9 个 100 帧块
  assert.deepEqual(cw.get(1).regions.map((r) => [r.start, r.end]), [[200, 900]]);
  assert.equal(cw.get(1).windows.length, 7);
});

console.log('截平统计与 LUT：');
test('双路同帧截平只计一次；LUT 与直接公式全码一致', () => {
  const tier = { db: 6, multiplier: Math.pow(10, 6 / 20) }; // ×1.995
  const bounds = { min: -32768, max: 32767 };
  const lut = buildTierLut(tier, bounds);
  for (let code = -32768; code <= 32767; code += 7) {
    const direct = transformSampleDirect(code, tier.multiplier, bounds, roundTiesAwayFromZero);
    const key = code + 32768;
    assert.equal(lut.y[key], direct.code);
    assert.equal(!!lut.clip[key], direct.clipped);
  }
  // 两帧：帧0 左右都溢出；帧1 仅左溢出；帧2 不溢出。
  const state = new Int16Array([32767, -32768, 32767, 100, 100, 100]);
  const step = applyGeneration(state, 2, tier, lut, bounds);
  assert.equal(step.clipFrames, 2, '帧0 双路同截应只计 1 帧，加帧1 共 2 帧');
  assert.deepEqual(step.clippedFrames, [0, 1]);
  assert.equal(step.peak, 32768); // 负端截到 -32768，绝对峰 32768
});

console.log('端到端求解与拒收：');
function tinyAudio(codes, rate = 8000) {
  return { rate, frames: codes.length / 2, channels: 2, codes: new Int16Array(codes) };
}
test('可解小例：枚举选出满足区间且偏差最小的档', () => {
  // 每帧 L=R=10000 的恒定信号；两路各有一个覆盖全片的同时间段（倍数裁决等能通过）。
  const codes = [];
  for (let f = 0; f < 800; f++) codes.push(10000, 10000);
  const audio = tinyAudio(codes);
  const order = {
    schema: 'dialogue-mastering-workorder/1',
    rate: 8000, channels: 2,
    window: { stepSeconds: 0.1 },
    gate: { floorDb: -90 },
    ratio: { multiple: 1 },
    quantization: { tieRule: 'half-step-away-from-zero', codeBounds: [-32768, 32767] },
    regions: [
      { id: 'rL', startSeconds: 0, endSeconds: 0.1, speaker: 'L' },
      { id: 'rR', startSeconds: 0, endSeconds: 0.1, speaker: 'R' },
    ],
    requirements: [
      { channel: 0, minValidWindows: 1, rmsMinCode: 19000, rmsMaxCode: 21000, rmsTargetCode: 20000 },
      { channel: 1, minValidWindows: 1, rmsMinCode: 19000, rmsMaxCode: 21000, rmsTargetCode: 20000 },
    ],
    generations: [
      { id: 'G1', ladder: { stepDb: 1, minDb: 0, maxDb: 6 }, peakLimitCode: 32768, clipFrameLimit: 999 },
    ],
    objective: { lexicographic: ['totalClipFrames', 'rmsDeviationSumCode'] },
  };
  const res = solveOrder(order, audio);
  assert.equal(res.feasible, true, JSON.stringify(res.rejection));
  const seq = res.best.path.map((r) => r.tierIndex);
  // 源 RMS=10000，目标 20000 -> 需要 +6dB(×1.99526)，逐码舍入后 RMS=19953，落在区间且最近。
  assert.deepEqual(seq, [6]);
  assert.equal(res.best.totalClipFrames, 0);
  assert.ok(Math.abs(res.best.finalChannels[0].rmsCode - 19953) < 1e-6, res.best.finalChannels[0].rmsCode);
  assert.ok(Math.abs(res.best.finalChannels[1].rmsCode - 19953) < 1e-6, res.best.finalChannels[1].rmsCode);
});

test('无解工单返回 feasible:false（RMS 区间无法由任何档满足）', () => {
  const codes = [];
  for (let f = 0; f < 800; f++) codes.push(100, 100);
  const audio = tinyAudio(codes);
  const order = {
    schema: 'dialogue-mastering-workorder/1', rate: 8000, channels: 2,
    window: { stepSeconds: 0.1 }, gate: { floorDb: -90 }, ratio: { multiple: 1 },
    quantization: { tieRule: 'half-step-away-from-zero', codeBounds: [-32768, 32767] },
    regions: [{ id: 'r1', startSeconds: 0, endSeconds: 0.1, speaker: 'L' }],
    requirements: [{ channel: 0, minValidWindows: 1, rmsMinCode: 30000, rmsMaxCode: 32000, rmsTargetCode: 31000 }],
    generations: [{ id: 'G1', ladder: { stepDb: 1, minDb: -6, maxDb: 0 }, peakLimitCode: 32768, clipFrameLimit: 999 }],
  };
  const res = solveOrder(order, audio);
  assert.equal(res.feasible, false);
  assert.equal(res.rejection.stage, 'optimization');
});

test('CLI 对无解工单写 rejection.json 并以退出码 3 拒收', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mastering-selftest-'));
  // 造一个 0.1s@8k 立体声原料。
  const codes = new Int16Array(800 * 2).fill(100);
  writeFileSync(join(dir, 'program.wav'), writePcm16Wav({ rate: 8000, channels: 2, codes }));
  const order = {
    schema: 'dialogue-mastering-workorder/1', id: 'SELFTEST-NO-SOLUTION', source: 'program.wav',
    rate: 8000, channels: 2, window: { stepSeconds: 0.1 }, gate: { floorDb: -90 }, ratio: { multiple: 1 },
    quantization: { tieRule: 'half-step-away-from-zero', codeBounds: [-32768, 32767] },
    regions: [{ id: 'r1', startSeconds: 0, endSeconds: 0.1, speaker: 'L' }],
    requirements: [{ channel: 0, minValidWindows: 1, rmsMinCode: 30000, rmsMaxCode: 32000, rmsTargetCode: 31000 }],
    generations: [{ id: 'G1', ladder: { stepDb: 1, minDb: -6, maxDb: 0 }, peakLimitCode: 32768, clipFrameLimit: 0 }],
  };
  writeFileSync(join(dir, 'workorder.json'), JSON.stringify(order));
  const run = spawnSync(process.execPath, [join(binDir, 'solve.js'), '--order', join(dir, 'workorder.json'), '--out', join(dir, 'out')], { encoding: 'utf8' });
  assert.equal(run.status, 3, `stderr=${run.stderr}\nstdout=${run.stdout}`);
  assert.ok(existsSync(join(dir, 'out', 'rejection.json')));
  assert.ok(!existsSync(join(dir, 'out', 'master.wav')), '拒收时不得产出末代 WAV');
  const rej = JSON.parse(readFileSync(join(dir, 'out', 'rejection.json'), 'utf8'));
  assert.equal(rej.schema, 'dialogue-mastering-rejection/1');
});

console.log(`\n自测完成：${passed} 组通过${process.exitCode ? '，但存在失败' : '，全部通过'}。`);
if (process.exitCode) process.exit(1);
