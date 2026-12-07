// 工单换档校准的主流程自检（不依赖浏览器）：
//   node tools/gear-check.js
// 覆盖：RMS/满幅/跨档/零值排除、标称容差、同组容差、台账精确等式、
// 绝对锚、全相容校准中的倍率唯一性、冲突挂起与独立档保留、
// 对白跨未证档排除、停交源帧报告、峰限制共同增益、浮点恢复与 PCM16 逐样本落盘、CLI 退出码。

import assert from 'node:assert/strict';
import {mkdtempSync, existsSync, rmSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {processWorkOrder} from '../gear/process.js';
import {
  happyScenario, ceilingScenario, conflictScenario, ambiguousScenario, pinScenario,
  exclusionsScenario, noAnchorScenario, dialogueExclusionScenario, pairConflictScenario,
  writeScenarioDir, allScenarios,
} from '../gear/fixture.js';
import {decode} from '../domain/decode.js';
import {pcm16} from '../domain/quantize.js';
import {registerRms, decimalRat, ratProductEqual} from '../gear/decimal.js';

let count = 0;
function check(name, fn) {
  try {
    fn();
    count++;
    console.log(`通过 ${name}`);
  } catch (error) {
    console.error(`失败 ${name}\n${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

const gearAt = (scenario, channel, frame) => {
  const ch = scenario.order.channels[channel];
  return ch.shifts.find(s => frame >= s.start && frame < s.end)?.gear ?? null;
};

// ---------------------------------------------------------------------------
// 0. 精确十进制登记
// ---------------------------------------------------------------------------
check('登记 RMS 按统一精度舍入且等式用有理数精确比较', () => {
  assert.equal(registerRms(0.25, 4), '0.2500');
  assert.equal(registerRms(0.5, 4), '0.5000');
  assert.equal(registerRms(0.125, 3), '0.125');
  assert.equal(registerRms(0, 2), '0.00');
  // 浮点乘法并不精确，必须走 BigInt 分数。
  assert.ok(0.1 * 3 !== 0.3);
  assert.ok(ratProductEqual(decimalRat('0.10'), decimalRat('3'), decimalRat('0.30'), decimalRat('1')));
  assert.ok(ratProductEqual(decimalRat('0.2500'), decimalRat('1'), decimalRat('0.5000'), decimalRat('0.5')));
  assert.ok(!ratProductEqual(decimalRat('0.30'), decimalRat('1'), decimalRat('0.70'), decimalRat('2')));
});

// ---------------------------------------------------------------------------
// 1. happy：完整可交付链路与逐样本公式
// ---------------------------------------------------------------------------
const happy = happyScenario();
const happyResult = processWorkOrder(happy.order, happy.audio);

check('happy 全档唯一恢复并可交付', () => {
  assert.equal(happyResult.deliverable, true);
  assert.equal(happyResult.stopReason, null);
  const v = Object.fromEntries(happyResult.report.gears.map(g => [g.gear, g]));
  assert.deepEqual([v.G1.multiplier, v.G2.multiplier, v.G3.multiplier], [1, 0.5, 2]);
  assert.ok(v.G1.proven && v.G2.proven && v.G3.proven);
  assert.deepEqual(v.G1.possibleMultipliers, [1]);
  assert.deepEqual(v.G2.possibleMultipliers, [0.5]);
  assert.deepEqual(v.G3.possibleMultipliers, [2]);
  const comp = happyResult.report.evidence.components[0];
  assert.equal(comp.status, 'resolved');
  assert.equal(comp.anchored, true);
  assert.equal(happyResult.report.evidence.validWindows, 12);
  assert.equal(happyResult.report.evidence.excludedWindows, 0);
  assert.equal(happyResult.report.evidence.absoluteAnchorPresent, true);
});

check('happy 台账精确对在真倍率下精确成立（另有一组表内组合被标称排除）', () => {
  const pair = happyResult.report.evidence.ledgerPairs.find(p => p.id === 'pair-1');
  assert.equal(pair.usable, true);
  assert.equal(pair.exactCandidatePairs, 2); // (G1=1,G2=0.5) 与 (G1=2,G2=1)
  const solution = happyResult.report.evidence.components[0].solution;
  assert.equal(solution.G1, 1);
  assert.equal(solution.G2, 0.5);
});

check('happy 对白门限/目标与无峰限制增益', () => {
  const d = happyResult.dialogue;
  assert.equal(d.acceptedCount, 3);
  assert.equal(d.rejectedLow, 0);
  assert.equal(d.excludedUnproven, 0);
  assert.ok(Math.abs(d.dB + 24) < 0.02, `pooled dialogue dB=${d.dB}`);
  assert.equal(happyResult.gain.limited, false);
  assert.ok(Math.abs(happyResult.gain.appliedGainDb - 6) < 0.02);
  assert.ok(Math.abs(happyResult.report.delivery.output.dialogueDb + 18) < 0.05,
    `output dialogue=${happyResult.report.delivery.output.dialogueDb}`);
});

check('happy 输出 PCM16 保持帧序/声道且逐样本符合 原录×档倍率×共同增益', () => {
  assert.equal(happyResult.output.frames, 48000);
  assert.equal(happyResult.output.count, 2);
  assert.equal(happyResult.output.samples.length, 96000);
  assert.equal(Buffer.from(happyResult.wav).readUInt16LE(22), 2); // WAV 声道数
  const gainScale = happyResult.gain.scale;
  const probes = [
    [0, 3000], [0, 19000], [0, 35000], [0, 46000],
    [1, 5000], [1, 20000], [1, 37000], [1, 43000],
  ];
  for (const [channel, frame] of probes) {
    const gear = gearAt(happy, channel, frame);
    const m = happyResult.report.gears.find(g => g.gear === gear).multiplier;
    const idx = frame * 2 + channel;
    const expectedInt = pcm16(happy.audio.samples[idx] * m * gainScale);
    const actual = happyResult.output.samples[idx];
    assert.ok(Math.abs(actual - expectedInt / 32768) <= 1 / 32768 + 1e-9,
      `ch${channel} frame${frame} gear${gear}: ${actual} vs ${expectedInt / 32768}`);
  }
});

check('happy 试听 WAV 是浮点档位恢复的 PCM16 量化结果', () => {
  const audition = decode(happyResult.auditionWav);
  for (const [channel, frame] of [[0, 35000], [1, 43000], [0, 19000]]) {
    const gear = gearAt(happy, channel, frame);
    const m = happyResult.report.gears.find(g => g.gear === gear).multiplier;
    const idx = frame * 2 + channel;
    assert.equal(audition.samples[idx], pcm16(happy.audio.samples[idx] * m) / 32768);
  }
});

check('全部场景报告均可 JSON 序列化', () => {
  for (const scenario of allScenarios()) {
    const r = processWorkOrder(scenario.order, scenario.audio);
    assert.doesNotThrow(() => JSON.stringify(r.report));
  }
});

// ---------------------------------------------------------------------------
// 2. ceiling：恢复后整段双路实样本峰限制共同增益
// ---------------------------------------------------------------------------
const ceiling = ceilingScenario();
const ceilingResult = processWorkOrder(ceiling.order, ceiling.audio);
check('ceiling 瞬态触发峰限制且成品峰不超 PCM 量化上限', () => {
  assert.equal(ceilingResult.deliverable, true);
  assert.equal(ceilingResult.gain.limited, true);
  const qCeil = Math.floor(10 ** (-1 / 20) * 32768) / 32768;
  assert.ok(ceilingResult.report.delivery.output.peak.value <= qCeil + 1e-6);
  assert.equal(ceilingResult.report.delivery.output.peak.frame, 46000);
  assert.equal(ceilingResult.report.delivery.output.peak.channel, 0);
  assert.ok(Math.abs(ceilingResult.outputDialogueDb - (-20.56)) < 0.15,
    `ceiling output dialogue=${ceilingResult.outputDialogueDb}`);
  assert.ok(Math.abs(ceilingResult.outputDialogueDb + 18) > 1); // 目标因上限未达成
  // 瞬态样本逐点一致
  const idx = 46000 * 2;
  const expected = pcm16(ceilingResult.restored.samples[idx] * ceilingResult.gain.scale) / 32768;
  assert.ok(Math.abs(ceilingResult.output.samples[idx] - expected) <= 1 / 32768 + 1e-9);
});

// ---------------------------------------------------------------------------
// 3. conflict：证据组合不起来 -> 相连档挂起；独立组保留；停交并指出源帧
// ---------------------------------------------------------------------------
const conflict = conflictScenario();
const conflictResult = processWorkOrder(conflict.order, conflict.audio);
check('conflict 挂起 A 组、保留 B 组并停交报帧', () => {
  assert.equal(conflictResult.deliverable, false);
  assert.equal(conflictResult.stopReason, 'unproven-samples');
  assert.deepEqual(
    conflictResult.blockedRanges.map(r => ({ channel: r.channel, start: r.start, end: r.end })),
    conflict.expect.blocked,
  );
  const compA = conflictResult.report.evidence.components.find(c => c.id === 'A1|A2');
  const compB = conflictResult.report.evidence.components.find(c => c.id === 'B1|B2');
  assert.equal(compA.status, 'conflict');
  assert.equal(compB.status, 'resolved');
  for (const g of ['A1', 'A2']) {
    const v = conflictResult.report.gears.find(x => x.gear === g);
    assert.equal(v.proven, false);
    assert.equal(v.suspended, true);
  }
  for (const [g, m] of Object.entries(conflict.expect.proven)) {
    const v = conflictResult.report.gears.find(x => x.gear === g);
    assert.equal(v.proven, true, `${g} 应保留定标`);
    assert.equal(v.multiplier, m);
  }
  // 试听：B 段按恢复倍率量化，A 段保持原录逐样本。
  const audition = decode(conflictResult.auditionWav);
  const idxB2 = 28000 * 2; // ch0 frame28000 属 B2(m=2)
  assert.equal(audition.samples[idxB2], pcm16(conflict.audio.samples[idxB2] * 2) / 32768);
  const idxA = 5000 * 2; // ch0 frame5000 属 A1（挂起，原录透传）
  assert.equal(audition.samples[idxA], conflict.audio.samples[idxA]);
});

// ---------------------------------------------------------------------------
// 4. ambiguous：相容校准中倍率不唯一
// ---------------------------------------------------------------------------
const ambiguous = ambiguousScenario();
const ambiguousResult = processWorkOrder(ambiguous.order, ambiguous.audio);
check('ambiguous 倍率集合不唯一则该档未证并阻断整段', () => {
  assert.equal(ambiguousResult.deliverable, false);
  const u = ambiguousResult.report.gears.find(g => g.gear === 'U');
  assert.equal(u.proven, false);
  assert.equal(u.reason, 'multiplier-not-unique');
  assert.deepEqual(u.possibleMultipliers, [0.5, 1, 2]);
  assert.deepEqual(
    ambiguousResult.blockedRanges.map(r => [r.channel, r.start, r.end]),
    ambiguous.expect.blocked.map(b => [b.channel, b.start, b.end]),
  );
});

// ---------------------------------------------------------------------------
// 5. pin：精确对把宽松标称档唯一钉住
// ---------------------------------------------------------------------------
const pin = pinScenario();
const pinResult = processWorkOrder(pin.order, pin.audio);
check('pin 精确等式 + 紧标称使 P/Q 倍率各自唯一并交付', () => {
  assert.equal(pinResult.deliverable, true);
  const v = Object.fromEntries(pinResult.report.gears.map(g => [g.gear, g]));
  assert.equal(v.P.proven, true);
  assert.equal(v.P.multiplier, 1);
  assert.deepEqual(v.P.possibleMultipliers, [1]);
  assert.equal(v.Q.proven, true);
  assert.equal(v.Q.multiplier, 2);
  const pair = pinResult.report.evidence.ledgerPairs[0];
  assert.equal(pair.usable, true);
  assert.ok(pair.satisfying.some(s => s.multiplierA === 1 && s.multiplierB === 2));
});

// ---------------------------------------------------------------------------
// 6. 缺陷窗排除
// ---------------------------------------------------------------------------
const exclusions = exclusionsScenario();
const exclusionsResult = processWorkOrder(exclusions.order, exclusions.audio);
check('满幅/跨档/零 RMS 窗不作物证，同档合格窗仍定标', () => {
  const win = id => exclusionsResult.report.evidence.windows.find(w => w.id === id);
  assert.equal(win('W-CLIP').eligible, false);
  assert.ok(win('W-CLIP').reasons.includes('full-scale-sample'));
  assert.equal(win('W-CLIP').fullScale, true);
  assert.equal(win('W-MULTI').eligible, false);
  assert.ok(win('W-MULTI').reasons.includes('spans-multiple-gears'));
  assert.equal(win('W-ZERO').eligible, false);
  assert.ok(win('W-ZERO').reasons.includes('zero-rms'));
  assert.equal(win('W-ZERO').rms, 0);
  assert.equal(win('W-OK').eligible, true);
  assert.equal(win('W-TAIL').eligible, true);
  const v = Object.fromEntries(exclusionsResult.report.gears.map(g => [g.gear, g]));
  assert.equal(v.GOOD.proven, true); assert.equal(v.GOOD.multiplier, 1);
  assert.equal(v.TAIL.proven, true); assert.equal(v.TAIL.multiplier, 2);
  assert.equal(v.OK2.proven, true); assert.equal(v.OK2.multiplier, 1);
  assert.equal(v.BAD.proven, false); assert.equal(v.BAD.reason, 'no-valid-reference');
  assert.deepEqual(
    exclusionsResult.blockedRanges.map(r => [r.channel, r.start, r.end]),
    exclusions.expect.blocked.map(b => [b.channel, b.start, b.end]),
  );
  assert.equal(exclusionsResult.deliverable, false);
});

// ---------------------------------------------------------------------------
// 7. 无绝对锚
// ---------------------------------------------------------------------------
const noAnchor = noAnchorScenario();
const noAnchorResult = processWorkOrder(noAnchor.order, noAnchor.audio);
check('只有相对关系没有绝对锚时整组不证并停交', () => {
  assert.equal(noAnchorResult.deliverable, false);
  assert.equal(noAnchorResult.report.evidence.absoluteAnchorPresent, false);
  const comp = noAnchorResult.report.evidence.components[0];
  assert.equal(comp.status, 'unanchored');
  for (const g of ['A', 'B']) {
    const v = noAnchorResult.report.gears.find(x => x.gear === g);
    assert.equal(v.proven, false);
    assert.equal(v.reason, 'missing-absolute-anchor');
  }
  assert.ok(noAnchorResult.blockedRanges.length >= 2);
});

// ---------------------------------------------------------------------------
// 8. 对白窗跨未证档排除，干净对白仍测算增益
// ---------------------------------------------------------------------------
const dExcl = dialogueExclusionScenario();
const dExclResult = processWorkOrder(dExcl.order, dExcl.audio);
check('跨未证档对白窗不用于节目增益', () => {
  const byId = Object.fromEntries(dExclResult.dialogue.windows.map(w => [w.id, w]));
  assert.equal(byId['D-CLEAN'].accepted, true);
  assert.equal(byId['D-R'].accepted, true);
  assert.equal(byId['D-CROSS'].used, false);
  assert.equal(byId['D-CROSS'].excludedReason, 'crosses-unproven-gear');
  assert.equal(byId['D-U'].excludedReason, 'crosses-unproven-gear');
  assert.equal(dExclResult.dialogue.acceptedCount, 2);
  assert.equal(dExclResult.dialogue.excludedUnproven, 2);
  assert.ok(Math.abs(dExclResult.dialogue.dB + 24) < 0.02);
  assert.ok(dExclResult.gain != null); // 仍给出前瞻增益裁决
  assert.deepEqual(
    dExclResult.blockedRanges.map(r => [r.channel, r.start, r.end]),
    dExcl.expect.blocked.map(b => [b.channel, b.start, b.end]),
  );
});

// ---------------------------------------------------------------------------
// 9. 台账精确对无解
// ---------------------------------------------------------------------------
const pairConflict = pairConflictScenario();
const pairConflictResult = processWorkOrder(pairConflict.order, pairConflict.audio);
check('精确对在倍率表上无相等组合时组件冲突挂起', () => {
  const pair = pairConflictResult.report.evidence.ledgerPairs[0];
  assert.equal(pair.usable, true);
  assert.equal(pair.exactCandidatePairs, 0);
  const comp = pairConflictResult.report.evidence.components[0];
  assert.equal(comp.status, 'conflict');
  for (const g of ['PA', 'PB']) {
    const v = pairConflictResult.report.gears.find(x => x.gear === g);
    assert.equal(v.proven, false);
    assert.equal(v.suspended, true);
  }
  assert.equal(pairConflictResult.deliverable, false);
});

// ---------------------------------------------------------------------------
// 10. 全部门限以下 -> 无有效对白，停交但原因明确
// ---------------------------------------------------------------------------
check('对白全部低于原门限时停交（no-valid-dialogue）', () => {
  const order = JSON.parse(JSON.stringify(happy.order));
  order.gateDb = -10;
  const r = processWorkOrder(order, happy.audio);
  assert.equal(r.deliverable, false);
  assert.equal(r.stopReason, 'no-valid-dialogue');
  assert.equal(r.dialogue.acceptedCount, 0);
  assert.equal(r.blockedRanges.length, 0);
});

// ---------------------------------------------------------------------------
// 11. 工单校验
// ---------------------------------------------------------------------------
check('非法工单给出明确错误', () => {
  assert.throws(() => processWorkOrder({ ...happy.order, multipliers: [] }, happy.audio), /倍率/);
  const badRange = JSON.parse(JSON.stringify(happy.order));
  badRange.channels[0].windows[0].end = 999999;
  assert.throws(() => processWorkOrder(badRange, happy.audio), /超出/);
  const badChannels = JSON.parse(JSON.stringify(happy.order));
  badChannels.channels = badChannels.channels.slice(0, 1);
  assert.throws(() => processWorkOrder(badChannels, happy.audio), /声道数/);
  const overlap = JSON.parse(JSON.stringify(happy.order));
  overlap.channels[0].shifts[0].end = 20000; // 与第二个区间重叠
  assert.throws(() => processWorkOrder(overlap, happy.audio), /重叠/);
});

// ---------------------------------------------------------------------------
// 12. CLI 端到端（子进程 + 落盘文件 + 退出码）
// ---------------------------------------------------------------------------
const cliPath = new URL('../gear/cli.js', import.meta.url).pathname;
const root = new URL('..', import.meta.url).pathname;
const tempRoot = mkdtempSync(join(tmpdir(), 'gear-check-'));

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd: root, encoding: 'utf8' });
}

check('CLI happy：退出 0，写出交付 WAV/报告/试听，报告与成品一致', () => {
  const dir = join(tempRoot, 'happy');
  writeScenarioDir(dir, happyScenario());
  const out = join(dir, 'delivered.wav');
  const report = join(dir, 'report.json');
  const audition = join(dir, 'audition.wav');
  const proc = runCli(['--order', join(dir, 'order.json'), '--wav', join(dir, 'source.wav'),
    '--out', out, '--report', report, '--audition', audition]);
  assert.equal(proc.status, 0, proc.stderr + proc.stdout);
  assert.match(proc.stdout, /校准通过/);
  assert.ok(existsSync(out) && existsSync(report) && existsSync(audition));
  const json = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(json.schema, 'gear-workorder-report/1');
  assert.equal(json.delivery.possible, true);
  const outBytes = readFileSync(out);
  const wav = decode(outBytes.buffer.slice(outBytes.byteOffset, outBytes.byteOffset + outBytes.byteLength));
  assert.equal(wav.frames, 48000);
  assert.equal(wav.count, 2);
});

check('CLI conflict：退出 2，写报告与自动试听，不写交付 WAV 并指出源帧', () => {
  const dir = join(tempRoot, 'conflict');
  writeScenarioDir(dir, conflictScenario());
  const out = join(dir, 'delivered.wav');
  const report = join(dir, 'report.json');
  const proc = runCli(['--order', join(dir, 'order.json'), '--wav', join(dir, 'source.wav'),
    '--out', out, '--report', report]);
  assert.equal(proc.status, 2, proc.stderr + proc.stdout);
  assert.ok(!existsSync(out));
  assert.ok(existsSync(report));
  assert.ok(existsSync(join(dir, 'gear-audition.wav')));
  const json = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(json.delivery.possible, false);
  assert.equal(json.delivery.stopReason, 'unproven-samples');
  assert.equal(json.delivery.blockedRanges.length, 2);
  assert.deepEqual(json.delivery.blockedRanges.map(b => [b.channel, b.start, b.end]),
    [[0, 0, 20000], [1, 0, 20000]]);
  assert.match(proc.stdout, /未证源帧/);
});

check('CLI 缺参数退出 1', () => {
  const proc = runCli([]);
  assert.equal(proc.status, 1);
});

try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* 临时目录清理失败无妨 */ }

console.log(`\n gear-check 完成：${count} 组检查通过${process.exitCode ? '，存在失败' : '。'}`);
if (process.exitCode) process.exit(process.exitCode);
