// 工单换档校准报告的 DOM 渲染（纯展示；数据来自 gear/process.js 的 report）。
import {element} from './elements.js';

const db = value => (value == null || !Number.isFinite(value)) ? '—' : `${value.toFixed(2)} dB`;
const sec = frame => (frame == null ? '—' : `${(frame / 16000).toFixed(3)} s`);

function table(columns, rows, className = '') {
  const wrap = element('table', null, `gear-table ${className}`);
  const head = element('thead');
  const headRow = element('tr');
  for (const col of columns) headRow.append(element('th', col.label));
  head.append(headRow);
  const body = element('tbody');
  for (const row of rows) {
    const tr = element('tr');
    for (const col of columns) {
      const value = typeof col.value === 'function' ? col.value(row) : row[col.key];
      const td = element('td', value == null ? '—' : String(value));
      if (col.className) td.className = typeof col.className === 'function' ? col.className(row) : col.className;
      tr.append(td);
    }
    body.append(tr);
  }
  wrap.append(head, body);
  return wrap;
}

function section(title, node) {
  const box = element('details', null, 'gear-section');
  box.open = true;
  box.append(element('summary', title));
  box.append(node);
  return box;
}

export function gearReading(host, result) {
  const r = result.report;
  host.replaceChildren();

  const verdict = element('p',
    r.delivery.possible
      ? '【交付】全部出件源帧均属于倍率唯一的已证档，已按原帧序与声道写出 PCM16。'
      : `【停交】${stopText(r)}；原录仍可在上方播放器试听。`,
    `gear-verdict ${r.delivery.possible ? 'ok' : 'stop'}`);
  host.append(verdict);

  const gain = r.delivery.dialogue.gain;
  const summaryRows = [
    ['工单 schema', r.workOrderSchema],
    ['录音', `${r.audio.rate} Hz · ${r.audio.frames} 帧 · ${r.audio.channels} 声道 · ${r.audio.durationSec.toFixed(3)} s`],
    ['倍率表', r.parameters.multipliers.join(' / ')],
    ['容差', `标称 ${r.parameters.tolerances.nominalDb} dB · 同组 ${r.parameters.tolerances.groupDb} dB · RMS 精度 ${r.parameters.rmsPrecision} 位`],
    ['绝对锚', r.evidence.absoluteAnchorPresent ? '存在有效绝对标称锚' : '无有效绝对锚'],
    ['参考窗', `有效物证 ${r.evidence.validWindows} · 排除 ${r.evidence.excludedWindows}`],
    ['对白窗', `采纳 ${r.delivery.dialogue.accepted} · 门限以下 ${r.delivery.dialogue.rejectedLowEnergy} · 跨未证档排除 ${r.delivery.dialogue.excludedCrossingUnproven}；合池 ${db(r.delivery.dialogue.pooledDb)}（门限 ${r.delivery.gateDb} dB，目标 ${r.delivery.targetDb} dB）`],
  ];
  if (gain) {
    summaryRows.push(['共同节目增益', `${gain.appliedGainDb.toFixed(2)} dB（scale ${gain.scale.toFixed(6)}）${gain.limited ? '；受恢复后整段双路峰限制' : '；目标可达'}`]);
    summaryRows.push(['恢复后整段峰', `${db(gain.peakRestored.dB)} · 声道${gain.peakRestored.channel} · 帧 ${gain.peakRestored.frame}（${gain.peakRestored.seconds.toFixed(3)} s）`]);
  }
  if (r.delivery.output) {
    summaryRows.push(['成品样本峰', `${db(r.delivery.output.peak.dB)} · 声道${r.delivery.output.peak.channel} · 帧 ${r.delivery.output.peak.frame}（${r.delivery.output.peak.seconds.toFixed(3)} s）`]);
    summaryRows.push(['成品对白 RMS', db(r.delivery.output.dialogueDb)]);
  }
  if (!r.delivery.possible) {
    summaryRows.push(['停交原因', r.delivery.stopReason ?? '未知']);
    summaryRows.push(['未证源帧', `${r.delivery.blockedRanges.length} 段 / ${r.delivery.blockedFrameCount} 帧`]);
  }
  const dl = element('dl', null, 'gear-summary');
  for (const [k, v] of summaryRows) { dl.append(element('dt', k), element('dd', String(v))); }
  host.append(dl);

  if (r.delivery.blockedRanges.length) {
    host.append(section(`未证源帧（停交依据，${r.delivery.blockedRanges.length} 段）`, table([
      { label: '声道', key: 'channel', value: row => `声道 ${row.channel}` },
      { label: '源帧区间 [起,止)', value: row => `[${row.start}, ${row.end})` },
      { label: '时间 (s)', value: row => `${row.startSec.toFixed(3)}–${row.endSec.toFixed(3)}` },
      { label: '帧数', key: 'frames' },
      { label: '涉及档位', value: row => row.gears.join('、') || '无登记' },
      { label: '原因', value: row => row.reasons.join(' | '), className: 'gear-bad' },
    ], r.delivery.blockedRanges, 'gear-blocked-table')));
  }

  host.append(section(`档位恢复裁决（${r.gears.length} 档）`, table([
    { label: '档位', key: 'gear' },
    { label: '证据分量', value: row => row.componentId ?? '—' },
    { label: '状态', value: row => row.proven ? '已证·倍率唯一' : (row.suspended ? '挂起' : '未证'),
      className: row => row.proven ? 'gear-ok' : 'gear-bad' },
    { label: '恢复倍率', value: row => row.multiplier == null ? '—' : String(row.multiplier) },
    { label: '相容倍率集合', value: row => row.possibleMultipliers?.length ? row.possibleMultipliers.join(' / ') : '—' },
    { label: '原因', value: row => row.reason ?? '—' },
    { label: '登记区间', value: row => row.intervals.map(i => `声道${i.channel}[${i.start},${i.end})`).join('；') || '—' },
  ], r.gears)));

  host.append(section(`证据组求解（${r.evidence.components.length} 组）`, table([
    { label: '分量', key: 'id' },
    { label: '状态', key: 'status', className: row => row.status === 'resolved' ? 'gear-ok' : 'gear-bad' },
    { label: '含绝对标称', value: row => row.anchored ? '是' : '否' },
    { label: '相容校准', value: row => row.solution ? Object.entries(row.solution).map(([g, m]) => `${g}=${m}`).join('，') : '无（合不起来）' },
  ], r.evidence.components)));

  host.append(section(`对白窗核算（${r.delivery.dialogue.windows.length} 窗）`, table([
    { label: 'id', key: 'id' },
    { label: '声道', value: row => row.channels.join('/') },
    { label: '源帧', value: row => `[${row.start}, ${row.end})` },
    { label: '恢复后 RMS', value: row => db(row.rmsDb) },
    { label: '裁决', value: row => row.excludedReason ? `排除：${row.excludedReason}` : (row.accepted ? '采纳（过门限）' : '门限以下排除'),
      className: row => row.accepted ? 'gear-ok' : 'gear-bad' },
  ], r.delivery.dialogue.windows)));

  host.append(section(`参考窗量测与物证资格（${r.evidence.windows.length} 窗）`, table([
    { label: '窗 id', key: 'id' },
    { label: '声道', key: 'channel' },
    { label: '源帧', value: row => `[${row.start}, ${row.end})` },
    { label: '所属档', value: row => row.gear ?? '—' },
    { label: '实测 RMS', value: row => row.rms.toFixed(6) },
    { label: '登记 RMS', key: 'registeredRms' },
    { label: '标称 dB', value: row => row.nominalDb == null ? '—' : row.nominalDb.toFixed(2) },
    { label: '资格', value: row => row.eligible ? '有效物证' : `排除：${row.reasons.join('、')}`,
      className: row => row.eligible ? 'gear-ok' : 'gear-bad' },
  ], r.evidence.windows)));

  if (r.evidence.ledgerPairs.length) {
    host.append(section(`台账精确同电平参考对（${r.evidence.ledgerPairs.length} 对）`, table([
      { label: '对', key: 'id' },
      { label: '窗', value: row => `${row.a} ↔ ${row.b}` },
      { label: '可用', value: row => row.usable ? '是' : `否（${row.reason}）` },
      { label: '登记 RMS', value: row => row.registeredRms ? row.registeredRms.join(' × ') : '—' },
      { label: '表内精确组合数', key: 'exactCandidatePairs' },
    ], r.evidence.ledgerPairs)));
  }

  if (r.notes.length) {
    const notes = element('ul', null, 'gear-notes');
    for (const note of r.notes) notes.append(element('li', note));
    host.append(section('裁决说明', notes));
  }
}

function stopText(r) {
  if (r.delivery.stopReason === 'unproven-samples') return `出件范围仍有 ${r.delivery.blockedRanges.length} 段未证源帧（${r.delivery.blockedFrameCount} 帧）`;
  if (r.delivery.stopReason === 'no-valid-dialogue') return '没有通过原对白门限的有效对白窗，无法设置共同节目增益';
  return r.delivery.stopReason ?? '未满足交付条件';
}
