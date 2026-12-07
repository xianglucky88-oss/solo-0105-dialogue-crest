import { normalizeGainTier } from './audio.js';

export class OrderError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OrderError';
  }
}

const has = (obj, ...keys) => keys.find((key) => obj != null && Object.hasOwn(obj, key));
const num = (value) => (typeof value === 'number' ? value : Number(value));
const pick = (obj, ...keys) => {
  for (const key of keys) {
    if (obj != null && obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
};

function toFrame(value, rate, frames, name) {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new OrderError(`${name} 不是有效数值。`);
  return Math.round(n * rate);
}

export function normalizeWindow(value, rate, frames, name, defaultUnit = 'frame') {
  if (value == null) return null;
  let rawStart;
  let rawEnd;
  let unit = defaultUnit;

  if (Array.isArray(value)) {
    if (value.length !== 2) throw new OrderError(`${name} 必须是 [起点, 终点]。`);
    [rawStart, rawEnd] = value;
    unit = defaultUnit;
  } else if (typeof value === 'object') {
    unit = value.unit ?? value.timeUnit ?? value.units ?? defaultUnit;
    rawStart = value.startFrame ?? value.start_frame ?? value.start_sample ?? value.startSample
      ?? value.start_sample_frame ?? value.startIndex ?? value.start ?? value.begin ?? value.from
      ?? value.startSeconds ?? value.startSec ?? value.startTime ?? value.起 ?? value.起点;
    rawEnd = value.endFrame ?? value.end_frame ?? value.end_sample ?? value.endSample
      ?? value.end_sample_frame ?? value.endIndex ?? value.end ?? value.finish ?? value.to
      ?? value.endSeconds ?? value.endSec ?? value.endTime ?? value.止 ?? value.终点;
    if (rawStart == null || rawEnd == null) {
      throw new OrderError(`${name} 缺少起点或终点。`);
    }
  } else {
    throw new OrderError(`${name} 必须是窗口对象或二元数组。`);
  }

  const seconds = unit === 'seconds' || unit === 'second' || unit === 'sec' || unit === 's' || unit === '秒';
  let start = seconds ? Math.round(Number(rawStart) * rate) : Number(rawStart);
  let end = seconds ? Math.round(Number(rawEnd) * rate) : Number(rawEnd);
  if (!Number.isInteger(start) || !Number.isInteger(end)) {
    throw new OrderError(`${name} 的帧边界必须是整数帧。`);
  }
  if (start < 0 || end > frames || start >= end) {
    throw new OrderError(`${name}=[${start},${end}) 超出音频 [0,${frames}) 或长度为零。`);
  }
  return { start, end };
}

function thresholdCode(value, rate, name, direction) {
  if (value == null) throw new OrderError(`缺少 ${name}。`);
  if (typeof value === 'number') return { code: Math.trunc(value), raw: value };
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    const dbMatch = text.match(/^(-?\d+(?:\.\d+)?)\s*db(?:fs)?$/);
    if (dbMatch) {
      const db = Number(dbMatch[1]);
      const continuous = 32768 * 10 ** (db / 20);
      return { code: Math.ceil(continuous), db, raw: value };
    }
    const n = Number(text);
    if (!Number.isFinite(n)) throw new OrderError(`${name} 无法解析：${value}`);
    return { code: Math.trunc(n), raw: value };
  }
  if (typeof value === 'object') {
    if (value.code !== undefined || value.frame !== undefined || value.sample !== undefined) {
      return { code: Math.trunc(num(value.code ?? value.frame ?? value.sample)), raw: value };
    }
    const db = value.dbfs ?? value.db ?? value.dB ?? value.levelDb;
    if (db != null) {
      const continuous = 32768 * 10 ** (Number(db) / 20);
      return { code: Math.ceil(continuous), db: Number(db), raw: value };
    }
  }
  throw new OrderError(`${name} 必须是 PCM 码或 dBFS。`);
}

function peakLimitCode(raw) {
  const direct = pick(
    raw,
    'peakLimitCode', 'peak_limit_code',
    'peakLimit_codes', 'peak_limit_codes',
    'peakCeilingCode', 'peak_ceiling_code',
    'transmitPeakLimitCode', 'transmit_peak_limit_code',
    'ceilingCode', 'ceiling_code', 'maxPeakCode', 'max_peak_code',
    '实发峰限码', '实发峰限',
  );
  if (direct != null && typeof direct !== 'object') {
    const n = Number(direct);
    if (!Number.isFinite(n) || n <= 0) throw new OrderError('实发峰限码无效。');
    return Math.min(32767, Math.trunc(n));
  }
  const db = pick(
    raw,
    'peakLimitDbfs', 'peak_limit_dbfs', 'peakLimitDb', 'peak_limit_db',
    'peakCeilingDbfs', 'peak_ceiling_dbfs', 'peakCeilingDb', 'peak_ceiling_db',
    'ceilingDbfs', 'ceiling_dbfs', 'ceilingDb', 'ceiling_db',
    '峰限dB',
  );
  if (db != null) {
    const code = Math.floor(32768 * 10 ** (Number(db) / 20));
    return Math.min(32767, Math.max(1, code));
  }
  if (direct && typeof direct === 'object') return peakLimitCode({ peakLimit: direct });
  if (raw.peakLimit != null || raw.peak_limit != null) {
    const limit = raw.peakLimit ?? raw.peak_limit;
    const unit = raw.peakLimitUnit ?? raw.peak_limit_unit ?? raw.peakLimit?.unit ?? raw.peak_limit?.unit ?? 'code';
    if (unit === 'dbfs' || unit === 'db') {
      return Math.min(32767, Math.floor(32768 * 10 ** (Number(limit) / 20)));
    }
    return Math.min(32767, Math.trunc(Number(limit)));
  }
  return 32767;
}

function parseTarget(raw) {
  const db = pick(
    raw,
    'targetRmsDbfs', 'target_rms_dbfs',
    'targetRmsDb', 'target_rms_db',
    'targetDbfs', 'target_dbfs', 'targetDb', 'target_db',
    'rmsTargetDbfs', 'rms_target_dbfs',
    'targetRmsLevelDb', 'target_rms_level_db',
    '目标RmsDb', '目标RMS_dBFS',
  );
  if (db != null) return { kind: 'dbfs', value: Number(db) };
  const code = pick(
    raw,
    'targetRmsCode', 'target_rms_code',
    'targetRmsCodes', 'target_rms_codes',
    'targetRms', 'target_rms',
    'rmsTargetCode', 'rms_target_code',
    'targetCodeRms', 'target_code_rms',
    'targetRmsLevel', 'target_rms_level',
    '目标Rms码', '目标RMS',
  );
  if (code != null) {
    const n = Number(code);
    if (!Number.isFinite(n) || n <= 0) throw new OrderError('目标 RMS 必须为正数。');
    // A value in (-1, 1) is interpreted as normalized full-scale RMS.
    if (Math.abs(n) < 1 && n !== 0) return { kind: 'normalized', value: n };
    return { kind: 'code', value: n };
  }
  if (raw.target && typeof raw.target === 'object') {
    if (raw.target.dbfs != null || raw.target.db != null) {
      return { kind: 'dbfs', value: Number(raw.target.dbfs ?? raw.target.db) };
    }
    if (raw.target.code != null) return { kind: 'code', value: Number(raw.target.code) };
  }
  throw new OrderError('工单缺少送审 RMS 目标（targetRmsDbfs 或 targetRmsCode）。');
}

function parseGainTiers(raw) {
  const explicitDb = pick(
    raw,
    'gainDbTiers', 'gain_db_tiers',
    'gainDbOptions', 'gain_db_options',
    'gainDb', 'gain_db', '增益dB档',
  );
  const explicitLinear = pick(
    raw,
    'gainLinearTiers', 'gain_linear_tiers',
    'gainLinearOptions', 'gain_linear_options',
    'gainLinear', 'gain_linear',
  );
  let tiers;
  if (explicitDb != null) {
    tiers = Array.isArray(explicitDb) ? explicitDb.map((db) => ({ db })) : [{ db: explicitDb }];
  } else if (explicitLinear != null) {
    tiers = Array.isArray(explicitLinear) ? explicitLinear.map((linear) => ({ linear })) : [{ linear: explicitLinear }];
  } else {
    tiers = pick(
      raw,
      'gainTiers', 'gain_tiers',
      'gainOptions', 'gain_options',
      'gainChoices', 'gain_choices',
      'gainValues', 'gain_values',
      'gains', 'gainList', 'gain_list',
      '增益档', '工单增益档',
    );
  }
  if (!Array.isArray(tiers) || tiers.length === 0) {
    throw new OrderError('工单缺少非空正增益档列表 gainTiers/gainDbTiers。');
  }
  const unit = String(pick(raw, 'gainUnit', 'gain_unit', 'gainUnits', 'gain_units') ?? 'db').toLowerCase();
  const defaultUnit = unit === 'linear' || unit === 'code' ? 'linear' : 'db';
  const normalized = tiers.map((tier, i) => {
    try {
      return normalizeGainTier(tier, defaultUnit);
    } catch (error) {
      throw new OrderError(`第 ${i + 1} 个增益档无效：${error.message}`);
    }
  });
  // Keep deterministic and remove exact duplicate linear scales while preserving tier identity.
  const seen = new Set();
  return normalized.filter((tier) => {
    const key = tier.linear.toPrecision(17);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parseIntegerField(raw, keys, name, fallback, min = 0) {
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null) {
      const n = Number(raw[key]);
      if (!Number.isInteger(n) || n < min) throw new OrderError(`${name} 必须是不小于 ${min} 的整数帧/次数。`);
      return n;
    }
  }
  if (fallback === undefined) throw new OrderError(`缺少 ${name}。`);
  return fallback;
}

export function normalizeWorkOrder(raw, source) {
  if (!raw || typeof raw !== 'object') throw new OrderError('工单必须是 JSON 对象。');
  const rate = source.rate;
  const frames = source.frames;
  const windowUnit = String(pick(raw, 'windowUnit', 'window_unit', 'timeUnit', 'time_unit', 'timebaseUnit', '时间单位') ?? 'frame')
    .toLowerCase();

  const P = Number(pick(
    raw,
    'reservedP', 'reserved_p',
    'reservedCodeP', 'reserved_code_p',
    'reservedCode', 'reserved_code',
    'markerP', 'marker_p', 'markerCode', 'marker_code',
    'leaderP', 'leader_p', 'leaderCode', 'leader_code',
    'P', 'p',
    '保留码P', '保留码',
  ));
  if (!Number.isInteger(P) || P < 1 || P > 32767) {
    throw new OrderError('保留码 ±P 的 P 必须是 1..32767 的整数 PCM 码。');
  }

  const gateRaw = raw.gate ?? raw.receiver ?? raw.squelch ?? raw.rx ?? raw.gateConfig ?? {};
  const openValue = pick(
    gateRaw,
    'openThreshold', 'open_threshold',
    'openThresholdCode', 'open_threshold_code',
    'openCode', 'open_code',
    'openDbfs', 'open_dbfs',
  ) ?? pick(
    raw,
    'openThreshold', 'open_threshold',
    'openThresholdCode', 'open_threshold_code',
    'openThresholdDbfs', 'open_threshold_dbfs',
    '开门阈值',
  );
  const closeValue = pick(
    gateRaw,
    'closeThreshold', 'close_threshold',
    'closeThresholdCode', 'close_threshold_code',
    'closeCode', 'close_code',
    'closeDbfs', 'close_dbfs',
  ) ?? pick(
    raw,
    'closeThreshold', 'close_threshold',
    'closeThresholdCode', 'close_threshold_code',
    'closeThresholdDbfs', 'close_threshold_dbfs',
    '关门阈值',
  );
  const openThreshold = thresholdCode(openValue, rate, '开门阈值');
  const closeThreshold = thresholdCode(closeValue, rate, '关门阈值');
  if (!Number.isInteger(openThreshold.code) || openThreshold.code <= 0
    || !Number.isInteger(closeThreshold.code) || closeThreshold.code <= 0) {
    throw new OrderError('开门/关门阈值码必须为正整数。');
  }
  if (openThreshold.code <= closeThreshold.code) {
    throw new OrderError('开门阈值应高于关门阈值（迟滞）。');
  }

  const gate = {
    openCode: openThreshold.code,
    closeCode: closeThreshold.code,
    openConfirmFrames: parseIntegerField(
      gateRaw,
      [
        'openConfirmFrames', 'open_confirm_frames',
        'openConfirm', 'open_confirm',
        'openRunFrames', 'open_run_frames',
        'openHoldFrames', 'open_hold_frames',
        'openConfirmCount', 'open_confirm_count',
        '开门确认帧数', '开门连续帧数',
      ],
      '开门确认帧数',
      pick(raw, 'openConfirmFrames', 'open_confirm_frames', 'openConfirm', 'open_confirm', '开门确认帧数') ?? 2,
      1,
    ),
    closeConfirmFrames: parseIntegerField(
      gateRaw,
      [
        'closeConfirmFrames', 'close_confirm_frames',
        'closeConfirm', 'close_confirm',
        'closeRunFrames', 'close_run_frames',
        'closeHoldFrames', 'close_hold_frames',
        'closeConfirmCount', 'close_confirm_count',
        '关门确认帧数', '关门连续帧数',
      ],
      '关门确认帧数',
      pick(raw, 'closeConfirmFrames', 'close_confirm_frames', 'closeConfirm', 'close_confirm', '关门确认帧数') ?? 3,
      1,
    ),
    backfillFrames: parseIntegerField(
      gateRaw,
      [
        'backfillFrames', 'backfill_frames',
        'preRollFrames', 'pre_roll_frames', 'prerollFrames', 'preroll_frames',
        'preloadFrames', 'preload_frames',
        'backfillCount', 'backfill_count', 'backfill',
        'preRoll', 'pre_roll', 'preroll',
        'preFrameCount', 'pre_frame_count',
        '补回前帧数', '补回帧数', '前帧补回数量',
      ],
      '补回前帧数',
      pick(raw, 'backfillFrames', 'backfill_frames', 'preRollFrames', 'pre_roll_frames', '补回前帧数') ?? 0,
      0,
    ),
  };

  const headRaw = pick(
    raw,
    'headWindow', 'head_window',
    'head',
    'wordHeadWindow', 'word_head_window',
    'onsetWindow', 'onset_window',
    '字头窗',
  );
  const quietRaw = pick(
    raw,
    'quietWindows', 'quiet_windows',
    'quietWindow', 'quiet_window',
    'quiet',
    'silentWindows', 'silent_windows',
    'quietRegions', 'quiet_regions',
    '安静窗',
  );
  const reviewRaw = pick(
    raw,
    'reviewWindow', 'review_window',
    'review',
    'submissionWindow', 'submission_window',
    'auditWindow', 'audit_window',
    'evaluationWindow', 'evaluation_window',
    '送审窗',
  );
  const leaderRegionRaw = pick(
    raw,
    'leaderRegions', 'leader_regions',
    'silenceRegions', 'silence_regions',
    'silenceWindows', 'silence_windows',
    'leaderSilenceRegions', 'leader_silence_regions',
    'leaderZone', 'leader_zone',
    '静默区', '静默窗口',
  );

  const head = normalizeWindow(headRaw, rate, frames, '字头窗', windowUnit);
  const review = normalizeWindow(reviewRaw, rate, frames, '送审窗', windowUnit);
  if (!head) throw new OrderError('工单缺少字头窗 headWindow。');
  if (!review) throw new OrderError('工单缺少送审窗 reviewWindow。');

  const quietList = Array.isArray(quietRaw)
    ? quietRaw.map((w, i) => normalizeWindow(w, rate, frames, `安静窗#${i + 1}`, windowUnit))
    : quietRaw ? [normalizeWindow(quietRaw, rate, frames, '安静窗', windowUnit)] : [];
  if (quietList.length === 0) throw new OrderError('工单缺少安静窗 quietWindows（此处要求显式列出）。');

  const leaderRegions = Array.isArray(leaderRegionRaw)
    ? leaderRegionRaw.map((w, i) => normalizeWindow(w, rate, frames, `静默区#${i + 1}`, windowUnit))
    : leaderRegionRaw ? [normalizeWindow(leaderRegionRaw, rate, frames, '静默区', windowUnit)] : [];

  const leaderRaw = raw.leader ?? raw.leaderPair ?? raw.guide ?? raw.preamble ?? raw.leaderConfig ?? {};
  const leaderEnabled = leaderRaw.enabled
    ?? raw.leaderEnabled ?? raw.leader_enabled
    ?? raw.insertLeader ?? raw.insert_leader
    ?? raw.enableLeader ?? raw.enable_leader ?? true;
  const maxPairs = parseIntegerField(
    leaderRaw,
    [
      'maxPairs', 'max_pairs',
      'maxPairCount', 'max_pair_count', 'max_leader_pairs',
      'pairCount', 'pair_count', 'leaderPairCount', 'leader_pair_count',
      '最大引导对数',
    ],
    '最大引导对数',
    pick(raw, 'maxLeaderPairs', 'max_leader_pairs', 'leaderPairCount', 'leader_pair_count') ?? 1,
    0,
  );
  let allowedStarts = pick(
    leaderRaw,
    'allowedStarts', 'allowed_starts',
    'starts',
    'candidates', 'candidate_starts',
    'positions', 'leader_positions',
    'startFrames', 'start_frames',
    'leaderStarts', 'leader_starts',
    'leaderStart', 'leader_start',
    'pairStart', 'pair_start',
  ) ?? pick(
    raw,
    'leaderStarts', 'leader_starts',
    'leaderCandidateStarts', 'leader_candidate_starts',
    'leaderStart', 'leader_start',
    'leaderPairStart', 'leader_pair_start',
    'leaderPosition', 'leader_position',
    '引导对起点',
  );
  if (allowedStarts != null && !Array.isArray(allowedStarts)) allowedStarts = [allowedStarts];
  if (allowedStarts != null) {
    allowedStarts = allowedStarts.map((x) => Number(x));
    if (allowedStarts.some((start) => !Number.isInteger(start))) {
      throw new OrderError('引导对起点必须是整数帧。');
    }
    allowedStarts.sort((a, b) => a - b);
    for (const start of allowedStarts) {
      if (start < 0 || start + 1 >= frames) throw new OrderError(`引导对起点 ${start} 超出可写相邻帧范围。`);
    }
  }

  return {
    schema: raw.schema ?? 'squelch-transmission-work-order/1',
    sourcePath: pick(raw, 'source', 'sourcePath', 'source_path', 'source_wav', 'input', 'inputPath', 'input_path', 'input_wav', 'wav') ?? null,
    gainUnit: String(pick(raw, 'gainUnit', 'gain_unit', 'gainUnits', 'gain_units') ?? 'db').toLowerCase(),
    gainTiers: parseGainTiers(raw),
    reservedP: P,
    peakLimitCode: peakLimitCode(raw),
    target: parseTarget(raw),
    gate,
    windows: { head, quiet: quietList, review },
    leader: {
      enabled: Boolean(leaderEnabled),
      maxPairs,
      allowedStarts: allowedStarts ?? null,
      regions: leaderRegions,
      positiveCode: P,
      negativeCode: -P,
    },
    ranking: {
      rmsDomain: raw.rmsDomain ?? raw.ranking?.rmsDomain ?? 'master',
      tieBreak: raw.tieBreak ?? 'deterministic-earliest-placement',
    },
    raw,
  };
}
