// 旧记录器恢复面板：读取工单 JSON 与记录器 WAV，在浏览器内跑全局约束恢复，
// 一致时接续对白校准，试听/下载/报告全部使用同一份实际成品字节。

import {solveRecovery, readRecorderWav, recoveryReport} from '../domain/recover.js';
import {calibrateRecovered, buildDeliveryReport} from '../domain/recover-calibrate.js';
import {element, definitionList} from './elements.js';
import {setSource, clearSource} from './listen.js';
import {save, saveJson} from './save.js';
import {handle, show} from './notice.js';

const $ = id => document.getElementById(id);

function renderRecoveryVerdict(node, result, report) {
  node.replaceChildren();
  const head = element('h3', {deliver: '✅ 裁决：样流一致，准予交件', divergence: '⛔ 裁决：坏段外存在分歧，停交', incompatible: '⛔ 裁决：无相容解释，停交'}[result.verdict], 'rec-verdict rec-' + result.verdict);
  node.append(head, element('p', result.reason));

  const rows = [
    ['样率 / 帧数 / 声道', `${result.rate} Hz · ${result.frames} 帧 · ${result.channels} 路（声道序保持）`],
    ['高低档阈值', `${result.threshold}（前帧双路最大绝对原码 ≥ 阈值为高，等于算高）`],
    ['初始峰档', `m[-1]=${result.initialPeak ?? 0} → 第 0 帧${result.initialTier === 1 ? '高' : '低'}档`],
    ['坏段', result.badRanges.length ? result.badRanges.map(b => `帧 ${b.start}–${b.end}（${b.startSeconds.toFixed(3)}–${b.endSeconds.toFixed(3)} 秒）`).join('；') : '无'],
  ];
  if (result.earliestFrame !== null) rows.push(['最早帧', `帧 ${result.earliestFrame}（${result.earliestSeconds.toFixed(6)} 秒）`]);
  node.append(definitionList(rows));

  // 各段码表选择（全局一致性筛选后的可行表）。
  const segList = element('dl');
  for (const s of result.segments) {
    segList.append(element('dt', `段 ${s.id}${s.bad ? '（坏段）' : ''}`));
    segList.append(element('dd', s.bad
      ? `坏段 [${s.start}, ${s.end})，允许静音，仍参与档位状态推断，原位写零`
      : `候选表 ${s.candidateTableIds.join('、') || '—'}；相容表 ${s.viableTableIds.join('、') || '—'}`));
  }
  node.append(segList);

  if (result.verdict === 'divergence' && result.divergence) {
    const d = result.divergence;
    const box = element('div', null, 'rec-divergence');
    box.append(element('strong', `最早分歧：帧 ${d.frame}（${d.seconds.toFixed(6)} 秒）`));
    for (const c of d.channels) {
      box.append(element('p', `${c.label}可能值：${c.values.length ? c.values.join(', ') : '（无候选）'}`));
    }
    node.append(box);
  }
  return report;
}

function renderCalibration(node, cal) {
  const c = cal.report;
  const block = element('div', null, 'rec-calibration');
  block.append(element('h3', '对白校准（坏帧覆盖与掩码能量）'));
  block.append(definitionList([
    ['对白电平', `${c.original.dB.toFixed(2)} dBFS（有效窗 ${c.original.accepted}）`],
    ['输出对白', `${c.output.dB.toFixed(2)} dBFS（按实际成品回算）`],
    ['共同增益', `${c.gain.applied.toFixed(2)} dB（scale ${c.gain.scale.toFixed(5)}）${c.gain.limited ? '，受整片实际 PCM 峰限制' : ''}`],
    ['成品样本峰', `${c.peak.dB.toFixed(2)} dBFS · 帧 ${c.peak.frame} · ${c.peak.channelLabel} · ${c.peak.seconds.toFixed(3)} 秒`],
    ['测量窗', `共 ${c.gate.totalWindows}；有效 ${c.gate.acceptedWindows}；覆盖不足 ${c.gate.coverageRejectedWindows}；能量不足 ${c.gate.energyRejectedWindows}`],
    ['覆盖比例门限', `${(c.timeline.minCoverage * 100).toFixed(0)}%（窗长 ${c.timeline.windowSeconds * 1000} ms）`],
  ]));
  node.append(block);
}

export function initRecovery() {
  const woInput = $('rec-wo'), wavInput = $('rec-wav-file'), run = $('rec-run');
  const notice = $('rec-notice'), report = $('rec-report');
  const before = $('rec-before'), after = $('rec-after');
  const dlWav = $('rec-download'), dlRecovered = $('rec-download-recovered'), dlJson = $('rec-download-json');
  let payload = null;

  const reset = () => {
    payload = null;
    report.replaceChildren();
    for (const btn of [dlWav, dlRecovered, dlJson]) btn.disabled = true;
    clearSource(before); clearSource(after);
  };

  run.onclick = handle(notice, async () => {
    if (!woInput.files[0] || !wavInput.files[0]) throw new Error('请先选择工单 JSON 与记录器 WAV。');
    const wo = JSON.parse(await woInput.files[0].text());
    const wavBuffer = await wavInput.files[0].arrayBuffer();
    const wav = readRecorderWav(wavBuffer);
    const result = solveRecovery(wo, wav);
    const recovery = recoveryReport(result);
    renderRecoveryVerdict(report, result, recovery);

    dlJson.disabled = false;
    if (result.verdict !== 'deliver') {
      payload = {kind: 'report-only', report: {schema: 'recorder-delivery/1', recovery}};
      dlWav.disabled = dlRecovered.disabled = true;
      show(notice, result.reason, true);
      return;
    }

    const cal = calibrateRecovered(result, wo);
    renderCalibration(report, cal);
    setSource(before, cal.recoveredWav);
    setSource(after, cal.deliveryWav);
    const full = buildDeliveryReport(result, recovery, cal);
    full.artifacts = {recoveredWav: 'recorder.recovered.wav', deliveryWav: 'recorder.delivery.wav', reportJson: 'recorder.report.json'};
    payload = {kind: 'deliver', deliveryWav: cal.deliveryWav, recoveredWav: cal.recoveredWav, report: full};
    dlWav.disabled = dlRecovered.disabled = dlJson.disabled = false;
    show(notice, '恢复一致并已完成对白校准；试听与下载均取实际成品。');
  });

  dlWav.onclick = () => { if (payload?.kind === 'deliver') save(new Blob([payload.deliveryWav], {type: 'audio/wav'}), '旧记录器-交件成品.wav'); };
  dlRecovered.onclick = () => { if (payload?.kind === 'deliver') save(new Blob([payload.recoveredWav], {type: 'audio/wav'}), '旧记录器-恢复PCM.wav'); };
  dlJson.onclick = () => { if (payload) saveJson(payload.report, payload.kind === 'deliver' ? '旧记录器-交件报告.json' : '旧记录器-恢复裁决.json'); };

  // 输入变更时清空旧结果。
  woInput.onchange = wavInput.onchange = reset;
}
