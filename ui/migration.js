// 对白迁移工作台：载入旧片/剪辑版/工单，展示逐句候选声差与分辨差裁决，
// 支持试听新片原位与迁移预览、按原句身份确认/跳过、固定决定后重算、导出成品与报告。

import {runMigration, readPcm16, normalizeDecisions} from '../domain/migrate.js';
import {synthesizeSegment, sliceFrames} from '../domain/migrate-synth.js';
import {buildMainFixture} from '../domain/migrate-fixture.js';
import {sourceAudio} from './listen.js';
import {save, saveJson} from './save.js';
import {element} from './elements.js';
import {show, handle} from './notice.js';

const STATUS_TEXT = {
  auto: '已自动迁移',
  'manual-confirmed': '人工确认',
  'manual-skipped': '已人工跳过',
  undecided: '待人工决定',
};

export function initMigration() {
  const panel = document.getElementById('mig-panel');
  if (!panel) return;
  const $ = (id) => document.getElementById(id);
  const oldInput = $('mig-old');
  const filmInput = $('mig-film');
  const orderInput = $('mig-order');
  const decisionsInput = $('mig-decisions');
  const runButton = $('mig-run');
  const demoButton = $('mig-demo');
  const notice = $('mig-notice');
  const cardsNode = $('mig-cards');
  const player = $('mig-player');
  const exportWav = $('mig-export-wav');
  const exportJson = $('mig-export-json');
  const resetButton = $('mig-reset');

  let oldAudio = null;
  let filmAudio = null;
  let order = null;
  let loadedLabel = {old: '', film: '', order: ''};
  /** @type {Map<string,{id:string,action:string,frame?:number,multiplier?:number}>} */
  const manual = new Map();
  let result = null;

  function seedDecisions(raw) {
    for (const [id, decision] of normalizeDecisions(raw)) {
      manual.set(id, {id, ...decision});
    }
  }

  async function loadWav(file, kind) {
    if (!file) return;
    const buffer = await file.arrayBuffer();
    const audio = readPcm16(buffer);
    if (kind === 'old') oldAudio = audio;
    else filmAudio = audio;
    loadedLabel[kind] = file.name;
    show(notice, `已载入${kind === 'old' ? '旧片' : '剪辑版'}：${file.name}（${audio.rate} Hz / ${audio.count} 声道 / ${audio.frames} 帧）。`);
    if (oldAudio && filmAudio && order) recompute();
  }

  function auditionFilm(sentenceReport, candidate) {
    const slice = sliceFrames(filmAudio, candidate.frame, candidate.end);
    sourceAudio(player, slice);
    show(notice, `试听 ${sentenceReport.id} 候选首帧 ${candidate.frame} 的新片原声 [${candidate.frame}, ${candidate.end})。`);
  }

  function auditionSynth(sentenceReport, candidate) {
    const segment = synthesizeSegment(
      oldAudio,
      {start: sentenceReport.old.start, frames: sentenceReport.old.frames},
      candidate.multiplier,
      candidate.gain,
    );
    sourceAudio(player, segment);
    show(notice, `试听 ${sentenceReport.id} 候选 ${candidate.frame} × 倍率 ${candidate.multiplier} 的迁移预览（增益 ${candidate.gain}，同声道）。`);
  }

  function renderCards() {
    cardsNode.replaceChildren();
    if (!result) return;
    for (const sentence of result.report.sentences) {
      const card = element('section', null, 'mig-card');
      const header = element('header', null, 'mig-card-head');
      header.append(element('strong', `${sentence.id}`));
      const badge = element('span', `${STATUS_TEXT[sentence.decision.status] ?? sentence.decision.status}`,
        `mig-badge mig-badge-${sentence.decision.status}`);
      header.append(badge);
      card.append(header);

      const meta = element('p',
        `旧句帧 [${sentence.old.start}, ${sentence.old.end}) 共 ${sentence.old.frames} 帧｜工单增益 ${sentence.gain}｜容限 ${sentence.tolerance === null ? '不限' : sentence.tolerance}`);
      card.append(meta);

      const decisionLine = element('p', null, 'mig-decision-line');
      if (sentence.decision.status === 'auto' || sentence.decision.status === 'manual-confirmed') {
        decisionLine.textContent = `落点：首帧 ${sentence.decision.frame}，倍率 ${sentence.decision.multiplier}，新段 ${sentence.decision.length} 帧，MSE ${Number(sentence.decision.distance).toExponential(3)}`
          + (sentence.decision.toleranceOverridden ? '（人工覆盖容限）' : '');
      } else if (sentence.decision.status === 'manual-skipped') {
        decisionLine.textContent = '该句已固定为跳过，不参与本次迁移。';
      } else {
        const intervals = sentence.decision.alternativeIntervals ?? [];
        decisionLine.textContent = `分辨差带内候选区间：${intervals.length ? intervals.map((i) => `@${i.frame}×${i.multiplier}`).join('、') : '无'}；请试听后确认或跳过。`;
      }
      card.append(decisionLine);

      const list = element('div', null, 'mig-cand-list');
      for (const candidate of sentence.candidates) {
        const row = element('div', null, `mig-cand${candidate.eligible ? '' : ' mig-cand-off'}`);
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = `mig-pick-${sentence.id}`;
        radio.value = String(candidate.uid);
        radio.setAttribute('aria-label', `选择 ${sentence.id} 候选帧 ${candidate.frame}`);
        if (sentence.decision.frame === candidate.frame && sentence.decision.multiplier === candidate.multiplier) {
          radio.checked = true;
        }
        const label = element('label', null, 'mig-cand-label');
        label.append(radio, document.createTextNode(
          `首帧 ${candidate.frame}｜倍率 ${candidate.multiplier}｜新段 ${candidate.length} 帧 [${candidate.frame},${candidate.end})｜MSE ${candidate.distance === null ? '不可测' : candidate.distance.toExponential(3)}｜`
          + `${!candidate.fits ? '越界不可用' : candidate.withinTolerance ? '满足容限' : '超容限（可人工确认）'}`,
        ));
        row.append(label);
        const buttons = element('span', null, 'mig-cand-buttons');
        const filmButton = element('button', '试听新片');
        filmButton.type = 'button';
        filmButton.addEventListener('click', () => auditionFilm(sentence, candidate));
        const synthButton = element('button', '试听迁移');
        synthButton.type = 'button';
        synthButton.addEventListener('click', () => auditionSynth(sentence, candidate));
        buttons.append(filmButton, synthButton);
        row.append(buttons);
        list.append(row);
      }
      card.append(list);

      const actions = element('div', null, 'mig-card-actions');
      const confirmButton = element('button', '确认所选候选');
      confirmButton.type = 'button';
      confirmButton.addEventListener('click', () => {
        const selected = card.querySelector(`input[name="mig-pick-${CSS.escape(sentence.id)}"]:checked`);
        if (!selected) {
          show(notice, `请先为句 ${sentence.id} 选择一个候选位置。`, true);
          return;
        }
        const candidate = sentence.candidates.find((c) => String(c.uid) === selected.value);
        if (!candidate.fits) {
          show(notice, `句 ${sentence.id} 所选候选不能完整落片。`, true);
          return;
        }
        manual.set(sentence.id, {id: sentence.id, action: 'confirm', frame: candidate.frame, multiplier: candidate.multiplier});
        recompute();
      });
      const skipButton = element('button', '跳过该句');
      skipButton.type = 'button';
      skipButton.addEventListener('click', () => {
        manual.set(sentence.id, {id: sentence.id, action: 'skip'});
        recompute();
      });
      actions.append(confirmButton, skipButton);
      card.append(actions);
      cardsNode.append(card);
    }
  }

  function recompute() {
    if (!oldAudio || !filmAudio || !order) {
      show(notice, '请先载入旧片 WAV、剪辑版 WAV 与工单 JSON（或载入内置样例）。', true);
      return;
    }
    result = runMigration({oldAudio, filmAudio, order, decisions: [...manual.values()]});
    renderCards();
    exportWav.disabled = !result.delivered;
    exportJson.disabled = !result.delivered;
    const optimization = result.report.optimization;
    if (result.delivered) {
      const manualCount = result.report.delivery.confirmed.filter((item) => item.source === 'manual').length;
      show(notice, `重算完成：最多搬成 ${optimization.maxMoved} 句，最优总声差 ${optimization.optimalTotalDistance.toExponential(3)}；`
        + `自动迁移 ${optimization.auto.length} 句（${optimization.auto.join('、') || '无'}），人工确认 ${manualCount} 句，`
        + `跳过 ${optimization.skipped.length} 句，待决定 ${optimization.undecided.length} 句。成品与报告可下载。`);
    } else {
      show(notice, `停交：${result.report.delivery.reason} 请试听候选位置后确认或跳过，再重算。`, true);
    }
  }

  oldInput.addEventListener('change', handle(notice, async (event) => loadWav(event.target.files[0], 'old')));
  filmInput.addEventListener('change', handle(notice, async (event) => loadWav(event.target.files[0], 'film')));
  orderInput.addEventListener('change', handle(notice, async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    order = JSON.parse(await file.text());
    loadedLabel.order = file.name;
    manual.clear();
    if (order.decisions) seedDecisions(order.decisions);
    show(notice, `已载入工单：${file.name}（${order.sentences?.length ?? 0} 句）。`);
    if (oldAudio && filmAudio) recompute();
  }));
  decisionsInput.addEventListener('change', handle(notice, async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    seedDecisions(JSON.parse(await file.text()));
    show(notice, '已载入人工决定，按原句身份生效并重算。');
    recompute();
  }));
  runButton.addEventListener('click', handle(notice, () => recompute()));
  demoButton.addEventListener('click', handle(notice, () => {
    const fixture = buildMainFixture();
    oldAudio = fixture.oldAudio;
    filmAudio = fixture.filmAudio;
    order = fixture.order;
    manual.clear();
    loadedLabel = {old: '内置样例旧片', film: '内置样例剪辑版', order: '内置样例工单'};
    recompute();
  }));
  resetButton.addEventListener('click', handle(notice, () => {
    manual.clear();
    recompute();
  }));
  exportWav.addEventListener('click', () => {
    if (!result?.delivered) return;
    save(new Blob([result.wav], {type: 'audio/wav'}), '对白迁移-成品.wav');
  });
  exportJson.addEventListener('click', () => {
    if (!result?.delivered) return;
    saveJson(result.report, '对白迁移-报告.json');
  });

  show(notice, '载入旧片、剪辑版与工单后自动计算；也可先点“载入内置迁移样例”体验完整流程。');
}
