#!/usr/bin/env node
// 旧记录器 WAV 恢复送审 PCM —— 命令行交件入口。
//
// 用法：
//   node tools/recover.js <工单.json> <记录器.wav> [--out 输出目录] [--base 文件名前缀]
//
// 退出码：0 = 一致并已交件；2 = 裁决为分歧/不相容而停交（仍写恢复报告）；1 = 输入或运行错误。

import {readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync} from 'node:fs';
import {resolve, dirname, basename, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {solveRecovery, readRecorderWav, recoveryReport} from '../domain/recover.js';
import {calibrateRecovered, buildDeliveryReport} from '../domain/recover-calibrate.js';

function parseArgs(argv) {
  const opts = {positional: [], out: null, base: null, wo: null, wav: null, help: false};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = key => {
      if (a.startsWith(`--${key}=`)) return a.slice(key.length + 3);
      if (a === `--${key}`) return argv[++i];
      return undefined;
    };
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--out' || a.startsWith('--out=')) opts.out = value('out');
    else if (a === '--base' || a.startsWith('--base=')) opts.base = value('base');
    else if (a === '--workorder' || a.startsWith('--workorder=')) opts.wo = value('workorder');
    else if (a === '--wo' || a.startsWith('--wo=')) opts.wo = value('wo');
    else if (a === '--wav' || a.startsWith('--wav=')) opts.wav = value('wav');
    else opts.positional.push(a);
  }
  return opts;
}

// 未显式给路径时，在常见位置自动发现工单与 WAV。
function discoverInputs() {
  const candidates = [
    process.cwd(),
    join(process.cwd(), 'input'),
    '/workspace',
    '/workspace/input',
  ];
  const woNames = ['workorder.json', 'work-order.json', '工单.json', 'recovery-workorder.json'];
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    for (const name of woNames) {
      const woPath = join(dir, name);
      if (existsSync(woPath)) {
        const wavNames = ['recorder.wav', 'record.wav', 'old-recorder.wav', 'input.wav'];
        for (const wn of wavNames) if (existsSync(join(dir, wn))) return {woPath, wavPath: join(dir, wn)};
        const wavFile = readdirSync(dir).find(n => /\.wav$/i.test(n) && !/delivery|recovered/i.test(n));
        if (wavFile) return {woPath, wavPath: join(dir, wavFile)};
      }
    }
  }
  return null;
}

function loadWorkOrder(path) {
  const text = readFileSync(path, 'utf8').replace(/^﻿/, '');
  return JSON.parse(text);
}

export function runRecoveryCli({workOrderPath, wavPath, outDir, base}) {
  const woPath = resolve(workOrderPath);
  const wavFilePath = resolve(wavPath);
  const wo = loadWorkOrder(woPath);
  const buffer = readFileSync(wavFilePath);
  const wav = readRecorderWav(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));

  const result = solveRecovery(wo, wav);
  const report = recoveryReport(result);

  const out = resolve(outDir ?? join(dirname(wavFilePath), 'recovery-out'));
  mkdirSync(out, {recursive: true});
  const stem = base ?? basename(wavFilePath).replace(/\.wav$/i, '') + '.recovered';

  writeFileSync(join(out, 'recovery-report.json'), JSON.stringify(report, null, 2), 'utf8');

  if (result.verdict !== 'deliver') {
    writeFileSync(join(out, `${stem}.report.json`), JSON.stringify({schema: 'recorder-delivery/1', recovery: report}, null, 2), 'utf8');
    return {ok: false, verdict: result.verdict, result, report, out, files: ['recovery-report.json', `${stem}.report.json`]};
  }

  const calibrated = calibrateRecovered(result, wo);
  writeFileSync(join(out, `${stem}.recovered.wav`), Buffer.from(calibrated.recoveredWav));
  writeFileSync(join(out, `${stem}.delivery.wav`), Buffer.from(calibrated.deliveryWav));
  const full = buildDeliveryReport(result, report, calibrated);
  full.artifacts = {
    recoveredWav: `${stem}.recovered.wav`,
    deliveryWav: `${stem}.delivery.wav`,
    reportJson: `${stem}.report.json`,
  };
  writeFileSync(join(out, `${stem}.report.json`), JSON.stringify(full, null, 2), 'utf8');
  return {
    ok: true, verdict: 'deliver', result, report, calibrated, out,
    files: ['recovery-report.json', `${stem}.recovered.wav`, `${stem}.delivery.wav`, `${stem}.report.json`],
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node tools/recover.js <工单.json> <记录器.wav> [--out DIR] [--base NAME]');
    console.log('      node tools/recover.js --wo 工单.json --wav 记录器.wav [--out DIR]');
    console.log('      不带路径时自动发现 ./workorder.json + ./recorder.wav（或 ./input/、/workspace/）');
    process.exit(0);
  }
  let woPath = args.wo, wavPath = args.wav;
  if (!woPath || !wavPath) {
    const [a, b] = args.positional;
    if (a && b) {
      // 允许位置参数顺序任意：按扩展名识别。
      if (/\.wav$/i.test(a) && /\.json$/i.test(b)) { wavPath = a; woPath = b; }
      else { woPath = woPath ?? a; wavPath = wavPath ?? b; }
    }
  }
  if (!woPath || !wavPath) {
    const found = discoverInputs();
    if (found) { woPath = woPath ?? found.woPath; wavPath = wavPath ?? found.wavPath; }
  }
  if (!woPath || !wavPath) {
    console.error('缺少工单 JSON 或记录器 WAV 路径。用法见 node tools/recover.js --help。');
    process.exit(1);
  }
  try {
    const r = runRecoveryCli({workOrderPath: woPath, wavPath, outDir: args.out, base: args.base});
    console.log(`裁决：${r.verdict}`);
    console.log(r.report.reason);
    if (r.verdict === 'divergence' && r.report.divergence) {
      const d = r.report.divergence;
      console.log(`最早分歧帧 ${d.frame}（${d.seconds.toFixed(6)} 秒）：`);
      for (const c of d.channels) console.log(`  ${c.label}: 可能值 [${c.values.join(', ')}]`);
    }
    if (r.verdict === 'incompatible') console.log(`最早不能延续帧：${r.report.earliestFrame}（${r.report.earliestSeconds.toFixed(6)} 秒）`);
    console.log(`输出目录：${r.out}`);
    for (const f of r.files) console.log(`  写入 ${f}`);
    if (r.ok) {
      const c = r.calibrated.report;
      console.log(`校准：对白 ${c.original.dB.toFixed(2)} dBFS -> 输出 ${c.output.dB.toFixed(2)} dBFS；共同增益 ${c.gain.applied.toFixed(2)} dB${c.gain.limited ? '（受实际成品峰限幅）' : ''}`);
      console.log(`成品峰：${c.peak.dB.toFixed(2)} dBFS @ 帧 ${c.peak.frame} / ${c.peak.channelLabel}（${c.peak.seconds.toFixed(3)} 秒）`);
      process.exit(0);
    }
    process.exit(2);
  } catch (error) {
    console.error(`恢复失败：${error.message}`);
    process.exit(1);
  }
}

// 仅在直接执行时运行 CLI（被检查脚本导入时不触发）。
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) main();
