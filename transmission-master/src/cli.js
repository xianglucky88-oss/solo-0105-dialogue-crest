#!/usr/bin/env node
import { mkdir, writeFile, rename, access, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMonoPcm16Wav, writeMonoPcm16Wav } from './wav.js';
import { loadWorkOrderFile } from './load-order.js';
import { solveTransmissionMaster, NoFeasibleMasterError } from './engine.js';
import { comparatorHtml } from './monitor-page.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const options = { positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${arg} 缺少值。`);
      return argv[++i];
    };
    if (arg === '--source' || arg === '-s') options.source = next();
    else if (arg === '--order' || arg === '-o') options.order = next();
    else if (arg === '--outdir' || arg === '-d') options.outdir = next();
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--source=')) options.source = arg.slice('--source='.length);
    else if (arg.startsWith('--order=')) options.order = arg.slice('--order='.length);
    else if (arg.startsWith('--outdir=')) options.outdir = arg.slice('--outdir='.length);
    else options.positional.push(arg);
  }
  if (options.positional[0] && !options.source) options.source = options.positional[0];
  if (options.positional[1] && !options.order) options.order = options.positional[1];
  if (options.positional[2] && !options.outdir) options.outdir = options.positional[2];
  return options;
}

const SOURCE_NAMES = ['source.wav', 'input.wav', 'program.wav', 'mono-pcm16.wav', 'mono.wav', '节目.wav', '源.wav'];
const ORDER_NAMES = ['work-order.json', 'work_order.json', 'workorder.json', 'order.json', 'ticket.json', '工单.json', '工单档.json'];
const SEARCH_ROOTS = [process.cwd(), '/workspace', '/workspace/input', '/workspace/data'];

async function firstExisting(names, roots) {
  for (const root of roots) {
    for (const name of names) {
      const candidate = path.resolve(root, name);
      try {
        await access(candidate);
        return candidate;
      } catch { /* try next */ }
    }
  }
  return null;
}

async function atomicWrite(file, data) {
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  await writeFile(temporary, data);
  await rename(temporary, file);
}

function printHelp() {
  console.log(`
单声道 PCM16 静噪发送母带求解器

用法:
  node src/cli.js [源 WAV] [工单 JSON] [输出目录]
  node src/cli.js --source source.wav --order work-order.json --outdir out

若省略路径，会在当前目录、/workspace、/workspace/input、/workspace/data 中
按常见文件名自动查找 source.wav 与 work-order.json。

成功后写入:
  master.wav          实发单声道 PCM16 母带（含唯一 +P/-P 引导对）
  received.wav        帧级接收机仿真实收（引导码静音、门控/补回后）
  report.json         选中方案、全部候选排序与逐项校验
  monitor.html        同帧切听实发/实收页面

无解时不覆盖已有 master.wav/report.json，诊断写入 last-no-solution.json。
`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const orderPath = options.order ?? await firstExisting(ORDER_NAMES, SEARCH_ROOTS);
  const outdir = path.resolve(options.outdir ?? process.env.TRANSMISSION_OUTDIR ?? './transmission-output');

  // A ticket may carry its own source path; read that hint before source auto-discovery.
  let ticketSourcePath = null;
  if (orderPath && existsSync(orderPath)) {
    try {
      const ticket = JSON.parse(await readFile(orderPath, 'utf8'));
      ticketSourcePath = ticket.source ?? ticket.sourcePath ?? ticket.source_path
        ?? ticket.source_wav ?? ticket.input ?? ticket.inputPath ?? ticket.input_path
        ?? ticket.input_wav ?? ticket.wav ?? null;
    } catch {
      // The later work-order loader reports JSON parse errors with context.
    }
  }

  const sourcePath = options.source ?? ticketSourcePath ?? await firstExisting(SOURCE_NAMES, SEARCH_ROOTS);

  if (!sourcePath || !existsSync(sourcePath)) {
    throw new Error('未找到源 WAV。请用 --source 指定单声道 PCM16 WAV，或把 source.wav 放在 /workspace。');
  }
  if (!orderPath || !existsSync(orderPath)) {
    throw new Error('未找到工单 JSON。请用 --order 指定工单，或把 work-order.json 放在 /workspace。');
  }

  const sourceBytes = await readFile(sourcePath);
  const source = readMonoPcm16Wav(sourceBytes);
  const order = await loadWorkOrderFile(orderPath, source);
  const result = solveTransmissionMaster(source, order);

  await mkdir(outdir, { recursive: true });
  const masterPath = path.join(outdir, 'master.wav');
  const receivedPath = path.join(outdir, 'received.wav');
  const reportPath = path.join(outdir, 'report.json');
  const monitorPath = path.join(outdir, 'monitor.html');

  // All artifacts are produced in memory first; only then replace prior outputs atomically.
  const masterWav = writeMonoPcm16Wav(result.master, source.rate);
  const receivedWav = writeMonoPcm16Wav(result.received, source.rate);
  const reportText = `${JSON.stringify(result.report, null, 2)}\n`;
  const monitor = comparatorHtml({ rate: source.rate, frames: source.frames });

  await atomicWrite(masterPath, masterWav);
  await atomicWrite(receivedPath, receivedWav);
  await atomicWrite(reportPath, reportText);
  await atomicWrite(monitorPath, monitor);

  const s = result.report.selection;
  console.log([
    '发送母带已生成：',
    `  源: ${sourcePath}`,
    `  工单: ${orderPath}`,
    `  输出目录: ${outdir}`,
    `  增益: ${s.gainTier.id} = ${s.gainTier.db.toFixed(4)} dB ×${s.gainTier.linear.toFixed(8)}`,
    `  引导对: ${s.leaderPairCount === 0 ? '无' : `起点帧 ${s.leaderStart} [${s.leaderPair[0]}, ${s.leaderPair[1]}]`}`,
    `  实发峰: ${s.actualPeak.peakAbs} 码 @ 帧 ${s.actualPeak.peakFrame} (${s.actualPeak.peakDbfs.toFixed(3)} dBFS)`,
    `  送审RMS误差: ${s.objective.error.toFixed(9)} (${s.objective.metric})`,
    `  候选: ${s.feasibleCandidates}/${s.evaluatedCandidates} 可行`,
  ].join('\n'));
}

main().catch(async (error) => {
  if (error instanceof NoFeasibleMasterError) {
    console.error(`求解失败：${error.message}`);
    const outdir = path.resolve(process.argv[process.argv.indexOf('--outdir') + 1] ?? process.env.TRANSMISSION_OUTDIR ?? './transmission-output');
    try {
      await mkdir(outdir, { recursive: true });
      await writeFile(path.join(outdir, 'last-no-solution.json'), `${JSON.stringify({ message: error.message, diagnostics: error.diagnostics }, null, 2)}\n`);
      console.error(`诊断已写入 ${path.join(outdir, 'last-no-solution.json')}；上次成功产物保持不变。`);
    } catch (writeError) {
      console.error('无法写入诊断：', writeError.message);
    }
    process.exitCode = 1;
    return;
  }
  console.error(process.env.TRANSMISSION_DEBUG ? (error?.stack ?? error) : error.message || String(error));
  process.exitCode = 1;
});
