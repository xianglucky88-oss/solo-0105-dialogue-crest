import {dub} from '../domain/dub.js';
import {dubDemo} from '../domain/dub-demo.js';
import {definitionList, element} from './elements.js';
import {save, saveJson} from './save.js';

// 解析文本框中的 JSON 工单；坐标为帧（从零计、半开），片尾点为总帧数。
export function parseOrder(text) {
  if (!text || !text.trim()) throw new Error('请填写帧点级配音工单（JSON）。');
  let raw;
  try {raw = JSON.parse(text);}
  catch {throw new Error('工单不是合法 JSON。');}
  return raw;
}

export function runDub(audio, text, preferences) {
  return dub(audio, parseOrder(text), preferences);
}

export function dubExample() {
  return dubDemo();
}

const actionName = {retain: '保留', delete: '删除', copy: '尾部复制'};

// 渲染配音结果：可读裁决、编辑明细与冲突点/窗/接合。
export function dubReading(node, result) {
  node.replaceChildren();
  if (!result.solvable) {
    node.append(element('p', '无可行编辑方案，已保留旧件。', 'conflict'));
    const list = element('ul');
    for (const conflict of result.conflicts) {
      const detail = [];
      for (const seam of conflict.seams ?? []) detail.push(`接合@${seam.junction} 路${seam.channel} 码差 ${seam.delta} > ${seam.limit}`);
      for (const window of conflict.windows ?? []) detail.push(window.reason
        ?? `签样窗[${window.start},${window.end}) 电平 ${Number.isFinite(window.dB) ? window.dB.toFixed(2) : '—'} dB 未过门限`);
      list.append(element('li', `${conflict.key}：${detail.join('；') || '硬约束冲突'}`));
    }
    node.append(list);
    return;
  }
  const sequence = [...result.choices.entries()].map(([period, name]) => `#${period + 1}${actionName[name]}`);
  node.append(definitionList([
    ['编辑总代价', `${result.cost}`],
    ['操作录入序列', sequence.join('，')],
    ['源/成片帧数', `${result.assembled.sourceFrames} → ${result.assembled.audio.frames}`],
    ['新接合数', `${result.assembled.junctions.length}`],
    ['签样窗', `${result.signed.valid.filter(w => w.accepted).length}/${result.signed.windows.length} 有效过门`],
    ['统一增益', `${result.gain.applied.toFixed(2)} dB（${result.gain.limited ? '峰限触发' : '目标达成'}）`],
    ['成品样本峰', `${result.peak.dB.toFixed(2)} dBFS（源帧 ${result.peak.sourceFrame ?? '—'}${result.peak.repeated ? '，含重复样点' : ''}）`],
  ]));
}

export function exportDub(result) {
  if (!result.solvable) throw new Error('无解工单没有可下载的成片。');
  save(new Blob([result.wav], {type: 'audio/wav'}), '对白刻度-配音成片.wav');
}

export function exportDubReport(result) {
  if (!result.solvable) throw new Error('无解工单没有可下载的量测。');
  const report = {
    schema: 'dialogue-crest/dub/1', cost: result.cost,
    choices: Object.fromEntries([...result.choices].map(([period, name]) => [period, name])),
    sourceFrames: result.assembled.sourceFrames, outputFrames: result.assembled.audio.frames,
    junctions: result.assembled.junctions, signatures: result.signed.windows,
    gain: result.gain, peak: result.peak,
  };
  saveJson(report, '对白刻度-配音量测.json');
}
