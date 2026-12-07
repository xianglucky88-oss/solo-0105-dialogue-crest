// 求解 CLI：读取工单+原料 -> 穷尽优化 -> 写末代 PCM16 WAV -> 实际回读 -> 写报告。
//
// 用法：
//   node mastering/bin/solve.js [--order mastering/data/workorder.json]
//                               [--source mastering/data/program.wav]
//                               [--out mastering/out]
// 无可行解时写 rejection.json 并以退出码 3 拒收；其他错误退出码 1。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readPcm16, writePcm16Wav, buildTiers } from '../src/pcm.js';
import { solveOrder, serializeTrace } from '../src/solve.js';
import { rmsOverWindows, dbfsFromCode, wholePeak } from '../src/metrics.js';
import { buildChannelWindows } from '../src/windows.js';
import { evaluateSourceWindows } from '../src/metrics.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

function parseArgs(argv) {
  const args = { order: resolve(root, 'data/workorder.json'), out: resolve(root, 'out') };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--order') args.order = resolve(argv[++i]);
    else if (argv[i] === '--source') args.source = resolve(argv[++i]);
    else if (argv[i] === '--out') args.out = resolve(argv[++i]);
    else positional.push(argv[i]);
  }
  if (positional[0]) args.order = resolve(positional[0]);
  if (positional[1]) args.source = resolve(positional[1]);
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const order = JSON.parse(readFileSync(args.order, 'utf8'));
  const orderDir = dirname(args.order);
  const sourcePath = args.source ?? resolve(orderDir, order.source ?? 'program.wav');
  if (!existsSync(sourcePath)) throw new Error(`原料文件不存在：${sourcePath}`);
  mkdirSync(args.out, { recursive: true });

  const orderBytes = readFileSync(args.order);
  const sourceBytes = readFileSync(sourcePath);
  const orderSha = createHash('sha256').update(orderBytes).digest('hex');
  const sourceSha = createHash('sha256').update(sourceBytes).digest('hex');
  if (order.sourceSha256 && order.sourceSha256 !== sourceSha) {
    throw new Error(`工单钉住的原料 sha256 与实际原料不符：工单=${order.sourceSha256} 实际=${sourceSha}`);
  }

  const audio = readPcm16(sourceBytes);
  const result = solveOrder(order, audio);

  if (!result.feasible) {
    const rejection = {
      schema: 'dialogue-mastering-rejection/1',
      generatedAt: new Date().toISOString(),
      workOrder: { path: args.order, sha256: orderSha, id: order.id ?? null },
      source: { path: sourcePath, sha256: sourceSha },
      ...result.rejection,
      analysis: result.analysis,
      searchStats: result.stats ?? null,
    };
    writeFileSync(resolve(args.out, 'rejection.json'), JSON.stringify(rejection, null, 2) + '\n');
    console.error('无解拒收：', JSON.stringify(result.rejection, null, 2));
    process.exitCode = 3;
    return;
  }

  const { best, stats } = result;
  const finalCodes = best.path[best.path.length - 1].step.codes;
  const wavBuffer = writePcm16Wav({ rate: audio.rate, channels: audio.channels, codes: finalCodes });
  const wavPath = resolve(args.out, 'master.wav');
  writeFileSync(wavPath, wavBuffer);
  const wavSha = createHash('sha256').update(wavBuffer).digest('hex');

  // 实际 PCM16 回读：直接从写出的 WAV 重新解码，而不是复用内存状态。
  const readback = readPcm16(wavBuffer);
  if (readback.rate !== audio.rate || readback.channels !== audio.channels || readback.frames !== audio.frames) {
    throw new Error('回读 WAV 时基/帧尺寸与原料不一致。');
  }
  let codesIdentical = readback.codes.length === finalCodes.length;
  if (codesIdentical) for (let i = 0; i < finalCodes.length; i++) {
    if (readback.codes[i] !== finalCodes[i]) { codesIdentical = false; break; }
  }
  if (!codesIdentical) throw new Error('写出 WAV 回读码与求解终态不一致。');

  // 回读量测：两路在“源有效窗”上的 RMS，以及全片绝对峰。
  const cw = buildChannelWindows(order, readback);
  const analysisRb = evaluateSourceWindows(order, readback, cw);
  const readbackChannels = {};
  for (const req of order.requirements) {
    const windows = analysisRb.validByChannel.get(req.channel);
    const rms = rmsOverWindows(readback.codes, readback.channels, req.channel, windows);
    readbackChannels[req.channel] = {
      label: req.channel === 0 ? 'L' : 'R',
      validWindowCount: windows.length,
      rmsCode: rms,
      rmsDbfs: dbfsFromCode(rms),
      targetCode: req.rmsTargetCode,
      rangeCode: [req.rmsMinCode, req.rmsMaxCode],
      deviationCode: Math.abs(rms - req.rmsTargetCode),
      withinRange: rms >= req.rmsMinCode && rms <= req.rmsMaxCode,
    };
  }
  const rbPeak = wholePeak(readback.codes, readback.channels);
  const readbackPeak = {
    peakCode: rbPeak.peak,
    peakDbfs: dbfsFromCode(rbPeak.peak),
    frame: rbPeak.frame,
    channel: rbPeak.channel,
    channelLabel: rbPeak.channel === 0 ? 'L' : 'R',
    seconds: rbPeak.frame / readback.rate,
  };
  const rbDevSum = order.requirements.reduce((sum, req) => {
    const ch = readbackChannels[req.channel];
    const weight = Number.isFinite(req.weight) ? req.weight : 1;
    return sum + ch.deviationCode * weight;
  }, 0);
  if (Math.abs(rbDevSum - best.devSum) > 1e-9) {
    throw new Error(`回读偏差和 ${rbDevSum} 与求解值 ${best.devSum} 不一致。`);
  }

  const trace = serializeTrace(best.path, audio);
  const report = {
    schema: 'dialogue-mastering-report/1',
    generatedAt: new Date().toISOString(),
    task: order.title ?? null,
    workOrder: { path: args.order, fileName: basename(args.order), sha256: orderSha, id: order.id ?? null },
    source: {
      path: sourcePath, fileName: basename(sourcePath), sha256: sourceSha,
      rate: audio.rate, channels: audio.channels, frames: audio.frames,
      durationSeconds: audio.frames / audio.rate, sampleEncoding: 'PCM16',
    },
    deliverable: {
      wavPath: wavPath, fileName: basename(wavPath), sha256: wavSha,
      rate: readback.rate, channels: readback.channels, frames: readback.frames,
      sampleEncoding: 'PCM16',
      readbackCodesIdenticalToChainState: codesIdentical,
    },
    rules: {
      merge: '同声道区间按 domain/regions.js 现有规则排序并合并相交/相接段',
      window: `按 ${order.window?.stepSeconds ?? 0.1}s 连续块划窗（domain/windows.js 同构）`,
      gate: `指定讲话声道窗 RMS(dB) >= ${order.gate?.floorDb ?? -34}`,
      ratio: `指定声道均方能量 >= ${order.ratio?.multiple ?? 4} * 另一声道均方能量`,
      rounding: order.quantization?.tieRule ?? 'half-step-away-from-zero',
      codeBounds: order.quantization?.codeBounds ?? [-32768, 32767],
      chain: '每代对上代实码整段双路共用同一增益档；逐码最近整数、半档远离零、上下界截平；实码传下一代',
      objective: order.objective ?? { lexicographic: ['totalClipFrames', 'rmsDeviationSumCode'] },
      tieBreak: order.objective?.tieBreak ?? 'lexicographic-tier-index-ascending',
    },
    windowAnalysis: result.analysis,
    search: {
      generations: order.generations.map((g) => ({
        id: g.id,
        ladder: g.ladder,
        tierCount: buildTiers(g.ladder).length,
        peakLimitCode: g.peakLimitCode ?? 32768,
        clipFrameLimit: g.clipFrameLimit ?? null,
        protectionCount: (g.protection ?? []).length,
      })),
      ...stats,
      optimalTieCount: result.optimalTieCount,
      canonicalSequence: best.path.map((r) => ({ generation: r.genId, tierIndex: r.tierIndex, gainDb: r.db })),
    },
    optimizationFrontier: result.frontier,
    solution: {
      sequence: trace,
      totalClipFrames: best.totalClipFrames,
      rmsDeviationSumCode: best.devSum,
      perChannelFinalFromChain: best.finalChannels,
    },
    readback: {
      channels: readbackChannels,
      peak: readbackPeak,
      rmsDeviationSumCode: rbDevSum,
      totalClipFramesReadback: best.totalClipFrames,
    },
    verificationHint: '运行 node mastering/bin/verify.js 可凭原料与工单独立重放并穷举复核。',
  };

  // 回读目标已在构造报告前与求解终态核对一致。
  writeFileSync(resolve(args.out, 'report.json'), JSON.stringify(report, null, 2) + '\n');

  const txt = [
    '末代母带交付读数（由实际 PCM16 WAV 回读）',
    `工单：${order.id ?? args.order}  ${args.order}`,
    `原料：${sourcePath}`,
    `成品：${wavPath}`,
    `格式：PCM16 ${audio.rate} Hz / ${audio.channels} 声道 / ${audio.frames} 帧 (${(audio.frames / audio.rate).toFixed(3)}s)`,
    `档序列：${best.path.map((r) => `${r.genId}=${r.db >= 0 ? '+' : ''}${r.db}dB(档#${r.tierIndex})`).join(' -> ')}`,
    `各代截平帧：${trace.map((t) => `${t.generation} ${t.clipFrames}`).join('；')}；总截平帧数=${best.totalClipFrames}（双路同帧只计一次）`,
    ...[0, 1].map((c) => {
      const ch = readbackChannels[c];
      return `${ch.label} 路有效 RMS：${ch.rmsCode.toFixed(2)} 码 = ${ch.rmsDbfs.toFixed(3)} dBFS（有效窗 ${ch.validWindowCount} 个；区间 [${ch.rangeCode[0]}, ${ch.rangeCode[1]}]；目标 ${ch.targetCode}；偏差 ${ch.deviationCode.toFixed(2)}）`;
    }),
    `全片绝对峰：${readbackPeak.peakCode} 码 = ${readbackPeak.peakDbfs.toFixed(3)} dBFS @ ${readbackPeak.seconds.toFixed(4)}s 帧${readbackPeak.frame} ${readbackPeak.channelLabel}`,
    `目标偏差和：${rbDevSum.toFixed(6)} 码（字典序第二目标；第一目标总截平帧数=${best.totalClipFrames}）`,
    `复核：node mastering/bin/verify.js`,
    '',
  ].join('\n');
  writeFileSync(resolve(args.out, 'readback.txt'), txt);

  console.log('=== 求解完成（字典序最优）===');
  console.log(`档序列：${best.path.map((r) => `${r.genId}:${r.db >= 0 ? '+' : ''}${r.db}dB#${r.tierIndex}`).join(' -> ')}`);
  console.log(`各代截平帧：${trace.map((t) => `${t.generation}=${t.clipFrames}`).join('，')}；总截平帧数=${best.totalClipFrames}`);
  for (const c of [0, 1]) {
    const ch = readbackChannels[c];
    console.log(`${ch.label} 有效窗 ${ch.validWindowCount} 个：回读 RMS=${ch.rmsCode.toFixed(2)} 码 (${ch.rmsDbfs.toFixed(3)} dBFS)，目标 ${ch.targetCode}，偏差 ${ch.deviationCode.toFixed(2)}，区间[${ch.rangeCode[0]},${ch.rangeCode[1]}] ${ch.withinRange ? '满足' : '不满足'}`);
  }
  console.log(`全片回读峰：${readbackPeak.peakCode} 码 (${readbackPeak.peakDbfs.toFixed(3)} dBFS) @${readbackPeak.seconds.toFixed(4)}s ${readbackPeak.channelLabel}`);
  console.log(`偏差和=${best.devSum.toFixed(6)}；序列空间=${stats.sequenceSpace}，约束合法叶=${stats.leavesReached}，RMS 可行叶=${stats.feasibleLeaves}，最小截平候选=${result.frontier.clipOptimalCount}，精确最优并列=${result.optimalTieCount}，耗时=${stats.elapsedMs}ms`);
  for (const c of result.frontier.clipOptimal) {
    console.log(`  截平最优候选 [${c.sequenceTierIndices.join(',')}] ${c.gainsDb.map((d) => `${d >= 0 ? '+' : ''}${d}dB`).join('→')} clips=${c.totalClipFrames} dev=${c.rmsDeviationSumCode.toFixed(2)} rmsL=${c.rmsCode[0].toFixed(0)} rmsR=${c.rmsCode[1].toFixed(0)}`);
  }
  console.log(`产物：${wavPath}`);
  console.log(`报告：${resolve(args.out, 'report.json')}`);
}

try {
  main();
} catch (err) {
  console.error('求解失败：', err?.stack ?? err);
  process.exit(1);
}