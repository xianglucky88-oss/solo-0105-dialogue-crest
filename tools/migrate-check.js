import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve, dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

import {
  roundHalfUp, segmentLength, synthesizeSegment, meanSquaredError,
} from '../domain/migrate-synth.js';
import {
  normalizeOrder, normalizeSentences, normalizeDecisions, assertSameFormat,
} from '../domain/migrate-order.js';
import {analyzeRows} from '../domain/migrate-plan.js';
import {runMigration, readPcm16} from '../domain/migration.js';
import {pcm16} from '../domain/quantize.js';
import {buildMainFixture, buildTieFixture, writeFixtureFiles} from './migrate-fixtures.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const checks = {};

checks.length = () => {
  assert.equal(roundHalfUp(12.5), 13); // 四舍五入，半值向上
  assert.equal(roundHalfUp(1.5), 2);
  assert.equal(roundHalfUp(2.4999), 2);
  assert.equal(segmentLength(10, 1.25), 13); // 12.5 -> 13
  assert.equal(segmentLength(3, 0.5), 2);    // 1.5 -> 2
  assert.equal(segmentLength(2, 0.5), 1);
  assert.equal(segmentLength(3, 2), 6);
  assert.equal(segmentLength(7, 1 / 3), 2);
  assert.throws(() => segmentLength(0, 1), /正整数/);
  assert.throws(() => segmentLength(4, 0), /有限正数/);
  assert.throws(() => segmentLength(4, Number.NaN), /有限正数/);
};

checks.synth = () => {
  // 手算：N=3，旧样 [0, .5, 1]，m=2，L=6；p=j/2，越末沿用末样。
  const oldMono = {rate: 16000, count: 1, frames: 3, samples: new Float32Array([0, 0.5, 1])};
  const half = synthesizeSegment(oldMono, {start: 0, frames: 3}, 2, 0.5);
  assert.equal(half.frames, 6);
  assert.deepEqual(Array.from(half.samples), [0, 0.125, 0.25, 0.375, 0.5, 0.5]);
  const double = synthesizeSegment(oldMono, {start: 0, frames: 3}, 2, 2);
  assert.deepEqual(Array.from(double.samples), [0, 0.5, 1, 1.5, 2, 2]);
  // 缩小倍率：m=0.5、N=4 -> L=2，取坐标 0 与 2。
  const old4 = {rate: 16000, count: 1, frames: 4, samples: new Float32Array([0, 0.25, 0.5, 1])};
  assert.deepEqual(Array.from(synthesizeSegment(old4, {start: 0, frames: 4}, 0.5, 1).samples), [0, 0.5]);
  // 双声道同一标量增益，声道位置保留。
  const stereo = {rate: 16000, count: 2, frames: 2, samples: new Float32Array([0, 1, 0.5, 0.25])};
  const out = synthesizeSegment(stereo, {start: 0, frames: 2}, 1, 2);
  assert.deepEqual(Array.from(out.samples), [0, 2, 1, 0.5]);
  // 旧句首帧偏移正确寻址（Float32 存储，按容差比较）。
  const shifted = {rate: 16000, count: 1, frames: 5, samples: new Float32Array([9, 9, 0.2, 0.8, 9])};
  const shiftedOut = Array.from(synthesizeSegment(shifted, {start: 2, frames: 2}, 1, 1).samples);
  assert.ok(Math.abs(shiftedOut[0] - 0.2) < 1e-7 && Math.abs(shiftedOut[1] - 0.8) < 1e-7,
    `偏移寻址错误：${shiftedOut}`);
};

checks.mse = () => {
  const a = {samples: new Float32Array([1, 0, -1])};
  const b = {samples: new Float32Array([0, 0, -1])};
  assert.ok(Math.abs(meanSquaredError(a, b) - 1 / 3) < 1e-12);
  assert.throws(() => meanSquaredError({samples: new Float32Array([1])}, {samples: new Float32Array([1, 2])}), /长度不一致/);
};

checks.order = () => {
  const order = normalizeOrder({
    resolution: '0.001', gateFloor: -40,
    sentences: [{id: 'X', candidates: [7, {frame: 9}], multiplier: 2, gain: '1.5', tolerance: '0.01'}],
  });
  assert.equal(order.resolution, 0.001);
  assert.equal(order.gateFloor, -40);
  assert.equal(order.items[0].gain, 1.5);
  assert.deepEqual(order.items[0].candidates[0].multipliers, [2]);
  assert.equal(order.items[0].candidates[0].frame, 7);
  assert.equal(order.items[0].candidates[1].frame, 9);
  assert.equal(order.items[0].tolerance, 0.01);
  // 默认值
  const defaults = normalizeOrder({sentences: [{id: 'Y', candidates: [1]}]});
  assert.equal(defaults.resolution, 1e-9);
  assert.equal(defaults.gateFloor, -34);
  assert.equal(defaults.items[0].gain, 1);
  assert.equal(defaults.items[0].tolerance, Infinity);
  // 校验失败
  assert.throws(() => normalizeOrder({sentences: [{id: 'Z', candidates: [1], multiplier: 0}]}), /倍率/);
  assert.throws(() => normalizeOrder({sentences: [{id: 'Z', candidates: [1], gain: -1}]}), /增益/);
  assert.throws(() => normalizeOrder({sentences: [{id: 'Z', candidates: [1], tolerance: -0.1}]}), /容限/);
  assert.throws(() => normalizeOrder({sentences: [{id: 'Z'}]}), /候选首帧/);

  const oldAudio = {frames: 100};
  assert.deepEqual(normalizeSentences([{id: 'A', start: 10, frames: 5}], oldAudio).map((s) => s.id), ['A']);
  assert.throws(() => normalizeSentences([{id: 'A', start: 10, frames: 5}, {id: 'A', start: 20, frames: 1}]), /身份重复/);
  assert.throws(() => normalizeSentences([{id: 'A', start: 10, frames: 10}, {id: 'B', start: 15, frames: 1}]), /重叠/);
  assert.throws(() => normalizeSentences([{id: 'A', start: 95, frames: 10}], oldAudio), /超出旧片/);
  // 未排序输入按帧排序后依旧序处理。
  const sorted = normalizeSentences([{id: 'LATE', start: 50, frames: 2}, {id: 'EARLY', start: 0, frames: 2}]);
  assert.deepEqual(sorted.map((s) => s.id), ['EARLY', 'LATE']);

  const decisions = normalizeDecisions({S1: 'skip', S2: {action: 'confirm', frame: 8, multiplier: 1}});
  assert.equal(decisions.get('S1').action, 'skip');
  assert.equal(decisions.get('S2').frame, 8);
  const arrayDecisions = normalizeDecisions([{id: 'S3', action: '确认', frame: 3}]);
  assert.equal(arrayDecisions.get('S3').action, 'confirm');

  assert.throws(() => assertSameFormat({rate: 16000, count: 2}, {rate: 44100, count: 2}), /采样率不一致/);
  assert.throws(() => assertSameFormat({rate: 16000, count: 2}, {rate: 16000, count: 1}), /声道数不一致/);
  assert.doesNotThrow(() => assertSameFormat({rate: 16000, count: 2}, {rate: 16000, count: 2}));
};

// 纯 DP 裁决：构造区间成本，验证最大句数、分辨差带与唯一区间共识。
checks['dp-band'] = () => {
  const rows = [
    {id: 'A', forcedPlace: false, locked: null, choices: [
      {uid: 'A1', frame: 0, end: 100, distance: 0},
      {uid: 'A2', frame: 200, end: 300, distance: 0},
    ]},
    {id: 'B', forcedPlace: false, locked: null, choices: [
      {uid: 'B1', frame: 100, end: 200, distance: 0},
      {uid: 'B2', frame: 300, end: 400, distance: 0.5},
    ]},
    {id: 'C', forcedPlace: false, locked: null, choices: [
      {uid: 'C1', frame: 500, end: 510, distance: 0},
    ]},
  ];
  // ε=0.4：成本 0.5 的安排在带外，唯一最优 {A1,B1,C1}。
  const narrow = analyzeRows(rows, 0.4);
  assert.equal(narrow.maxMoved, 3);
  assert.ok(Math.abs(narrow.optimalDistance) < 1e-15);
  assert.deepEqual(narrow.auto.map((a) => [a.id, a.option.frame]), [['A', 0], ['B', 100], ['C', 500]]);
  // ε=0.5：带内容纳总成本 0.5 的两种安排，A/B 投影到两个区间 -> 不自动；C 始终唯一。
  const wide = analyzeRows(rows, 0.5);
  assert.deepEqual(wide.auto.map((a) => a.id), ['C']);
  const projectionA = wide.projections.find((p) => p.id === 'A');
  assert.deepEqual(projectionA.choices.map((c) => c.frame).sort(), [0, 200]);
  const projectionB = wide.projections.find((p) => p.id === 'B');
  assert.deepEqual(projectionB.choices.map((c) => c.frame).sort(), [100, 300]);
};

checks['main-plan'] = () => {
  const fixture = buildMainFixture();
  const result = runMigration({oldAudio: fixture.oldAudio, filmAudio: fixture.filmAudio, order: fixture.order});
  assert.equal(result.delivered, true);
  assert.deepEqual(result.report.optimization.auto, ['S1', 'S2', 'S3', 'S4']);
  assert.equal(result.report.optimization.maxMoved, 4);
  for (const spec of fixture.sentenceSpecs) {
    const report = result.report.sentences.find((s) => s.id === spec.id);
    const trueCandidate = report.candidates.find((c) => c.frame === spec.trueFrame);
    assert.ok(trueCandidate.distance < 1e-6, `${spec.id} 真候选声差应近量化底噪，实际 ${trueCandidate.distance}`);
    assert.equal(trueCandidate.eligible, true);
    assert.equal(report.decision.status, 'auto');
    assert.equal(report.decision.frame, spec.trueFrame);
    const decoys = report.candidates.filter((c) => c.frame !== spec.trueFrame);
    assert.ok(decoys.every((c) => c.distance > 1e-4), `${spec.id} 诱饵声差应显著偏大`);
    assert.ok(decoys.every((c) => !c.eligible), `${spec.id} 诱饵不应进入紧容限优化`);
  }
  // 四个自动落点正是新片既有真实段，成品经 PCM16 回读应与剪辑版逐样一致。
  assert.deepStrictEqual(Array.from(result.decoded.samples), Array.from(fixture.filmAudio.samples));
  // 迁移后对白按新片门限过窗：全部 0.1s 窗达到 -34 dB。
  assert.equal(result.report.gate.floor, -34);
  assert.equal(result.report.gate.overall.passed, true);
  assert.equal(result.report.gate.overall.accepted, result.report.gate.overall.windows);
  for (const sentenceGate of result.report.gate.perSentence) {
    assert.ok(sentenceGate.summary.passed, `${sentenceGate.id} 有未过门限窗`);
  }
  // 校准仅取已确定新片原声，且从各句首帧独立划窗。
  assert.equal(result.report.calibration.source, 'confirmed-new-film-original');
  assert.equal(result.report.calibration.perSentence.length, 4);
  assert.ok(result.report.calibration.allWindows.windows >= 4);
  assert.ok(Number.isFinite(result.report.calibration.peak.dB));
};

checks.manual = () => {
  const fixture = buildMainFixture();
  const base = {oldAudio: fixture.oldAudio, filmAudio: fixture.filmAudio, order: fixture.order};
  // 人工跳过 S1，其余三句仍自动。
  const skipped = runMigration({...base, decisions: [{id: 'S1', action: 'skip'}]});
  assert.equal(skipped.delivered, true);
  assert.deepEqual(skipped.report.delivery.confirmed.map((c) => c.id), ['S2', 'S3', 'S4']);
  assert.deepEqual(skipped.report.optimization.skipped, ['S1']);
  assert.equal(skipped.report.sentences.find((s) => s.id === 'S1').decision.status, 'manual-skipped');
  // 跳过的 S1 真实区间在成品中保持新片原样（未覆写）。
  for (let frame = 4000; frame < 6000; frame++) {
    for (let c = 0; c < 2; c++) {
      const index = frame * 2 + c;
      assert.equal(skipped.decoded.samples[index], fixture.filmAudio.samples[index]);
    }
  }

  // 人工把 S1 强制确认到超容限早期诱饵帧 1000（覆盖容限；该位置依旧序且完整落片）。
  const forced = runMigration({...base, decisions: [{id: 'S1', action: 'confirm', frame: 1000, multiplier: 1}]});
  const s1 = forced.report.delivery.confirmed.find((c) => c.id === 'S1');
  assert.equal(s1.source, 'manual');
  assert.equal(s1.frame, 1000);
  assert.equal(forced.report.sentences.find((s) => s.id === 'S1').decision.toleranceOverridden, true);
  const expected = synthesizeSegment(fixture.oldAudio, {start: 2000, frames: 2000}, 1, 1);
  for (let j = 0; j < expected.samples.length; j++) {
    const index = 1000 * 2 + j;
    assert.equal(Math.round(forced.decoded.samples[index] * 32768), pcm16(expected.samples[j]));
  }
  // S1 原真实区间 [4000,6000) 未被本次确认触碰。
  for (let frame = 4000; frame < 6000; frame += 37) {
    for (let c = 0; c < 2; c++) {
      const index = frame * 2 + c;
      assert.equal(forced.decoded.samples[index], fixture.filmAudio.samples[index]);
    }
  }
  // 其余句仍自动迁到真实落点（早期诱饵不破坏旧序）。
  assert.deepEqual(forced.report.optimization.auto, ['S2', 'S3', 'S4']);

  // 两个互相重叠的人工确认必须拒绝重算。
  assert.throws(
    () => runMigration({...base, decisions: [
      {id: 'S1', action: 'confirm', frame: 4000},
      {id: 'S2', action: 'confirm', frame: 4000},
    ]}),
    /重叠/,
  );
  // 作用于未知身份的决定必须报错。
  assert.throws(() => runMigration({...base, decisions: [{id: 'GHOST', action: 'skip'}]}), /未知原句身份/);
  // 确认到不存在/越界落点报错。
  assert.throws(() => runMigration({...base, decisions: [{id: 'S1', action: 'confirm', frame: 60000}]}), /不能完整落片|不存在/);
};

checks.tie = () => {
  const tieWithC = buildTieFixture({withUniqueC: true});
  const result = runMigration({oldAudio: tieWithC.oldAudio, filmAudio: tieWithC.filmAudio, order: tieWithC.order});
  assert.equal(result.delivered, true);
  assert.deepEqual(result.report.optimization.auto, ['C']);
  assert.deepEqual(result.report.delivery.confirmed.map((c) => c.id), ['C']);
  const a = result.report.sentences.find((s) => s.id === 'A');
  const b = result.report.sentences.find((s) => s.id === 'B');
  assert.equal(a.decision.status, 'undecided');
  assert.equal(b.decision.status, 'undecided');
  assert.deepEqual(a.decision.alternativeIntervals.map((x) => x.frame).sort(), [100, 300]);
  assert.deepEqual(b.decision.alternativeIntervals.map((x) => x.frame).sort(), [500, 700]);
  assert.deepStrictEqual(Array.from(result.decoded.samples), Array.from(tieWithC.filmAudio.samples));

  // 完全歧义且无唯一句：无已确定取样 -> 停交，不产出 WAV。
  const tieOnly = buildTieFixture({withUniqueC: false});
  const stopped = runMigration({oldAudio: tieOnly.oldAudio, filmAudio: tieOnly.filmAudio, order: tieOnly.order});
  assert.equal(stopped.delivered, false);
  assert.equal(stopped.wav, null);
  assert.match(stopped.report.delivery.reason, /无已确定取样/);
  assert.deepEqual(stopped.report.optimization.auto, []);
};

checks.cli = () => {
  const dir = mkdtempSync(join(tmpdir(), 'migrate-cli-'));
  try {
    const fixture = buildMainFixture();
    const paths = writeFixtureFiles(dir, fixture);
    const outDir = join(dir, 'out');
    const cli = spawnSync(process.execPath, [join(root, 'tools', 'migrate.js'), '--order', paths.orderPath, '--out', outDir], {encoding: 'utf8'});
    assert.equal(cli.status, 0, `CLI 应成功：${cli.stdout}\n${cli.stderr}`);
    assert.ok(existsSync(join(outDir, 'migrated.wav')), '应写出 migrated.wav');
    assert.ok(existsSync(join(outDir, 'migration-report.json')), '应写出报告');
    const report = JSON.parse(readFileSync(join(outDir, 'migration-report.json'), 'utf8'));
    assert.deepEqual(report.optimization.auto, ['S1', 'S2', 'S3', 'S4']);
    const migrated = readPcm16(readFileSync(join(outDir, 'migrated.wav')));
    const film = readPcm16(readFileSync(paths.filmPath));
    assert.equal(migrated.rate, film.rate);
    assert.equal(migrated.count, film.count);
    assert.equal(migrated.frames, film.frames);
    assert.deepStrictEqual(Array.from(migrated.samples), Array.from(film.samples));

    // 带人工跳过决定重算。
    writeFileSync(join(dir, 'decisions.json'), JSON.stringify({decisions: [{id: 'S1', action: 'skip'}]}));
    const out2 = join(dir, 'out2');
    const cli2 = spawnSync(process.execPath, [join(root, 'tools', 'migrate.js'), '--order', paths.orderPath,
      '--decisions', join(dir, 'decisions.json'), '--out', out2], {encoding: 'utf8'});
    assert.equal(cli2.status, 0, `${cli2.stdout}\n${cli2.stderr}`);
    const report2 = JSON.parse(readFileSync(join(out2, 'migration-report.json'), 'utf8'));
    assert.deepEqual(report2.delivery.confirmed.map((c) => c.id), ['S2', 'S3', 'S4']);

    // 歧义夹具无决定 -> 停交退出码 2，且不写 WAV。
    const tieDir = join(dir, 'tie');
    const tie = buildTieFixture({withUniqueC: false});
    const tiePaths = writeFixtureFiles(tieDir, tie);
    const tieOut = join(tieDir, 'out');
    const cli3 = spawnSync(process.execPath, [join(root, 'tools', 'migrate.js'), '--order', tiePaths.orderPath, '--out', tieOut], {encoding: 'utf8'});
    assert.equal(cli3.status, 2, `停交应退出码 2：${cli3.stdout}\n${cli3.stderr}`);
    assert.match(cli3.stdout, /停交/);
    assert.ok(existsSync(join(tieOut, 'migration-report.json')));
    assert.ok(!existsSync(join(tieOut, 'migrated.wav')), '停交时不得写出 WAV');

    // 同一歧义夹具加一条人工确认后即可交付。
    writeFileSync(join(tieDir, 'decisions.json'), JSON.stringify({decisions: [{id: 'A', action: 'confirm', frame: 100}]}));
    const cli4 = spawnSync(process.execPath, [join(root, 'tools', 'migrate.js'), '--order', tiePaths.orderPath,
      '--decisions', join(tieDir, 'decisions.json'), '--out', join(tieDir, 'out2')], {encoding: 'utf8'});
    assert.equal(cli4.status, 0, `${cli4.stdout}\n${cli4.stderr}`);
    assert.ok(existsSync(join(tieDir, 'out2', 'migrated.wav')));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
};

const ids = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(checks);
for (const id of ids) {
  if (!Object.hasOwn(checks, id)) throw new Error(`未知迁移检查：${id}`);
  checks[id]();
  console.log(`通过 migrate:${id}`);
}
console.log(`迁移流程全部 ${ids.length} 项检查通过。`);
