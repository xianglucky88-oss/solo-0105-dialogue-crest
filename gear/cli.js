#!/usr/bin/env node
// 工单换档校准命令行：
//   node gear/cli.js --order 工单.json --wav 原录.wav \
//       [--out 交付.wav] [--report 报告.json] [--audition 试听.wav]
//
// 退出码：0 已交付；2 已完成裁决但停交（报告仍写出，含未证源帧）；1 用法/数据错误。

import {readFile, writeFile, mkdir} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {decode} from '../domain/decode.js';
import {readOrderJson, WorkOrderError} from './order.js';
import {processWorkOrder} from './process.js';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--order' || token === '--wav' || token === '--out' || token === '--report' || token === '--audition') {
      args[token.slice(2)] = argv[++i];
    } else if (token.startsWith('--')) {
      throw new Error(`未知参数：${token}`);
    } else {
      args._.push(token);
    }
  }
  return args;
}

function summarize(result) {
  const r = result.report;
  const lines = [];
  lines.push(`录音 ${r.audio.rate} Hz / ${r.audio.frames} 帧 / ${r.audio.channels} 声道 / ${r.audio.durationSec.toFixed(3)} s`);
  lines.push(`参考窗：有效物证 ${r.evidence.validWindows}，排除 ${r.evidence.excludedWindows}；绝对锚：${r.evidence.absoluteAnchorPresent ? '有' : '无'}`);
  for (const g of r.gears) {
    lines.push(g.proven
      ? `  档 ${g.gear}: 倍率唯一 ${g.multiplier}（分量 ${g.componentId}）`
      : `  档 ${g.gear}: 未证（${g.reason}${g.possibleMultipliers?.length ? `；可取 ${g.possibleMultipliers.join(', ')}` : ''}）`);
  }
  if (r.delivery.possible) {
    const g = r.delivery.dialogue.gain;
    lines.push(`对白 RMS ${r.delivery.dialogue.pooledDb?.toFixed(2)} dB -> 共同增益 ${g.appliedGainDb.toFixed(2)} dB（scale ${g.scale.toFixed(6)}${g.limited ? '，受整段恢复峰限制' : ''}）`);
    lines.push(`成品峰 ${r.delivery.output.peak.dB.toFixed(2)} dBFS @ 声道${r.delivery.output.peak.channel} 帧${r.delivery.output.peak.frame}（${r.delivery.output.peak.seconds.toFixed(3)} s）；输出对白 ${r.delivery.output.dialogueDb?.toFixed(2)} dB`);
    lines.push('结论：校准通过，已写出交付 PCM16。');
  } else {
    lines.push(`结论：停交（${r.delivery.stopReason}）。`);
    for (const b of r.delivery.blockedRanges) {
      lines.push(`  未证源帧：声道${b.channel} 帧 [${b.start}, ${b.end}) = ${b.startSec.toFixed(3)}–${b.endSec.toFixed(3)} s，${b.frames} 帧，档位 ${b.gears.join('/') || '无登记'}，原因 ${b.reasons.join('|')}`);
    }
    if (r.delivery.stopReason === 'no-valid-dialogue') {
      lines.push(`  对白窗采纳 ${r.delivery.dialogue.accepted}，门限以下 ${r.delivery.dialogue.rejectedLowEnergy}，跨未证档排除 ${r.delivery.dialogue.excludedCrossingUnproven}。`);
    }
  }
  for (const note of r.notes) lines.push(`· ${note}`);
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`参数错误：${error.message}`);
    console.error('用法：node gear/cli.js --order <工单.json> --wav <原录.wav> [--out <交付.wav>] [--report <报告.json>] [--audition <试听.wav>]');
    console.error('也支持位置参数：node gear/cli.js <工单.json> <原录.wav>');
    return 1;
  }
  const orderArg = args.order ?? args._[0];
  const wavArg = args.wav ?? args._[1];
  if (!orderArg) {
    console.error('必须提供工单 JSON：--order <工单.json> 或第一个位置参数。');
    return 1;
  }

  try {
    const orderPath = resolve(orderArg);
    const orderDir = dirname(orderPath);
    const rawOrder = readOrderJson(await readFile(orderPath, 'utf8'));
    let wavPath;
    if (wavArg) wavPath = resolve(wavArg);
    else if (rawOrder.wav || rawOrder.source || rawOrder.audioWav) {
      const embedded = rawOrder.wav ?? rawOrder.source ?? rawOrder.audioWav;
      wavPath = resolve(orderDir, embedded);
    } else {
      console.error('必须提供原录 WAV：--wav <原录.wav>、第二个位置参数，或在工单中写 "wav" 字段。');
      return 1;
    }
    const wavBytes = await readFile(wavPath);
    const wavBuffer = wavBytes.buffer.slice(wavBytes.byteOffset, wavBytes.byteOffset + wavBytes.byteLength);
    const audio = decode(wavBuffer);
    const result = processWorkOrder(rawOrder, audio);
    const reportPath = args.report ? resolve(args.report) : resolve(orderDir, 'gear-report.json');

    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, JSON.stringify(result.report, null, 2) + '\n', 'utf8');

    console.log(summarize(result));

    if (result.deliverable) {
      const outPath = resolve(args.out ?? resolve(dirname(wavPath), 'delivered.pcm16.wav'));
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, Buffer.from(result.wav));
      console.log(`交付 WAV：${outPath}`);
    } else if (args.out) {
      console.log(`停交：不写出交付 WAV（${resolve(args.out)} 未创建）。`);
    } else {
      console.log('停交：未指定 --out，不写出交付 WAV；请按报告中的源帧处理未证档位。');
    }

    if (args.audition) {
      const auditionPath = resolve(args.audition);
      await mkdir(dirname(auditionPath), { recursive: true });
      await writeFile(auditionPath, Buffer.from(result.auditionWav));
      console.log(`档位恢复试听 WAV：${auditionPath}`);
    } else if (!result.deliverable) {
      const auditionPath = resolve(dirname(reportPath), 'gear-audition.wav');
      await writeFile(auditionPath, Buffer.from(result.auditionWav));
      console.log(`档位恢复试听 WAV：${auditionPath}（原录亦仍可直接试听：${wavPath}）`);
    }
    console.log(`报告 JSON：${reportPath}`);
    return result.deliverable ? 0 : 2;
  } catch (error) {
    if (error instanceof WorkOrderError || error instanceof Error) {
      console.error(`工单校准失败：${error.message}`);
    } else {
      console.error(error);
    }
    return 1;
  }
}

// 仅在直接执行时运行（被测试 import 时不触发）。
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(code => process.exit(code));
}
