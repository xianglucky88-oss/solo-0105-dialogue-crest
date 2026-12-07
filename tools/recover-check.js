// 恢复引擎的规则校验：全部用手工构造、可逐帧核算的小例。
// 直接运行：node tools/recover-check.js；也被 tools/workflow.js 的 recover 流程调用。

import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {solveRecovery, readRecorderWav, recoveryReport} from '../domain/recover.js';
import {calibrateRecovered, waveInt16} from '../domain/recover-calibrate.js';
import {runRecoveryCli} from './recover.js';

const RATE = 8000;
const wavOf = (codes, rate = RATE) => ({rate, count: 2, frames: codes.length / 2, codes: Int32Array.from(codes)});

// 构造单段双档码表工单的便捷器。
function tieredWo({N, θ = 10, initialPeak = 0, levels, tables, segments, bypass, dialogue}) {
  return {
    schema: 'recorder-recovery/1', rate: RATE, channels: 2, frames: N,
    threshold: θ, initialPeak, levels: levels ?? [-20, -10, -5, 0, 5, 10, 20, 100],
    segments: segments ?? [{id: 's0', start: 0, end: N, tables: [tables]}],
    bypass: bypass ?? [],
    dialogue: dialogue ?? {regionsText: '0, 1'},
  };
}

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

export function runRecoverChecks() {
  console.log('恢复求解器规则校验：');

  // ---------- A：档位链、等于阈值算高、跨帧依赖、唯一恢复 ----------
  check('A 阈值相等算高 + 前帧峰决定本帧档', () => {
    const table = {
      id: 'T',
      tiers: {
        low: {10: [0], 11: [5], 12: [-5], 13: [10], 14: [-10]},
        high: {20: [10], 21: [20], 22: [-10], 23: [-20], 30: [5], 31: [-5]},
      },
    };
    // 真值帧序列（左右交织）：
    // f0=(10,-10) 初始峰 10==θ -> 高档；f1=(5,-5) 高档（由 f0 峰 10 决定）；
    // f2=(5,0)  低档（f1 峰 5<θ）；f3=(10,-10) 低档（f2 峰 5<θ）。
    const codes = [20, 22, 30, 31, 11, 10, 13, 14];
    const wo = tieredWo({N: 4, θ: 10, initialPeak: 10, tables: table});
    const r = solveRecovery(wo, wavOf(codes));
    assert.equal(r.verdict, 'deliver', r.reason);
    assert.deepEqual([...r.recovered], [10, -10, 5, -5, 5, 0, 10, -10]);
    assert.deepEqual([...r.canonicalTier], [1, 1, 0, 0]);
    assert.equal(r.initialTier, 1);
    JSON.stringify(recoveryReport(r)); // 报告可序列化
  });

  check('A2 初始峰低于阈值时第 0 帧走低档，高档码不存在 -> 最早帧 0 不能延续', () => {
    const table = {
      id: 'T',
      tiers: {low: {10: [0], 11: [5]}, high: {20: [10], 22: [-10]}},
    };
    const codes = [20, 22]; // f0 只有高档码
    const wo = tieredWo({N: 1, θ: 10, initialPeak: 9, tables: table});
    const r = solveRecovery(wo, wavOf(codes));
    assert.equal(r.verdict, 'incompatible');
    assert.equal(r.earliestFrame, 0);
  });

  // ---------- B：后续实录码反向约束前帧歧义 ----------
  check('B 后帧只在高档可解释，反向选定 f0 的歧义原值', () => {
    const table = {
      id: 'T',
      tiers: {
        low: {7: [0, 100], 8: [0], 11: [0]},
        high: {7: [0, 100], 8: [0], 9: [100], 10: [0], 11: [0]},
      },
    };
    // f0=(xL∈{0,100}, 0)；选 0 则 h0=0 -> f1 低档，但 f1 码 9 仅高档有；
    // 选 100（==θ）则 f1 高档可解：f1=(100,100) 码 9,9；f2=(0,0) 码 10,10。
    const codes = [7, 8, 9, 9, 10, 10];
    const wo = tieredWo({N: 3, θ: 100, initialPeak: 0, tables: table});
    const r = solveRecovery(wo, wavOf(codes));
    assert.equal(r.verdict, 'deliver', r.reason);
    assert.deepEqual([...r.recovered], [100, 0, 100, 100, 0, 0]);
  });

  // ---------- C：坏段外真实分歧 -> 最早帧 + 可能值 + 停交 ----------
  check('C 两种前向解释都能延续时报告最早分歧帧与可能值', () => {
    const table = {
      id: 'T',
      tiers: {
        low: {7: [0, 100], 8: [0], 11: [0]},
        high: {7: [0, 100], 8: [0], 11: [0]},
      },
    };
    const codes = [7, 8, 11, 11, 11, 11]; // f1/f2 两档都能解 (0,0)
    const wo = tieredWo({N: 3, θ: 100, initialPeak: 0, tables: table});
    const r = solveRecovery(wo, wavOf(codes));
    assert.equal(r.verdict, 'divergence');
    assert.equal(r.earliestFrame, 0);
    assert.equal(r.recovered, null);
    const ch0 = r.divergence.channels.find(c => c.channel === 0);
    assert.deepEqual(ch0.values, [0, 100]);
    const rep = recoveryReport(r);
    assert.equal(rep.verdict, 'divergence');
    assert.deepEqual(rep.divergence.channels[0].values, [0, 100]);
  });

  check('C2 旁路准确原样锚点把同一歧义钉死 -> 可交件', () => {
    const table = {
      id: 'T',
      tiers: {
        low: {7: [0, 100], 8: [0], 11: [0]},
        high: {7: [0, 100], 8: [0], 11: [0]},
      },
    };
    const codes = [7, 8, 11, 11];
    const wo = tieredWo({
      N: 2, θ: 100, initialPeak: 0, tables: table,
      bypass: [{frame: 0, channel: 0, value: 100}],
    });
    const r = solveRecovery(wo, wavOf(codes));
    assert.equal(r.verdict, 'deliver', r.reason);
    assert.deepEqual([...r.recovered], [100, 0, 0, 0]);
  });

  // ---------- D：坏段参与状态链；坏段内分歧不算分歧，原位写零 ----------
  check('D 坏段自由峰状态跨段传播，坏段外唯一则交件且坏段写零', () => {
    const t0 = {
      id: 'T0',
      tiers: {low: {7: [0], 8: [0], 11: [0]}, high: {7: [0], 8: [0], 11: [0]}},
    };
    const t2 = {
      id: 'T2',
      tiers: {low: {21: [7], 22: [0]}, high: {21: [7], 22: [0]}},
    };
    const segments = [
      {id: 'a', start: 0, end: 2, tables: [t0]},
      {id: 'bad', start: 2, end: 4, bad: true, silenceAllowed: true},
      {id: 'c', start: 4, end: 6, tables: [t2]},
    ];
    // f0=(0,0) 码 7,8；f1=(0,0) 码 11,11；坏段 f2/f3 实录码任意（全 0）；
    // f4=(7,7) 码 21,21（两档映射同为 7，入档无论高低都唯一）；f5=(0,0) 码 22,22。
    const codes = [7, 8, 11, 11, 0, 0, 0, 0, 21, 21, 22, 22];
    const wo = tieredWo({N: 6, θ: 10, initialPeak: 0, levels: [0, 7, 10, 100], segments});
    const r = solveRecovery(wo, wavOf(codes));
    assert.equal(r.verdict, 'deliver', r.reason);
    assert.deepEqual([...r.recovered], [0, 0, 0, 0, 0, 0, 0, 0, 7, 7, 0, 0]);
    assert.equal(r.badRanges.length, 1);
    assert.deepEqual([r.badRanges[0].start, r.badRanges[0].end], [2, 4]);
    assert.equal(r.badMask[2], 1);
    assert.equal(r.badMask[4], 0);
  });

  check('D2 坏段末尾峰的两种可能使段后首帧出现分歧 -> 报该最早帧', () => {
    const t0 = {id: 'T0', tiers: {low: {7: [0], 8: [0]}, high: {7: [0], 8: [0]}}};
    // 段后首帧码 21：低档 -> 7；高档 -> 100。入档由坏段末帧峰决定，坏段可静音可响亮。
    const t2 = {id: 'T2', tiers: {low: {21: [7]}, high: {21: [100]}}};
    const segments = [
      {id: 'a', start: 0, end: 1, tables: [t0]},
      {id: 'bad', start: 1, end: 3, bad: true, silenceAllowed: true},
      {id: 'c', start: 3, end: 4, tables: [t2]},
    ];
    const codes = [7, 8, 0, 0, 0, 0, 21, 21];
    const wo = tieredWo({
      N: 4, θ: 10, initialPeak: 0, levels: [0, 7, 10, 100], segments,
      bypass: [{frame: 0, channel: 0, value: 0}, {frame: 0, channel: 1, value: 0}],
    });
    const r = solveRecovery(wo, wavOf(codes));
    assert.equal(r.verdict, 'divergence');
    assert.equal(r.earliestFrame, 3);
    const ch0 = r.divergence.channels.find(c => c.channel === 0);
    assert.deepEqual(ch0.values, [7, 100]);
  });

  check('D3 旁路证据穿过坏段反向钉住状态：强制坏段低峰并选定段后原值', () => {
    const t0 = {id: 'T0', tiers: {low: {7: [0], 8: [0]}, high: {7: [0], 8: [0]}}};
    const t2 = {id: 'T2', tiers: {low: {21: [7]}, high: {21: [100]}}};
    const segments = [
      {id: 'a', start: 0, end: 1, tables: [t0]},
      {id: 'bad', start: 1, end: 3, bad: true},
      {id: 'c', start: 3, end: 4, tables: [t2]},
    ];
    const codes = [7, 8, 0, 0, 0, 0, 21, 21];
    const wo = tieredWo({
      N: 4, θ: 10, initialPeak: 0, levels: [0, 7, 10, 100], segments,
      bypass: [
        {frame: 0, channel: 0, value: 0}, {frame: 0, channel: 1, value: 0},
        {frame: 3, channel: 0, value: 7}, {frame: 3, channel: 1, value: 7},
      ],
    });
    const r = solveRecovery(wo, wavOf(codes));
    assert.equal(r.verdict, 'deliver', r.reason);
    assert.deepEqual([...r.recovered].slice(6, 8), [7, 7]);
  });

  // ---------- E：硬证据冲突 -> 最早不能延续帧 ----------
  check('E 同帧旁路锚点互相矛盾 -> incompatible 且定位帧', () => {
    const table = {id: 'T', tiers: {low: {1: [0]}, high: {1: [0]}}};
    const codes = [1, 1, 1, 1];
    const wo = tieredWo({
      N: 2, θ: 100, initialPeak: 0, tables: table,
      bypass: [
        {frame: 1, channel: 0, value: 0},
        {frame: 1, channel: 0, value: 5},
      ],
    });
    const r = solveRecovery(wo, wavOf(codes));
    assert.equal(r.verdict, 'incompatible');
    assert.equal(r.earliestFrame, 1);
  });

  check('E2 段表候选选择必须全局固定：错表在段末矛盾时报告死亡帧', () => {
    // 段内两张候选表；表 A 能解释全部帧，表 B 在 f1 的码上无映射。
    // 前向 DP 会在 f1 丢弃表 B 分支但保留表 A -> 仍 deliver 且 viableTableIds 只有 A。
    const tableA = {id: 'A', tiers: {low: {1: [0], 2: [3]}, high: {1: [0], 2: [3]}}};
    const tableB = {id: 'B', tiers: {low: {1: [0]}, high: {1: [0]}}};
    const segments = [{id: 's', start: 0, end: 2, tables: [tableA, tableB]}];
    const codes = [1, 1, 2, 2]; // f0=(0,0)；f1=(3,3) 码 2
    const wo = tieredWo({N: 2, θ: 100, initialPeak: 0, levels: [0, 3], segments});
    const r = solveRecovery(wo, wavOf(codes));
    assert.equal(r.verdict, 'deliver', r.reason);
    assert.deepEqual([...r.recovered], [0, 0, 3, 3]);
    assert.deepEqual(r.segments[0].viableTableIds, ['A']);
  });

  // ---------- F：WAV 字节往返 + 掩码窗覆盖 + 校准/限峰/报告同源 ----------
  check('F 端到端：真实 WAV 读取、覆盖比例、掩码能量、共同增益、实际峰报告', () => {
    const rate = RATE, N = 16000;
    const ladder = [];
    for (let v = -28160; v <= 28160; v += 256) ladder.push(v);
    const identityMap = {};
    for (const v of ladder) identityMap[String(v)] = [v];
    const table = {id: 'identity', map: identityMap};
    const segments = [
      {id: 'a', start: 0, end: 12000, tables: [table]},
      {id: 'bad', start: 12000, end: 13600, bad: true},
      {id: 'c', start: 13600, end: N, tables: [{id: 'identity2', map: identityMap}]},
    ];
    const truth = new Int32Array(N * 2);
    const snap = x => ladder.reduce((best, v) => Math.abs(v - x) < Math.abs(best - x) ? v : best, ladder[0]);
    for (let f = 0; f < N; f++) {
      if (f >= 12000 && f < 13600) { truth[f * 2] = 0; truth[f * 2 + 1] = 0; continue; }
      const env = 0.55 + 0.45 * Math.abs(Math.sin(f / 430));
      truth[f * 2] = snap(2200 * env * Math.sin(2 * Math.PI * 320 * f / rate));
      truth[f * 2 + 1] = snap(0.8 * truth[f * 2] + 200 * Math.sin(2 * Math.PI * 180 * f / rate));
    }
    truth[15000 * 2] = 28160; // 整片瞬间峰（落在原样整数档上；1.875s 在第二对白区内）
    truth[15000 * 2 + 1] = 0;
    const codeSamples = new Int16Array(N * 2);
    for (let i = 0; i < N * 2; i++) codeSamples[i] = truth[i]; // 恒等码表，码即原样档值
    const wavBuffer = waveInt16({rate, count: 2}, codeSamples);
    const wav = readRecorderWav(wavBuffer);
    assert.equal(wav.frames, N);
    assert.equal(wav.codes[15000 * 2], 28160);

    const wo = {
      schema: 'recorder-recovery/1', rate, channels: 2, frames: N,
      threshold: 1024, initialPeak: 0, levels: ladder, segments,
      dialogue: {regionsText: '0.05, 1.40\n1.45, 1.95', floorDb: -34, targetDb: -18, ceilingDb: -1, minCoverage: 0.8},
    };
    const r = solveRecovery(wo, wav);
    assert.equal(r.verdict, 'deliver', r.reason);
    for (let i = 0; i < truth.length; i++) assert.equal(r.recovered[i], truth[i], `恢复样本 ${i} 不一致`);

    const cal = calibrateRecovered(r, wo);
    const rep = cal.report;
    assert.equal(rep.rate, rate);
    assert.equal(rep.frames, N);
    assert.equal(rep.channels, 2);
    // 覆盖比例：[11600,12400) 仅前 400 帧好 -> 0.5 被覆盖规则拒绝。
    const w1 = rep.windows.find(w => w.start === 11600);
    assert.ok(w1);
    assert.equal(w1.goodFrames, 400);
    assert.equal(w1.coverage, 0.5);
    assert.equal(w1.coverageAccepted, false);
    assert.equal(w1.accepted, false);
    const w2 = rep.windows.find(w => w.start === 14000);
    assert.equal(w2.coverage, 1);
    assert.equal(w2.accepted, true);
    assert.ok(rep.gate.coverageRejectedWindows >= 3);
    assert.ok(rep.gate.acceptedWindows >= 3);
    // 门限能量只计非坏样点：手工核对 [11600,12400) 的能量与记录一致。
    let sum = 0, cnt = 0;
    for (let f = 11600; f < 12000; f++) for (let ch = 0; ch < 2; ch++) { const v = r.recovered[f * 2 + ch] / 32768; sum += v * v; cnt++; }
    const expectedDb = 10 * Math.log10(sum / cnt);
    assert.ok(Math.abs(w1.dB - Number(expectedDb.toFixed(4))) < 1e-3);
    // 峰值限幅由实际成品决定：报告峰与重新解码的成品 WAV 一致，且不越过 ceiling。
    assert.equal(rep.peak.frame, 15000);
    assert.equal(rep.peak.channel, 0);
    assert.ok(rep.peak.dB <= -1 + 1e-6, `成品峰 ${rep.peak.dB} 超过上限`);
    const reread = readRecorderWav(cal.deliveryWav);
    assert.equal(reread.frames, N);
    let actualMax = 0, at = -1;
    for (let i = 0; i < reread.codes.length; i++) if (Math.abs(reread.codes[i]) > actualMax) { actualMax = Math.abs(reread.codes[i]); at = i; }
    assert.equal(Math.floor(at / 2), rep.peak.frame);
    assert.equal(at % 2, rep.peak.channel);
    assert.equal(actualMax, cal.delivery[15000 * 2]);
    // 同一帧左右共用同一标量增益（量化误差内）。
    const scale = rep.gain.scale;
    for (const f of [1000, 5000, 14500]) {
      for (const ch of [0, 1]) {
        const x = r.recovered[f * 2 + ch];
        if (Math.abs(x) < 500) continue;
        const q = cal.delivery[f * 2 + ch];
        assert.ok(Math.abs(q / x - scale) < 2 / Math.abs(x), `帧 ${f} 声道 ${ch} 增益不一致`);
      }
    }
    assert.ok(rep.gain.limited);
    assert.ok(Number.isFinite(rep.output.dB));
    // 输出电平在同一有效窗上由实际成品回算，应等于原对白电平加共同增益（量化误差内）。
    assert.ok(Math.abs(rep.output.dB - (rep.original.dB + rep.gain.applied)) < 0.05,
      `输出 ${rep.output.dB} 与原 ${rep.original.dB}+增益 ${rep.gain.applied} 不一致`);
    // 交付 WAV 字节与报告声明一致。
    assert.equal(cal.deliveryWav.byteLength, 44 + N * 2 * 2);
  });

  // ---------- G：CLI 端到端写盘与退出裁决对象 ----------
  check('G CLI 在临时目录消费工单+WAV 并写出全部交件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'recover-cli-'));
    const table = {id: 'T', tiers: {low: {1: [0], 2: [8]}, high: {1: [0], 2: [8]}}};
    const wo = {
      schema: 'recorder-recovery/1', rate: RATE, channels: 2, frames: 2,
      threshold: 10, initialPeak: 0, levels: [0, 8],
      segments: [{id: 's', start: 0, end: 2, tables: [table]}],
      dialogue: {regionsText: '0, 0.00025', floorDb: -90, targetDb: -20, ceilingDb: -1, minCoverage: 1},
    };
    const codes = Int16Array.from([1, 1, 2, 2]);
    const wavBuffer = waveInt16({rate: RATE, count: 2}, codes);
    const woPath = join(dir, 'workorder.json');
    const wavPath = join(dir, 'recorder.wav');
    writeFileSync(woPath, JSON.stringify(wo));
    writeFileSync(wavPath, Buffer.from(wavBuffer));
    const outDir = join(dir, 'out');
    const r = runRecoveryCli({workOrderPath: woPath, wavPath, outDir, base: 'case'});
    assert.equal(r.ok, true);
    assert.equal(r.verdict, 'deliver');
    for (const f of r.files) assert.ok(existsSync(join(outDir, f)), `缺少产物 ${f}`);
    const full = JSON.parse(readFileSync(join(outDir, 'case.report.json'), 'utf8'));
    assert.equal(full.schema, 'recorder-delivery/1');
    assert.equal(full.recovery.verdict, 'deliver');
    assert.equal(full.calibration.rate, RATE);
  });

  // ---------- H：别名工单键 + 乱序段 + 段内单表对象形态 ----------
  check('H 别名兼容与乱序段按时间轴重排后正确求解', () => {
    const wo = {
      schema: 'x', sampleRate: RATE, channelCount: 2, frameCount: 4,
      tierThreshold: 10, initialPeakLevel: 0, originalLevels: [0, 5, 10],
      ranges: [
        {name: 'b', startFrame: 2, endFrame: 4, codeTables: {id: 'Tb', map: {'10': [5], '11': [0]}}},
        {name: 'a', startFrame: 0, endFrame: 2, codeTables: {id: 'Ta', map: {'1': [0], '2': [5]}}},
      ],
      calibration: {regionsText: '0, 1', floorDb: -90},
    };
    // f0=(0,0) 码 1,1；f1=(5,0) 码 2,1；f2=(5,5) 码 10,10；f3=(0,0) 码 11,11。
    const codes = [1, 1, 2, 1, 10, 10, 11, 11];
    const r = solveRecovery(wo, wavOf(codes));
    assert.equal(r.verdict, 'deliver', r.reason);
    assert.deepEqual([...r.recovered], [0, 0, 5, 0, 5, 5, 0, 0]);
    assert.deepEqual(r.segments.map(s => s.id), ['a', 'b']);
    assert.deepEqual(r.segments[0].viableTableIds, ['Ta']);
    assert.deepEqual(r.segments[1].viableTableIds, ['Tb']);
  });

  console.log(`恢复规则校验全部通过（${passed} 组）。`);
}

if (import.meta.main) runRecoverChecks();
