// 工单、旧句身份与人工决定的解析和校验。
//
// 工单逐句给出：候选首帧（新片帧坐标，可多个）、有限时长倍率（一个或有限个）、
// 正增益、容限（满幅归一化 MSE 上限）。旧句本身给出独立身份 id 与旧片帧区间
// {start, frames}，要求按帧排序、连续、互不重叠。

const FINITE_POSITIVE = (value, label) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${label}必须是有限正数。`);
  return n;
};

const FRAME = (value, label) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${label}必须是非负整数帧。`);
  return n;
};

const pick = (row, keys) => {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) return row[key];
  }
  return undefined;
};

/**
 * 归一化旧句清单。输入可为 [{id,start|oldStart,frames|length}, ...]。
 * 返回按旧片首帧排序后的数组（排序后的次序即“依旧序”的次序），并校验不重叠/不落界。
 */
export function normalizeSentences(input, oldAudio = null) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error('工单缺少旧句清单（每句需要 id、旧片首帧和原帧数）。');
  }
  const seen = new Set();
  const sentences = input.map((row, index) => {
    const id = String(pick(row, ['id', 'name', 'identity', 'sentenceId']) ?? `S${index + 1}`);
    if (!id) throw new Error(`第 ${index + 1} 句缺少独立身份。`);
    if (seen.has(id)) throw new Error(`旧句身份重复：${id}`);
    seen.add(id);
    const start = FRAME(pick(row, ['oldStart', 'start', 'oldFrame', 'from', 'begin', 'firstFrameOld']), `旧句 ${id} 的旧片首帧`);
    const frames = FRAME(pick(row, ['frames', 'frameCount', 'length', 'duration', 'n', 'count']), `旧句 ${id} 的原帧数`);
    if (frames <= 0) throw new Error(`旧句 ${id} 的原帧数必须为正。`);
    if (oldAudio && start + frames > oldAudio.frames) {
      throw new Error(`旧句 ${id} 的区间 [${start}, ${start + frames}) 超出旧片 ${oldAudio.frames} 帧。`);
    }
    return {id, start, frames, sourceIndex: index};
  });
  sentences.sort((a, b) => a.start - b.start || a.frames - b.frames || a.sourceIndex - b.sourceIndex);
  for (let i = 0; i < sentences.length; i++) {
    const current = sentences[i];
    if (i > 0) {
      const previous = sentences[i - 1];
      if (current.start < previous.start + previous.frames) {
        throw new Error(`旧句 ${previous.id} 与 ${current.id} 的帧区间重叠，旧句必须互不重叠。`);
      }
    }
  }
  return sentences.map((sentence, order) => ({...sentence, order}));
}

function normalizeCandidate(raw, sentenceId, index, sentenceMultipliers) {
  const object = typeof raw === 'number' ? {frame: raw} : (raw ?? {});
  const frame = FRAME(pick(object, ['frame', 'start', 'firstFrame', 'at', 'frameStart', 'candidate']),
    `句 ${sentenceId} 第 ${index + 1} 个候选首帧`);
  let multipliers;
  const multiplierValue = pick(object, ['multiplier', 'ratio', 'speed', 'stretch']);
  if (multiplierValue !== undefined) {
    multipliers = [FINITE_POSITIVE(multiplierValue, `句 ${sentenceId} 候选 ${frame} 的时长倍率`)];
  } else {
    multipliers = sentenceMultipliers;
  }
  const gainValue = pick(object, ['gain', 'scale', 'volume']);
  const gain = gainValue !== undefined
    ? FINITE_POSITIVE(gainValue, `句 ${sentenceId} 候选 ${frame} 的增益`)
    : null;
  return {frame, multipliers, gain};
}

/** 归一化工单：全局分辨差/新片门限 + 逐句候选、倍率、增益、容限。 */
export function normalizeOrder(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('工单必须是 JSON 对象。');
  const resolutionRaw = pick(raw, ['resolution', 'tieResolution', 'resolutionDelta', 'epsilon', '分辨差', '分辨差']);
  const resolution = resolutionRaw === undefined ? 1e-9 : Number(resolutionRaw);
  if (!Number.isFinite(resolution) || resolution < 0) throw new Error('分辨差必须是非负有限数。');
  const gateFloorRaw = pick(raw, ['gateFloor', 'floor', 'gateThreshold', 'gate', '门限', '新片门限']);
  const gateFloor = gateFloorRaw === undefined ? -34 : Number(gateFloorRaw);
  if (!Number.isFinite(gateFloor)) throw new Error('新片门限必须是有限数值（dB）。');
  const floor = gateFloor;

  const rows = pick(raw, ['sentences', 'items', 'dialogue', 'lines']);
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('工单没有逐句条目。');

  const items = rows.map((row, index) => {
    const id = String(pick(row, ['id', 'name', 'identity', 'sentenceId']) ?? `S${index + 1}`);
    const multiplierRaw = pick(row, ['multipliers', 'ratios', 'multiplier', 'ratio', 'speed', 'stretch', '时长倍率']);
    const multiplierList = (Array.isArray(multiplierRaw) ? multiplierRaw
      : multiplierRaw === undefined ? [1] : [multiplierRaw])
      .map((m) => FINITE_POSITIVE(m, `句 ${id} 的时长倍率`));
    const gain = FINITE_POSITIVE(pick(row, ['gain', 'scale', 'volume', '增益']) ?? 1, `句 ${id} 的正增益`);
    const toleranceRaw = pick(row, ['tolerance', 'tol', 'mseTolerance', '容限', '容差']);
    const tolerance = toleranceRaw === undefined || toleranceRaw === null
      ? Number.POSITIVE_INFINITY : Number(toleranceRaw);
    if (Number.isNaN(tolerance) || tolerance < 0) throw new Error(`句 ${id} 的容限必须是非负有限数（或省略表示不限）。`);
    const candidateRaw = pick(row, ['candidates', 'candidateFrames', 'positions', 'candidate', '候选首帧']);
    const candidateList = Array.isArray(candidateRaw) ? candidateRaw
      : candidateRaw === undefined ? [] : [candidateRaw];
    if (candidateList.length === 0) throw new Error(`句 ${id} 至少需要一个候选首帧。`);
    const candidates = candidateList.map((c, j) => normalizeCandidate(c, id, j, multiplierList));
    return {id, candidates, gain, tolerance};
  });

  const calibrationRaw = pick(raw, ['calibration', 'calibrate']);
  const calibration = calibrationRaw && typeof calibrationRaw === 'object'
    ? {
        target: Number(pick(calibrationRaw, ['target', 'targetDb']) ?? -18),
        ceiling: Number(pick(calibrationRaw, ['ceiling', 'ceilingDb']) ?? -1),
      }
    : null;

  return {
    schema: String(raw.schema ?? 'dialogue-migration-order/1'),
    resolution,
    gateFloor: floor,
    calibration,
    items,
    raw,
  };
}

/**
 * 归一化人工决定。接受：
 *  - 数组：[{id, action:'confirm'|'skip', frame, multiplier?}, ...]
 *  - 映射：{S1:{action:'confirm',frame:100}, S2:'skip'}
 *  - 包装：{decisions:[...]}
 * 返回 Map<id, {action, frame?, multiplier?}>。
 */
export function normalizeDecisions(raw) {
  const map = new Map();
  if (raw === undefined || raw === null) return map;
  let rows;
  if (raw instanceof Map) {
    rows = [...raw.entries()].map(([id, value]) => ({
      id: String(id),
      ...(typeof value === 'string' ? {action: value} : (value ?? {})),
    }));
  } else if (Array.isArray(raw)) rows = raw;
  else if (Array.isArray(raw.decisions)) rows = raw.decisions;
  else if (typeof raw === 'object') {
    rows = Object.entries(raw).map(([id, value]) => ({id, ...(typeof value === 'string' ? {action: value} : value)}));
  } else throw new Error('人工决定格式无法识别。');
  for (const row of rows) {
    const id = String(row.id ?? row.identity);
    if (!id) throw new Error('人工决定缺少原句身份。');
    const action = String(row.action ?? row.decision ?? '').toLowerCase();
    if (['skip', 'skipped', 'reject', 'rejected', '跳过'].includes(action)) {
      map.set(id, {action: 'skip'});
    } else if (['confirm', 'confirmed', 'accept', 'accepted', '确认'].includes(action)) {
      const frame = row.frame ?? row.start ?? row.firstFrame ?? row.candidate;
      const multiplier = row.multiplier ?? row.ratio;
      map.set(id, {
        action: 'confirm',
        frame: frame === undefined ? undefined : Number(frame),
        multiplier: multiplier === undefined ? undefined : Number(multiplier),
      });
    } else {
      throw new Error(`句 ${id} 的人工决定必须是 confirm 或 skip（收到 ${action || '空'}）。`);
    }
  }
  return map;
}

/** 校验旧片/新片同采样率、同声道。 */
export function assertSameFormat(oldAudio, filmAudio) {
  if (oldAudio.rate !== filmAudio.rate) {
    throw new Error(`采样率不一致：旧片 ${oldAudio.rate} Hz，剪辑版 ${filmAudio.rate} Hz。`);
  }
  if (oldAudio.count !== filmAudio.count) {
    throw new Error(`声道数不一致：旧片 ${oldAudio.count} 声道，剪辑版 ${filmAudio.count} 声道。`);
  }
}
