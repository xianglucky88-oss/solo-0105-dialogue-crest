#!/usr/bin/env node
// 对白迁移命令行：读取工单 JSON + 旧片/剪辑版 PCM16 WAV，执行裁决与交付。
//
// 用法：
//   node tools/migrate.js --order work-order.json [--old old.wav] [--film edited.wav]
//                         [--decisions decisions.json] [--out migration-out]
//
// 工单中 old/film 路径相对于工单文件所在目录解析。
// 有已确定取样时写出 migrated.wav 与 migration-report.json；
// 无已确定取样时停交（不写 WAV），报告仍写入，退出码 2。

import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {resolve, dirname, join, isAbsolute} from 'node:path';
import {runMigration, readPcm16} from '../domain/migration.js';

function parseArgs(argv) {
  const args = {_: []};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const name = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[name] = true;
      } else {
        args[name] = next;
        i++;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function resolvePath(baseDir, value) {
  if (!value) return null;
  return isAbsolute(value) ? value : resolve(baseDir, value);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const orderArgument = args.order ?? args['work-order'] ?? args._[0];
  if (!orderArgument) {
    console.error('用法：node tools/migrate.js <工单.json> 或 --order <工单.json> [--old <旧片.wav>] [--film <剪辑版.wav>] [--decisions <决定.json>] [--out <目录>]');
    process.exit(1);
  }
  const orderPath = resolve(orderArgument);
  const orderDir = dirname(orderPath);
  const order = JSON.parse(readFileSync(orderPath, 'utf8'));

  const oldPath = resolvePath(process.cwd(), args.old)
    ?? resolvePath(orderDir, order.old ?? order.oldWav ?? order.oldFile ?? order.source);
  const filmPath = resolvePath(process.cwd(), args.film)
    ?? resolvePath(orderDir, order.film ?? order.new ?? order.edited ?? order.filmWav ?? order.target);
  if (!oldPath || !filmPath) {
    throw new Error('工单必须给出旧片与剪辑版 WAV 路径（或用 --old/--film 指定）。');
  }
  const oldAudio = readPcm16(readFileSync(oldPath));
  const filmAudio = readPcm16(readFileSync(filmPath));

  let decisions;
  if (args.decisions) {
    decisions = JSON.parse(readFileSync(resolve(args.decisions), 'utf8'));
  } else if (order.decisions) {
    decisions = order.decisions;
  }

  const outDir = resolve(args.out ?? join(orderDir, 'migration-out'));
  mkdirSync(outDir, {recursive: true});
  const wavName = 'migrated.wav';

  const result = runMigration({oldAudio, filmAudio, order, decisions, wavName});
  const reportPath = join(outDir, 'migration-report.json');
  writeFileSync(reportPath, JSON.stringify(result.report, null, 2), 'utf8');

  const appliedDecisions = [
    ...result.report.delivery?.confirmed?.map((item) => ({id: item.id, action: 'confirm', frame: item.frame, multiplier: item.multiplier, source: item.source})) ?? [],
    ...result.report.optimization.skipped.map((id) => ({id, action: 'skip'})),
  ];
  writeFileSync(join(outDir, 'resolved-decisions.json'), JSON.stringify({decisions: appliedDecisions}, null, 2), 'utf8');

  const opt = result.report.optimization;
  console.log(`旧片 ${oldAudio.rate}Hz/${oldAudio.count}ch/${oldAudio.frames} 帧；新片 ${filmAudio.rate}Hz/${filmAudio.count}ch/${filmAudio.frames} 帧`);
  console.log(`最大搬成句数 ${opt.maxMoved}；最优总声差 ${opt.optimalTotalDistance.toExponential(6)}；分辨差带 ${opt.resolutionBand.toExponential(6)}`);
  console.log(`自动迁移：${opt.auto.length ? opt.auto.join(', ') : '（无）'}`);
  console.log(`人工跳过：${opt.skipped.length ? opt.skipped.join(', ') : '（无）'}`);
  console.log(`待人工决定：${opt.undecided.length ? opt.undecided.join(', ') : '（无）'}`);

  if (!result.delivered) {
    console.log(`停交：${result.report.delivery.reason} 报告：${reportPath}`);
    process.exit(2);
  }
  writeFileSync(join(outDir, wavName), Buffer.from(result.wav));
  console.log(`已交付 ${result.report.delivery.confirmed.length} 句 -> ${join(outDir, wavName)}`);
  console.log(`报告 -> ${reportPath}`);
}

try {
  main();
} catch (error) {
  console.error(`迁移失败：${error.message}`);
  process.exit(1);
}
