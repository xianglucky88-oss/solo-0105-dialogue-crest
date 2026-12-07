// 诊断：按工单规则打印分区合并、逐窗过门/倍数裁决、分路有效 RMS 与全片峰。
// 用法：node mastering/bin/inspect.js [workorder.json] [source.wav]
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { readPcm16 } from '../src/pcm.js';
import { buildChannelWindows } from '../src/windows.js';
import { evaluateSourceWindows, rmsOverWindows, wholePeak, maxAbsInFrameRange, dbfsFromCode } from '../src/metrics.js';

const here = dirname(fileURLToPath(import.meta.url));
const orderPath = resolve(process.argv[2] ?? resolve(here, '../data/workorder.json'));
const order = JSON.parse(readFileSync(orderPath, 'utf8'));
const sourcePath = resolve(process.argv[3] ?? resolve(dirname(orderPath), order.source ?? 'program.wav'));
const audio = readPcm16(readFileSync(sourcePath));
console.log(`源：${sourcePath}`);
console.log(`WAV：rate=${audio.rate} ch=${audio.channels} frames=${audio.frames} (${audio.frames / audio.rate}s)`);

const cw = buildChannelWindows(order, audio);
const analysis = evaluateSourceWindows(order, audio, cw);
const label = (c) => c === 0 ? 'L' : 'R';

for (const c of [0, 1]) {
  console.log(`\n== 声道 ${label(c)} 的工单合并段 ==`);
  for (const r of cw.get(c).regions) {
    console.log(`  ${r.id}: ${(r.start / audio.rate).toFixed(3)}–${(r.end / audio.rate).toFixed(3)}s 帧[${r.start},${r.end})`);
  }
  console.log(`-- 窗明细（floor=${analysis.floorDb}dB ratio>=${analysis.multiple}）--`);
  for (const w of analysis.records.get(c)) {
    const mark = w.valid ? '有效' : '落选';
    console.log(
      `  ${label(c)} ${(w.start / audio.rate).toFixed(2).padStart(5)}-${(w.end / audio.rate).toFixed(2).padStart(5)} ` +
      `dB=${w.db.toFixed(6).padStart(9)} rmsCode=${String(Math.round(w.rmsCode)).padStart(6)} ` +
      `otherDb=${w.otherDb.toFixed(3).padStart(8)} ratio=${Number.isFinite(w.ratio) ? w.ratio.toFixed(1).padStart(7) : '    Inf'} ` +
      `gate=${w.gatePass ? 1 : 0} mult=${w.ratioPass ? 1 : 0} ${mark} ${w.rejectReasons.join('+')}`
    );
  }
  const valid = analysis.validByChannel.get(c);
  const rms = rmsOverWindows(audio.codes, audio.channels, c, valid);
  let wpeak = 0;
  for (const w of valid) wpeak = Math.max(wpeak, maxAbsInFrameRange(audio.codes, audio.channels, c, w.start, w.end).max);
  console.log(`  >> ${label(c)} 有效窗 ${valid.length} 个，有效帧 ${valid.reduce((s, w) => s + w.end - w.start, 0)}，` +
    `源有效 RMS=${rms?.toFixed(2)} 码 (${dbfsFromCode(rms).toFixed(3)} dBFS)，有效窗内峰=${wpeak} (${dbfsFromCode(wpeak).toFixed(2)} dBFS)`);
}

const peak = wholePeak(audio.codes, audio.channels);
console.log(`\n全片绝对峰：${peak.peak} 码 = ${dbfsFromCode(peak.peak).toFixed(3)} dBFS ` +
  `@ ${(peak.frame / audio.rate).toFixed(4)}s 帧${peak.frame} 声道${label(peak.channel)}`);

for (const g of order.generations ?? []) {
  for (const p of g.protection ?? []) {
    const s = Math.round(p.startSeconds * audio.rate), e = Math.round(p.endSeconds * audio.rate);
    const h = maxAbsInFrameRange(audio.codes, audio.channels, p.channel, s, e);
    console.log(`保护窗(源) ${g.id}/${p.id ?? ''} ${label(p.channel)} ${p.startSeconds}-${p.endSeconds}s: ` +
      `max=${h.max} @${(h.frame / audio.rate).toFixed(3)}s，工单要求 >=${p.minAbsCode}`);
  }
}
