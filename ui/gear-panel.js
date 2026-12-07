// “工单换档校准”面板：读取工单 JSON 与原录 WAV（或载入内置样例），
// 调用纯领域引擎 gear/process.js，渲染裁决报告、试听与下载。
import {decode} from '../domain/decode.js';
import {processWorkOrder} from '../gear/process.js';
import {readOrderJson} from '../gear/order.js';
import {allScenarios} from '../gear/fixture.js';
import {setSource} from './listen.js';
import {save} from './save.js';
import {show} from './notice.js';
import {gearReading} from './gear-reading.js';

export function initGearPanel() {
  const root = document.getElementById('gear-panel');
  if (!root) return;

  const orderInput = root.querySelector('#gear-order-file');
  const wavInput = root.querySelector('#gear-wav-file');
  const scenarioSelect = root.querySelector('#gear-scenario');
  const sampleBtn = root.querySelector('#gear-sample-load');
  const runBtn = root.querySelector('#gear-run');
  const notice = root.querySelector('#gear-notice');
  const reportHost = root.querySelector('#gear-report');
  const before = root.querySelector('#gear-before');
  const after = root.querySelector('#gear-after');
  const audition = root.querySelector('#gear-audition');
  const dlWav = root.querySelector('#gear-download-wav');
  const dlAudition = root.querySelector('#gear-download-audition');
  const dlJson = root.querySelector('#gear-download-json');

  const scenarios = allScenarios();
  for (const scenario of scenarios) {
    const option = document.createElement('option');
    option.value = scenario.name;
    option.textContent = `${scenario.title}（${scenario.name}）`;
    scenarioSelect.append(option);
  }

  let order = null;
  let audio = null;
  let sourceBuffer = null;
  let result = null;

  const refreshRun = () => { runBtn.disabled = !(order && audio); };
  const resetOutputs = () => {
    result = null;
    reportHost.replaceChildren();
    for (const player of [after, audition]) { player.removeAttribute('src'); player.load(); }
    dlWav.disabled = dlAudition.disabled = dlJson.disabled = true;
  };

  orderInput.addEventListener('change', async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const parsed = readOrderJson(await file.text());
      order = parsed;
      resetOutputs();
      show(notice, `工单已读取：${file.name}；${parsed.channels.length} 路、${parsed.multipliers.length} 个候选倍率。请再选择同一份原录 WAV。`);
      refreshRun();
    } catch (error) {
      order = null;
      show(notice, error.message, true);
      refreshRun();
    }
  });

  wavInput.addEventListener('change', async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      sourceBuffer = await file.arrayBuffer();
      audio = decode(sourceBuffer);
      setSource(before, sourceBuffer);
      resetOutputs();
      show(notice, `原录已读取：${file.name}；${audio.rate} Hz、${audio.frames} 帧、${audio.count} 声道。`);
      refreshRun();
    } catch (error) {
      audio = null;
      show(notice, error.message, true);
      refreshRun();
    }
  });

  sampleBtn.addEventListener('click', () => {
    const scenario = scenarios.find(s => s.name === scenarioSelect.value) ?? scenarios[0];
    order = scenario.order;
    audio = scenario.audio;
    sourceBuffer = scenario.wav;
    resetOutputs();
    setSource(before, sourceBuffer);
    show(notice, `已载入内置样例「${scenario.title}」。点击“按工单校准”查看证据裁决与交付结果。`);
    refreshRun();
  });

  runBtn.addEventListener('click', () => {
    try {
      result = processWorkOrder(order, audio);
      gearReading(reportHost, result);
      setSource(audition, result.auditionWav);
      dlAudition.disabled = false;
      dlJson.disabled = false;
      if (result.deliverable) {
        setSource(after, result.wav);
        dlWav.disabled = false;
        const gain = result.report.delivery.dialogue.gain;
        const proven = result.report.gears.filter(g => g.proven).length;
        show(notice, `校准通过：${proven} 个档倍率唯一；共同增益 ${gain.appliedGainDb.toFixed(2)} dB（scale ${gain.scale.toFixed(6)}${gain.limited ? '，受恢复后整段峰限制' : ''}）；可下载交付 PCM16。`);
      } else {
        after.removeAttribute('src');
        after.load();
        dlWav.disabled = true;
        const blocked = result.report.delivery.blockedRanges.length;
        show(notice, `已停交（${result.stopReason}）：${blocked} 段未证源帧已在报告中指出；原录与档位恢复试听仍可播放、可下载。`, true);
      }
    } catch (error) {
      show(notice, error.message, true);
    }
  });

  dlWav.addEventListener('click', () => {
    if (result?.deliverable) save(new Blob([result.wav], {type: 'audio/wav'}), '工单校准-交付PCM16.wav');
  });
  dlAudition.addEventListener('click', () => {
    if (result) save(new Blob([result.auditionWav], {type: 'audio/wav'}), '工单校准-档位恢复试听.wav');
  });
  dlJson.addEventListener('click', () => {
    if (result) save(new Blob([JSON.stringify(result.report, null, 2)], {type: 'application/json'}), '工单校准-报告.json');
  });
}
