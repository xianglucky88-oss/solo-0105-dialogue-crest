// 帧点级配音工单：解析并校验同采样率源音、同步帧点、保护字头、签样窗与整周期。
// 坐标从零计、区间半开 [start,end)，片尾点为总帧数。
export function dubOrder(raw, audio) {
  if (!raw || typeof raw !== 'object') throw new Error('配音工单须为对象。');
  const frames = audio.frames;
  const point = (value, label) => {
    if (!Number.isInteger(value) || value < 0 || value > frames) throw new Error(`${label} 帧点无效。`);
    return value;
  };
  const span = (value, label) => {
    if (!Array.isArray(value) || value.length !== 2) throw new Error(`${label} 须为 [起点, 终点)。`);
    const start = point(value[0], `${label} 起点`), end = point(value[1], `${label} 终点`);
    if (start >= end) throw new Error(`${label} 区间长度为零或反向。`);
    return {start, end};
  };
  const syncs = (raw.syncs ?? raw.syncPoints)?.slice().sort((a, b) => a - b)
    ?.map((value, index) => point(value, `第 ${index + 1} 同步点`));
  if (!Array.isArray(syncs) || syncs.length < 2) throw new Error('至少需要首尾两个同步帧点。');
  if (new Set(syncs).size !== syncs.length) throw new Error('同步帧点不得重复。');
  if (syncs[0] !== 0 || syncs.at(-1) !== frames) throw new Error('同步点须从 0 起、以总帧数收尾。');
  const guards = (raw.guards ?? []).map((value, index) => span(value, `第 ${index + 1} 保护字头`));
  const windows = (raw.windows ?? []).map((value, index) => span(value, `第 ${index + 1} 签样窗`));
  const inside = (box, frame) => frame > box.start && frame < box.end;
  const hit = (box, boxes) => boxes.some(other => box.start < other.end && other.start < box.end);
  const withinSegment = box => syncs.some((frame, index) => index + 1 < syncs.length &&
    frame <= box.start && box.end <= syncs[index + 1]) && !syncs.some(frame => inside(box, frame));
  for (const box of [...guards, ...windows]) {
    if (!withinSegment(box)) throw new Error('保护字头与签样窗须完整落在相邻同步点之间，不得覆盖同步帧。');
  }
  if (guards.some((box, index) => hit(box, guards.slice(index + 1)))) throw new Error('保护字头不得互相重叠。');
  if (windows.some((box, index) => hit(box, windows.slice(index + 1)))) throw new Error('签样窗不得互相重叠。');
  const periods = (raw.periods ?? []).map((value, index) => {
    const box = span([value?.start, value?.end], `第 ${index + 1} 周期`);
    const actions = new Map();
    for (const name of ['retain', 'delete', 'copy']) {
      const item = value?.actions?.[name] ?? value?.[name];
      if (!item || !item.allowed) continue;
      const cost = item.cost ?? 0;
      if (!Number.isFinite(cost) || cost < 0) throw new Error(`第 ${index + 1} 周期 ${name} 代价无效。`);
      actions.set(name, cost);
    }
    if (!actions.size) throw new Error(`第 ${index + 1} 周期没有许可操作。`);
    return {...box, index, actions};
  });
  if (!periods.length) throw new Error('工单至少包含一个整周期。');
  periods.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let index = 0; index < periods.length; index++) {
    const period = periods[index];
    if (period.index !== index) period.index = index;
    if (!withinSegment(period)) throw new Error(`第 ${index + 1} 周期须完整落在相邻同步点之间。`);
    const next = periods[index + 1];
    if (next && period.end > next.start) throw new Error('周期之间不得重叠。');
    for (const box of [...guards, ...windows]) if (hit(period, [box])) throw new Error('周期不得压住保护字头或签样窗。');
  }
  return {frames, syncs, guards, windows, periods,
    limit: Number.isFinite(raw.codeLimit) ? raw.codeLimit : null};
}
