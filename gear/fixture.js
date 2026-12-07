// 工单校准的内置样例生成器：用确定性正弦窗与注入样本构造双路 PCM16 录音和工单，
// 覆盖：全档可交付、峰限制、证据冲突挂起、倍率不唯一、精确对消歧、
// 满幅/跨档/零 RMS 排除、无绝对锚、对白跨未证档等情形。
// 这些样例同时供 tools/gear-check.js 自检与 `node tools/gear-demo.js` 落盘使用。

import {writeFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {wave} from '../domain/wave.js';
import {decode} from '../domain/decode.js';

export const RATE = 16000;
export const FRAMES = 48000;
export const TABLE = [0.5, 1, 2];
// -24 dBFS 的线性 RMS（对白样例电平）。
export const DIALOGUE_RMS = 10 ** (-24 / 20);

function addTone(samples, f) {
  const { channel, start, end, rms, cycles, freq } = f;
  const length = end - start;
  const toneFreq = freq ?? (cycles * RATE) / length;
  const amplitude = rms * Math.SQRT2;
  for (let k = 0; k < length; k++) {
    const frame = start + k;
    samples[frame * 2 + channel] += amplitude * Math.sin((2 * Math.PI * toneFreq * k) / RATE);
  }
}

// features:
//  {kind:'tone', channel, start,end, rms, cycles?|freq?}  直接写入“原录域”正弦窗
//  {kind:'sample', channel, frame, value}                 注入单个样本（可触满幅）
export function synthesize(features, { rate = RATE, frames = FRAMES, count = 2 } = {}) {
  const samples = new Float32Array(frames * count);
  for (const f of features) {
    if (f.kind === 'tone') addTone(samples, { ...f, rate });
    else if (f.kind === 'sample') samples[f.frame * count + f.channel] = f.value;
    else if (f.kind === 'rail') samples[f.frame * count + f.channel] = f.value ?? -1;
  }
  const wav = wave({ samples, frames, count, rate });
  return { wav, audio: decode(wav), samples };
}

const baseOrder = (overrides) => ({
  schema: 'gear-workorder/1',
  rmsPrecision: 4,
  multipliers: TABLE,
  tolerances: { nominalDb: 0.5, groupDb: 0.5 },
  gateDb: -34,
  targetDb: -18,
  ceilingDb: -1,
  ...overrides,
});

// ---------------------------------------------------------------------------
// happy：三档 G1/G2/G3 在两路交错出现；标称 + 同组 + 台账精确对共同定标；
// 对白 -24 dB、目标 -18 dB，且无超限瞬态 => 目标可达、增益不被峰限制。
// ---------------------------------------------------------------------------
export function happyScenario() {
  const order = baseOrder({
    channels: [
      { id: 0, shifts: [
        { start: 0, end: 16000, gear: 'G1' },
        { start: 16000, end: 32000, gear: 'G2' },
        { start: 32000, end: 48000, gear: 'G3' },
      ], windows: [
        { id: 'L-N1', start: 2000, end: 4000, nominalRms: 0.1, group: 'grp-G1' },
        { id: 'L-PAIR', start: 6000, end: 8000 },
        { id: 'L-X', start: 12000, end: 14000, group: 'cross' },
        { id: 'L-N2', start: 18000, end: 20000, nominalRms: 0.1 },
        { id: 'L-G2', start: 22000, end: 24000, group: 'grp-G2' },
        { id: 'L-N3', start: 34000, end: 36000, nominalRms: 0.1 },
        { id: 'L-G3', start: 38000, end: 40000, group: 'grp-G3' },
      ], dialogue: [
        { id: 'D-L', start: 40000, end: 44000 },
      ] },
      { id: 1, shifts: [
        { start: 0, end: 16000, gear: 'G3' },
        { start: 16000, end: 32000, gear: 'G1' },
        { start: 32000, end: 48000, gear: 'G2' },
      ], windows: [
        { id: 'R-N3', start: 2000, end: 4000, group: 'grp-G3' },
        { id: 'R-X', start: 8000, end: 10000, group: 'cross' },
        { id: 'R-N1', start: 18000, end: 20000, group: 'grp-G1' },
        { id: 'R-G2', start: 36000, end: 38000, group: 'grp-G2' },
        { id: 'R-PAIR', start: 42000, end: 44000 },
      ], dialogue: [
        { id: 'D-R', start: 12000, end: 16000 },
      ] },
    ],
    dialogue: [
      { id: 'D-SHARED', start: 24000, end: 28000 },
    ],
    ledgerPairs: [{ id: 'pair-1', a: 'L-PAIR', b: 'R-PAIR' }],
  });

  const features = happyFeatures();
  const media = synthesize(features);
  return { name: 'happy', title: '全档一致可交付', order, ...media,
    features,
    expect: { deliverable: true, multipliers: { G1: 1, G2: 0.5, G3: 2 }, limited: false } };
}

function tone(channel, start, end, rms, cycles) {
  return { kind: 'tone', channel, start, end, rms, cycles };
}

// happy 样例的全部原录域特征（坐标与上面的工单窗一一对应）。
function happyFeatures() {
  return [
    // 声道 0
    tone(0, 2000, 4000, 0.1, 100),    // L-N1  G1 m=1 -> 录得 RMS 0.1
    tone(0, 6000, 8000, 0.25, 100),   // L-PAIR 登记 0.2500
    tone(0, 12000, 14000, 0.12, 100), // L-X  G1，恢复电平 0.12
    tone(0, 18000, 20000, 0.2, 100),  // L-N2  G2 m=0.5 -> 录得 0.2
    tone(0, 22000, 24000, 0.2, 100),  // L-G2
    tone(0, 34000, 36000, 0.05, 100), // L-N3  G3 m=2 -> 录得 0.05
    tone(0, 38000, 40000, 0.05, 100), // L-G3
    tone(0, 40000, 44000, DIALOGUE_RMS / 2, 200), // D-L 在 G3(m=2)：录得 D/2
    tone(0, 24000, 28000, DIALOGUE_RMS / 0.5, 160), // D-SHARED 左在 G2(m=0.5)：录得 2D
    // 声道 1
    tone(1, 2000, 4000, 0.05, 100),    // R-N3  G3
    tone(1, 8000, 10000, 0.06, 100),   // R-X  G3：0.06*2=0.12
    tone(1, 18000, 20000, 0.1, 100),   // R-N1  G1
    tone(1, 36000, 38000, 0.2, 100),   // R-G2  G2
    tone(1, 42000, 44000, 0.5, 100),   // R-PAIR G2：0.5000*0.5=0.25
    tone(1, 12000, 16000, DIALOGUE_RMS / 2, 150), // D-R 在 R-G3(m=2)：录得 D/2
    tone(1, 24000, 28000, DIALOGUE_RMS, 180), // D-SHARED 右在 R-G1(m=1)：录得 D
  ];
}

// ceiling：在 happy 基础上于 G3 段注入一个恢复域 0.6 的瞬态（录得 0.3），
// 恢复后整段峰 0.6 触发共同增益上限。
export function ceilingScenario() {
  const scenario = happyScenario();
  scenario.name = 'ceiling';
  scenario.title = '整段峰限制共同增益';
  scenario.features = [
    ...happyFeatures(),
    { kind: 'sample', channel: 0, frame: 46000, value: 0.3 },
  ];
  const media = synthesize(scenario.features);
  scenario.wav = media.wav; scenario.audio = media.audio; scenario.samples = media.samples;
  scenario.expect = { ...scenario.expect, limited: true, peakFrame: 46000, peakChannel: 0 };
  return scenario;
}

// ---------------------------------------------------------------------------
// conflict：A 证据组标称与倍率表根本不相容（合不起来），A1/A2 全部挂起；
// 独立的 B 证据组自带锚且一致，B1/B2 保留定标。整段出件含 A 未证帧 => 停交。
// ---------------------------------------------------------------------------
export function conflictScenario() {
  const frames = 32000;
  const order = baseOrder({
    rmsPrecision: 4,
    channels: [
      { id: 0, shifts: [
        { start: 0, end: 10000, gear: 'A1' },
        { start: 10000, end: 20000, gear: 'A2' },
        { start: 20000, end: 26000, gear: 'B1' },
        { start: 26000, end: 32000, gear: 'B2' },
      ], windows: [
        { id: 'A-NOM', start: 2000, end: 4000, nominalRms: 0.9 },
        { id: 'A-L1', start: 6000, end: 8000, group: 'A-link' },
        { id: 'A-L2', start: 12000, end: 14000, group: 'A-link' },
        { id: 'B-N1', start: 21000, end: 23000, nominalRms: 0.1 },
        { id: 'B-N2', start: 27000, end: 29000, nominalRms: 0.1 },
      ], dialogue: [
        { id: 'D-B', start: 30000, end: 31500 },
        { id: 'D-A', start: 8200, end: 9800 },
      ] },
      { id: 1, shifts: [
        { start: 0, end: 10000, gear: 'A2' },
        { start: 10000, end: 20000, gear: 'A1' },
        { start: 20000, end: 26000, gear: 'B2' },
        { start: 26000, end: 32000, gear: 'B1' },
      ], windows: [
        { id: 'B-G1', start: 21000, end: 23000, group: 'B-link' },
        { id: 'B-G2', start: 27000, end: 29000, group: 'B-link' },
      ], dialogue: [] },
    ],
  });
  const features = [
    tone(0, 2000, 4000, 0.1125, 100), // A-NOM 实测约 0.1125，标称 0.9，表内无解
    tone(0, 6000, 8000, 0.05, 100),   // A-L1
    tone(0, 12000, 14000, 0.2, 100),  // A-L2（组关系在 A1=2,A2=0.5 时恰好相容）
    tone(0, 21000, 23000, 0.1, 100),  // B-N1 B1 m=1
    tone(0, 27000, 29000, 0.05, 100), // B-N2 B2 m=2
    tone(1, 21000, 23000, 0.05, 100), // B-G1 在 ch1 属 B2
    tone(1, 27000, 29000, 0.1, 100),  // B-G2 在 ch1 属 B1
    tone(0, 30000, 31500, DIALOGUE_RMS / 2, 60), // D-B 在 B2(m=2)
    tone(0, 8200, 9800, DIALOGUE_RMS, 80),  // D-A（A1 未证段，应整窗排除）
  ];
  const media = synthesize(features, { frames });
  return { name: 'conflict', title: '证据冲突挂起与独立档保留', order, ...media,
    expect: { deliverable: false, stopReason: 'unproven-samples',
      blocked: [{ channel: 0, start: 0, end: 20000 }, { channel: 1, start: 0, end: 20000 }],
      proven: { B1: 1, B2: 2 }, suspended: ['A1', 'A2'] } };
}

// ---------------------------------------------------------------------------
// ambiguous：宽松标称容差让三个表内倍率都相容 -> 档 U 倍率不唯一 -> 停交。
// ---------------------------------------------------------------------------
export function ambiguousScenario() {
  const frames = 24000;
  const order = baseOrder({
    tolerances: { nominalDb: 7, groupDb: 0.5 },
    channels: [
      { id: 0, shifts: [{ start: 0, end: 24000, gear: 'U' }],
        windows: [{ id: 'U-N', start: 2000, end: 4000, nominalRms: 0.1 }], dialogue: [] },
      { id: 1, shifts: [{ start: 0, end: 24000, gear: 'U' }], windows: [], dialogue: [] },
    ],
  });
  const media = synthesize([tone(0, 2000, 4000, 0.1, 100)], { frames });
  return { name: 'ambiguous', title: '倍率不唯一', order, ...media,
    expect: { deliverable: false, stopReason: 'unproven-samples', ambiguousGear: 'U',
      possible: [0.5, 1, 2], blocked: [{ channel: 0, start: 0, end: 24000 }, { channel: 1, start: 0, end: 24000 }] } };
}

// ---------------------------------------------------------------------------
// pin：P 的宽松标称允许 {0.5,1,2}，Q 的紧标称钉死 Q=2；
// 台账精确对 0.1000*mP = 0.0500*mQ 把 P 唯一钉到 1 -> 可交付。
// ---------------------------------------------------------------------------
export function pinScenario() {
  const frames = 24000;
  const order = baseOrder({
    tolerances: { nominalDb: 6.5, groupDb: 0.5 },
    channels: [
      { id: 0, shifts: [{ start: 0, end: 12000, gear: 'P' }, { start: 12000, end: 24000, gear: 'Q' }],
        windows: [
          { id: 'P-N', start: 2000, end: 4000, nominalRms: 0.1 },
          { id: 'P-PAIR', start: 6000, end: 8000 },
          { id: 'Q-N', start: 14000, end: 16000, nominalRms: 0.1, toleranceDb: 0.5 },
        ], dialogue: [{ id: 'D-Q', start: 18000, end: 22000 }] },
      { id: 1, shifts: [{ start: 0, end: 12000, gear: 'Q' }, { start: 12000, end: 24000, gear: 'P' }],
        windows: [{ id: 'Q-PAIR', start: 2000, end: 4000 }], dialogue: [{ id: 'D-P', start: 18000, end: 22000 }] },
    ],
    ledgerPairs: [{ id: 'pair-pin', a: 'P-PAIR', b: 'Q-PAIR' }],
  });
  const features = [
    tone(0, 2000, 4000, 0.1, 100),   // P-N：P 宽松
    tone(0, 6000, 8000, 0.1, 100),   // P-PAIR 登记 0.1000（P 真 m=1）
    tone(0, 14000, 16000, 0.05, 100),// Q-N：Q 真 m=2
    tone(1, 2000, 4000, 0.05, 100),  // Q-PAIR 登记 0.0500（Q 真 m=2）
    tone(0, 18000, 22000, DIALOGUE_RMS / 2, 160), // D-Q 在 Q(m=2)
    tone(1, 18000, 22000, DIALOGUE_RMS, 160),     // D-P 在 P(m=1)
  ];
  const media = synthesize(features, { frames });
  return { name: 'pin', title: '精确对消歧后唯一', order, ...media,
    expect: { deliverable: true, multipliers: { P: 1, Q: 2 }, limited: false } };
}

// ---------------------------------------------------------------------------
// exclusions：触满幅窗、跨档窗、零 RMS 窗全部排除；同档另有合格标称窗 =>
// GOOD 仍定标；BAD 只有缺陷窗 => 未证并阻断其区间。
// ---------------------------------------------------------------------------
export function exclusionsScenario() {
  const frames = 20000;
  const order = baseOrder({
    channels: [
      { id: 0, shifts: [
        { start: 0, end: 8000, gear: 'GOOD' },
        { start: 8000, end: 16000, gear: 'BAD' },
        { start: 16000, end: 20000, gear: 'TAIL' },
      ], windows: [
        { id: 'W-CLIP', start: 1000, end: 2000, nominalRms: 0.1 },
        { id: 'W-OK', start: 3000, end: 5000, nominalRms: 0.1 },
        { id: 'W-MULTI', start: 15000, end: 17000, group: 'mx' },
        { id: 'W-ZERO', start: 10000, end: 12000 },
        { id: 'W-TAIL', start: 17000, end: 19000, nominalRms: 0.1 },
      ], dialogue: [] },
      { id: 1, shifts: [{ start: 0, end: 20000, gear: 'OK2' }],
        windows: [{ id: 'W-R-OK', start: 2000, end: 4000, nominalRms: 0.1 }], dialogue: [] },
    ],
  });
  const features = [
    tone(0, 1000, 2000, 0.1, 50),
    { kind: 'sample', channel: 0, frame: 1500, value: -1 },       // W-CLIP 触满幅
    tone(0, 3000, 5000, 0.1, 100),                              // W-OK GOOD m=1
    tone(0, 15000, 17000, 0.1, 100),                            // W-MULTI 跨 BAD/TAIL
    // W-ZERO [10000,12000) 故意全零
    tone(0, 17000, 19000, 0.05, 100),                           // W-TAIL m=2
    tone(1, 2000, 4000, 0.1, 100),                              // W-R-OK OK2 m=1
  ];
  const media = synthesize(features, { frames });
  return { name: 'exclusions', title: '缺陷窗排除与独立档保留', order, ...media,
    expect: { deliverable: false,
      blocked: [{ channel: 0, start: 8000, end: 16000 }],
      proven: { GOOD: 1, TAIL: 2, OK2: 1 }, unproven: ['BAD'],
      invalid: { 'W-CLIP': 'full-scale-sample', 'W-MULTI': 'spans-multiple-gears', 'W-ZERO': 'zero-rms' } } };
}

// ---------------------------------------------------------------------------
// noAnchor：只有同组相对关系、没有任何绝对标称 => 整组不能绝对定标 => 停交。
// ---------------------------------------------------------------------------
export function noAnchorScenario() {
  const frames = 16000;
  const order = baseOrder({
    channels: [
      { id: 0, shifts: [{ start: 0, end: 8000, gear: 'A' }, { start: 8000, end: 16000, gear: 'B' }],
        windows: [
          { id: 'N-A', start: 2000, end: 4000, group: 'same' },
          { id: 'N-B', start: 10000, end: 12000, group: 'same' },
        ], dialogue: [] },
      { id: 1, shifts: [{ start: 0, end: 8000, gear: 'B' }, { start: 8000, end: 16000, gear: 'A' }],
        windows: [{ id: 'N-RB', start: 2000, end: 4000, group: 'same' }], dialogue: [] },
    ],
  });
  const features = [
    tone(0, 2000, 4000, 0.1, 100),   // A 真 m=1
    tone(0, 10000, 12000, 0.2, 100), // B 真 m=0.5
    tone(1, 2000, 4000, 0.2, 100),   // ch1 属 B
  ];
  const media = synthesize(features, { frames });
  return { name: 'no-anchor', title: '缺少绝对锚', order, ...media,
    expect: { deliverable: false, stopReason: 'unproven-samples', componentStatus: 'unanchored' } };
}

// ---------------------------------------------------------------------------
// dialogueExclusion：U 档无有效证据；跨 U 的对白窗被排除，干净对白仍参与增益测算。
// ---------------------------------------------------------------------------
export function dialogueExclusionScenario() {
  const frames = 24000;
  const order = baseOrder({
    channels: [
      { id: 0, shifts: [{ start: 0, end: 12000, gear: 'P' }, { start: 12000, end: 24000, gear: 'U' }],
        windows: [
          { id: 'P-N', start: 2000, end: 4000, nominalRms: 0.1 },
          { id: 'U-BAD', start: 14000, end: 16000 },
        ], dialogue: [
          { id: 'D-CLEAN', start: 6000, end: 9000 },
          { id: 'D-CROSS', start: 11000, end: 13000 },
          { id: 'D-U', start: 16000, end: 19000 },
        ] },
      { id: 1, shifts: [{ start: 0, end: 24000, gear: 'P' }],
        windows: [{ id: 'P-R-N', start: 2000, end: 4000, nominalRms: 0.1 }],
        dialogue: [{ id: 'D-R', start: 6000, end: 9000 }] },
    ],
  });
  const features = [
    tone(0, 2000, 4000, 0.1, 100),   // P-N
    // U-BAD [14000,16000) 全零 => 零 RMS 排除，U 无有效证据
    tone(1, 2000, 4000, 0.1, 100),   // P-R-N
    tone(0, 6000, 9000, DIALOGUE_RMS, 120),  // D-CLEAN
    tone(0, 11000, 13000, DIALOGUE_RMS, 80), // D-CROSS（内容无关，应被整窗排除）
    tone(0, 16000, 19000, DIALOGUE_RMS, 120),// D-U
    tone(1, 6000, 9000, DIALOGUE_RMS, 120),  // D-R
  ];
  const media = synthesize(features, { frames });
  return { name: 'dialogue-exclusion', title: '跨未证档对白窗排除', order, ...media,
    expect: { deliverable: false, acceptedDialogue: 2, excludedDialogue: 2,
      blocked: [{ channel: 0, start: 12000, end: 24000 }] } };
}

// ---------------------------------------------------------------------------
// pairConflict：台账精确对在倍率表上没有任何精确相容组合 => 分量冲突挂起。
// 用显式 registeredRms 强制工单登记值，实测窗只要合法即可。
// ---------------------------------------------------------------------------
export function pairConflictScenario() {
  const frames = 16000;
  const order = baseOrder({
    multipliers: [1, 2],
    rmsPrecision: 2,
    channels: [
      { id: 0, shifts: [{ start: 0, end: 8000, gear: 'PA' }, { start: 8000, end: 16000, gear: 'PB' }],
        windows: [
          { id: 'PA-W', start: 2000, end: 4000, registeredRms: 0.3 },
          { id: 'PB-W', start: 10000, end: 12000, registeredRms: 0.7 },
        ], dialogue: [] },
      { id: 1, shifts: [{ start: 0, end: 16000, gear: 'PA' }], windows: [], dialogue: [] },
    ],
    ledgerPairs: [{ id: 'pair-bad', a: 'PA-W', b: 'PB-W' }],
  });
  const features = [tone(0, 2000, 4000, 0.1, 100), tone(0, 10000, 12000, 0.1, 100)];
  const media = synthesize(features, { frames });
  return { name: 'pair-conflict', title: '精确对无解冲突', order, ...media,
    expect: { deliverable: false, componentStatus: 'conflict', suspended: ['PA', 'PB'] } };
}

export function allScenarios() {
  return [happyScenario(), ceilingScenario(), conflictScenario(), ambiguousScenario(),
    pinScenario(), exclusionsScenario(), noAnchorScenario(), dialogueExclusionScenario(), pairConflictScenario()];
}

export function writeScenarioDir(dir, scenario) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'order.json'), JSON.stringify(scenario.order, null, 2) + '\n');
  writeFileSync(join(dir, 'source.wav'), Buffer.from(scenario.wav));
  return dir;
}
