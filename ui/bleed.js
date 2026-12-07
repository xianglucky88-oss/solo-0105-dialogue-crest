// 串声工单视图：导入母带与参考、填工单参数、求解裁决、三态试听、批准与验回。
import {processTicket} from '../domain/ticket.js';
import {createApprovalStore} from '../domain/approval.js';
import {verifyReturnedWav} from '../domain/verify.js';
import {listeningBuffers} from '../domain/listen-modes.js';
import {decode} from '../domain/decode.js';
import {setSource, clearSource} from './listen.js';
import {show, handle} from './notice.js';
import {definitionList} from './elements.js';
import {channelLabel} from '../domain/channels.js';

const store = createApprovalStore();
let audio = null;
let references = [];
let current = null;

export function mountBleed(root) {
  root.innerHTML = `
    <section class="wave">
      <header>
        <label>对白母带 WAV<input id="bleed-master" type="file" accept="audio/wav,.wav"></label>
        <label>隔离参考 WAV（可多选）<input id="bleed-refs" type="file" accept="audio/wav,.wav" multiple></label>
      </header>
      <form id="bleed-form">
        <label>校验帧（每行 帧,声道,码）<textarea name="checks" required placeholder="100,0,1512&#10;100,1,-3216"></textarea></label>
        <label>换线候选帧范围（每行 起点,终点；可空）<textarea name="switches" placeholder="900,1100"></textarea></label>
        <div class="settings">
          <label>窗长（帧）<input name="windowFrames" type="number" value="200" min="1"></label>
          <label>门限 dB<input name="floorDb" type="number" step="0.1" value="-60"></label>
          <label>对白目标 dB<input name="targetDb" type="number" step="0.1" value="-18"></label>
          <label>最大延迟（帧）<input name="delayMax" type="number" value="4" min="0"></label>
          <label>接线档 dB（逗号分隔）<input name="routeTiers" value="0,6,12"></label>
          <label>公共档 dB（逗号分隔）<input name="gainTiers" value="0,6,12"></label>
        </div>
        <button>判定可交性</button>
      </form>
      <p id="bleed-notice" role="status"></p>
      <div id="bleed-report"></div>
      <div class="players">
        <label>原声<audio id="bleed-before" controls></audio></label>
        <label>成品<audio id="bleed-after" controls></audio></label>
        <label>原强度串声<audio id="bleed-xt" controls></audio></label>
      </div>
      <div class="settings">
        <button id="bleed-approve" type="button" disabled>批准并替换旧件</button>
        <button id="bleed-revoke" type="button" disabled>撤首校验帧重判</button>
        <label>验回 WAV<input id="bleed-verify" type="file" accept="audio/wav,.wav"></label>
      </div>
    </section>`;

  const notice = root.querySelector('#bleed-notice');
  root.querySelector('#bleed-master').onchange = handle(notice, async event => {
    audio = await decode((await event.target.files[0].arrayBuffer()));
    show(notice, '母带已加载。');
  });
  root.querySelector('#bleed-refs').onchange = handle(notice, async event => {
    references = [];
    for (const file of event.target.files) references.push({id: file.name, audio: await decode(await file.arrayBuffer())});
    show(notice, `已加载 ${references.length} 条参考。`);
  });

  root.querySelector('#bleed-form').onsubmit = handle(notice, event => {
    event.preventDefault();
    current = evaluate(root, notice);
  });
  root.querySelector('#bleed-approve').onclick = handle(notice, () => {
    if (!current || !current.deliverable) throw new Error('仅可交件能批准。');
    const {replaced} = store.approve(current);
    show(notice, replaced ? '已批准并替换旧批准件。' : '已批准（首个批准件）。');
  });
  root.querySelector('#bleed-revoke').onclick = handle(notice, () => {
    const raw = collectOrder(root);
    const firstFrame = raw.checks[0]?.frame;
    const {result} = store.revise(raw, [firstFrame]);
    current = result;
    renderResult(root, notice, result, true);
  });
  root.querySelector('#bleed-verify').onchange = handle(notice, async event => {
    const buffer = await event.target.files[0].arrayBuffer();
    const verdict = verifyReturnedWav(collectOrder(root), buffer);
    show(notice, verdictText(verdict), !verdict.passed);
  });
}

function parseList(text) {
  return text.split(/[,，\s]+/).map(Number).filter(Number.isFinite).map(db => ({db}));
}
function parseRows(text, width) {
  return text.trim().split(/\r?\n/).filter(Boolean).map(line => {
    const cells = line.split(/[,，\s]+/).map(Number);
    if (cells.length !== width || cells.some(value => !Number.isFinite(value))) throw new Error(`行格式错误：${line}`);
    return cells;
  });
}

function collectOrder(root) {
  const form = root.querySelector('#bleed-form').elements;
  return {
    master: audio,
    references,
    checks: parseRows(form.checks.value, 3).map(([frame, channel, code]) => ({frame, channel, code})),
    switchRanges: parseRows(form.switches.value, 2),
    gate: {windowFrames: form.windowFrames.valueAsNumber, floorDb: form.floorDb.valueAsNumber},
    targetDb: form.targetDb.valueAsNumber,
    delayMax: form.delayMax.valueAsNumber,
    routeTiers: parseList(form.routeTiers.value),
    gainTiers: parseList(form.gainTiers.value),
  };
}

function evaluate(root, notice) {
  if (!audio) throw new Error('请先导入对白母带。');
  if (references.length === 0) throw new Error('请先导入至少一条隔离参考。');
  const result = processTicket(collectOrder(root));
  renderResult(root, notice, result, false);
  return result;
}

function renderResult(root, notice, result, revised) {
  const approve = root.querySelector('#bleed-approve');
  const revoke = root.querySelector('#bleed-revoke');
  const report = root.querySelector('#bleed-report');
  for (const id of ['bleed-before', 'bleed-after', 'bleed-xt']) clearSource(root.querySelector('#' + id));
  if (!result.deliverable) {
    approve.disabled = revoke.disabled = true;
    const detail = result.firstDifference
      ? `最早差帧 ${result.firstDifference.frame} · ${channelLabel(result.firstDifference.channel, audio?.count ?? 1)}`
      : (result.observation ? `校验帧 ${result.observation.frame} 声道 ${result.observation.channel}` : '');
    show(notice, `${revised ? '重判' : '判定'}：停交（${result.status}）。${result.reason} ${detail}`, true);
    report.replaceChildren();
    return;
  }
  approve.disabled = false;
  revoke.disabled = result.order.checkFrames.length === 0;
  show(notice, `${revised ? '重判' : '判定'}：可交。公共档 ${result.report.commonGain.db.toFixed(2)} dB。`);
  const buffers = listeningBuffers(result.order, result.solution, result.gain);
  setSource(root.querySelector('#bleed-before'), buffers.original);
  setSource(root.querySelector('#bleed-after'), buffers.product);
  setSource(root.querySelector('#bleed-xt'), buffers.bleedOnly);
  report.replaceChildren(definitionList([
    ['换线帧', result.report.switches.length ? result.report.switches.join(', ') : '无换线'],
    ['公共增益', `${result.report.commonGain.db.toFixed(2)} dB`],
    ['有效窗 RMS', `${result.report.measurement.dB.toFixed(2)} dBFS`],
    ['成品样本峰（码）', String(result.report.peak)],
    ['有效窗数', String(result.report.measurement.windows)],
    ['校验帧数', String(result.report.checkFrames.length)],
  ]));
}

function verdictText(verdict) {
  if (!verdict.deliverable) return `工单不可交（${verdict.status}）：${verdict.reason}`;
  if (!verdict.passed) {
    if (verdict.stage === 'format') return `形制错误：${verdict.formatError}`;
    const d = verdict.firstDifference;
    return `实码首差：帧 ${d.frame} · ${channelLabel(d.channel, 1)} · 实码 ${d.actual} ≠ 应码 ${d.expected}`;
  }
  return `验回通过：${verdict.rate} Hz、${verdict.frames} 帧、${verdict.channels} 声道，全片实码一致。`;
}
