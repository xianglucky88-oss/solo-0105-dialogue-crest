#!/usr/bin/env node
// 生成一个可直接试听/复跑的迁移示例：examples/migration/。
// 旧片与剪辑版均为脚本合成的 PCM16 立体声 16 kHz WAV，工单含 4 句、每句多个候选。

import {writeFileSync, mkdirSync} from 'node:fs';
import {resolve, dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildMainFixture} from '../domain/migrate-fixture.js';
import {writePcm16} from '../domain/migrate-wav.js';
import {runMigration} from '../domain/migration.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'examples', 'migration');
mkdirSync(outDir, {recursive: true});

const fixture = buildMainFixture();
writeFileSync(join(outDir, 'old-program.wav'), Buffer.from(writePcm16(fixture.oldAudio)));
writeFileSync(join(outDir, 'edited-cut.wav'), Buffer.from(writePcm16(fixture.filmAudio)));

const order = {
  ...fixture.order,
  old: 'old-program.wav',
  film: 'edited-cut.wav',
  note: '示例工单：candidates 为新片候选首帧（帧坐标）；multiplier 为时长倍率；gain 为各声道共同正增益；tolerance 为满幅归一化 MSE 容限；resolution 为分辨差 ε。',
};
writeFileSync(join(outDir, 'work-order.json'), JSON.stringify(order, null, 2));

writeFileSync(join(outDir, 'decisions.example.json'), JSON.stringify({
  decisions: [
    {id: 'S1', action: 'confirm', frame: 4000, multiplier: 1},
    {id: 'S2', action: 'skip'},
  ],
}, null, 2));

const result = runMigration({oldAudio: fixture.oldAudio, filmAudio: fixture.filmAudio, order});
if (!result.delivered) throw new Error('示例夹具应产生已确定取样，不应停交。');
writeFileSync(join(outDir, 'migrated.wav'), Buffer.from(result.wav));
writeFileSync(join(outDir, 'migration-report.json'), JSON.stringify(result.report, null, 2));
writeFileSync(join(outDir, 'resolved-decisions.json'), JSON.stringify({
  decisions: [
    ...result.report.delivery.confirmed.map((item) => ({
      id: item.id, action: 'confirm', frame: item.frame, multiplier: item.multiplier, source: item.source,
    })),
    ...result.report.optimization.skipped.map((id) => ({id, action: 'skip'})),
  ],
}, null, 2));

const opt = result.report.optimization;
console.log(`示例已生成于 ${outDir}`);
console.log(`自动迁移句：${opt.auto.join(', ')}；最大句数 ${opt.maxMoved}；最优总声差 ${opt.optimalTotalDistance.toExponential(3)}`);
console.log('复跑：node tools/migrate.js --order examples/migration/work-order.json --out examples/migration/run');
