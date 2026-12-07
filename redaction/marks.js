// Edit-marks normalization.
//
// Canonical contract (all frame numbers are half-open source-frame indices in
// the ORIGINAL recording's timebase; both channels share the same frames):
//   deletes:  [{ start, end, capLeft, capRight, startCandidates? }]
//   keeps:    [{ start, end }]            (a bare frame f -> [f, f+1))
//   caps:     capLeft / capRight in frames (upper limits of the outer fades)
//   dialogue: windowFrames/hopFrames/gateFloorDb/regions
//   target:   targetLowDb / targetHighDb / targetMidDb
//   junction: junctionMaxDeltaCodes (per-channel adjacent PCM code jump)
//   gains:    finite dB candidate grids for the common (original) gain and
//             per-place replacement (bed) gain
//   bed:      bedLicense { startMin, startMax } bounds on the anchor start
//
// The loader accepts the common key naming variants a task package may use.

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function pick(obj, keys) {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

function unitToFrames(value, unit, rate) {
  const u = String(unit || 'frames').toLowerCase();
  if (u === 'frames' || u === 'frame' || u === 'samples' || u === 'sample' || u === 'f') return Math.round(value);
  if (u === 'seconds' || u === 'second' || u === 'sec' || u === 's') return Math.round(value * rate);
  if (u === 'ms' || u === 'milliseconds' || u === 'millisecond') return Math.round((value / 1000) * rate);
  throw new Error(`不支持的时间单位：${unit}`);
}

// Normalize one interval/frame reference into a half-open [start,end) frame pair.
export function normalizeInterval(value, rate, defaultUnit = 'frames', label = '区间') {
  if (value == null) throw new Error(`${label}为空。`);
  if (Array.isArray(value)) {
    if (value.length < 2) throw new Error(`${label}数组需要 [起点, 终点]。`);
    const a = Number(value[0]);
    const b = Number(value[1]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error(`${label}端点不是数字。`);
    let unit = defaultUnit;
    if (defaultUnit === 'frames' && (!Number.isInteger(a) || !Number.isInteger(b))) unit = 'seconds';
    const start = unitToFrames(a, unit, rate);
    const end = unitToFrames(b, unit, rate);
    return { start, end };
  }
  if (typeof value === 'number') {
    // A bare number is a single frame reference.
    const f = unitToFrames(value, defaultUnit, rate);
    return { start: f, end: f + 1 };
  }
  if (typeof value === 'object') {
    const explicitUnit = pick(value, ['unit', 'timeUnit', 'units', 'time_unit']);
    let s = pick(value, [
      'startFrame', 'start_frame', 'startFrameIndex', 'startFrameIdx', 'startSample',
      'start', 'from', 'begin', 'beginFrame', 't0',
    ]);
    let e = pick(value, [
      'endFrame', 'end_frame', 'endFrameIndex', 'endFrameIdx', 'endSample',
      'end', 'to', 'finish', 'endExclusive', 'end_exclusive', 't1',
    ]);
    let unit = explicitUnit || defaultUnit;
    if (s === undefined) {
      const ss = pick(value, ['startSeconds', 'startSec', 'start_sec', 'startTime', 'start_time', 'startMs', 'start_ms']);
      if (ss !== undefined) { s = ss; unit = /Ms|ms|Milli/i.test(String(pick(value, ['startMs', 'start_ms']) ?? '')) ? 'ms' : 'seconds'; }
    }
    if (e === undefined) {
      const es = pick(value, ['endSeconds', 'endSec', 'end_sec', 'endTime', 'end_time', 'endMs', 'end_ms']);
      if (es !== undefined) { e = es; unit = /Ms|ms|Milli/i.test(String(pick(value, ['endMs', 'end_ms']) ?? '')) ? 'ms' : 'seconds'; }
    }
    if (s === undefined || e === undefined) {
      const single = pick(value, ['frame', 'frameIndex', 'frame_index', 'frameIdx', 'frame_idx', 'position', 'at']);
      if (single !== undefined && e === undefined) {
        const f = unitToFrames(Number(single), explicitUnit || defaultUnit, rate);
        return { start: f, end: f + 1 };
      }
      throw new Error(`${label}对象缺少起止帧：${JSON.stringify(value).slice(0, 160)}`);
    }
    s = Number(s); e = Number(e);
    if (!Number.isFinite(s) || !Number.isFinite(e)) throw new Error(`${label}端点不是数字。`);
    if (!explicitUnit && defaultUnit === 'frames' && (!Number.isInteger(s) || !Number.isInteger(e))) unit = 'seconds';
    return { start: unitToFrames(s, unit, rate), end: unitToFrames(e, unit, rate) };
  }
  throw new Error(`${label}格式无法识别：${String(value).slice(0, 80)}`);
}

export function mergeIntervals(intervals) {
  const sorted = intervals
    .map((iv) => ({ start: Math.min(iv.start, iv.end), end: Math.max(iv.start, iv.end) }))
    .filter((iv) => iv.end > iv.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const iv of sorted) {
    const tail = merged[merged.length - 1];
    // Half-open intervals: touching (tail.end === iv.start) are adjacent and merge.
    if (tail && iv.start <= tail.end) tail.end = Math.max(tail.end, iv.end);
    else merged.push({ ...iv });
  }
  return merged;
}

function gridFromSpec(spec, fallback, label) {
  if (Array.isArray(spec)) {
    const list = spec.map(Number).filter((v) => Number.isFinite(v));
    if (!list.length) throw new Error(`${label}候选增益列表为空。`);
    return [...new Set(list)].sort((a, b) => a - b);
  }
  if (spec && typeof spec === 'object') {
    const min = num(pick(spec, ['minDb', 'min', 'low', 'from', 'start']));
    const max = num(pick(spec, ['maxDb', 'max', 'high', 'to', 'end']));
    const step = num(pick(spec, ['stepDb', 'step', 'increment', 'granularity'])) ?? 1;
    if (min == null || max == null || step <= 0 || max < min) throw new Error(`${label}增益网格规格无效。`);
    const out = [];
    for (let v = min; v <= max + 1e-9; v += step) out.push(Number(v.toFixed(6)));
    return out;
  }
  return fallback;
}

function readCap(spec, rate, fallback) {
  if (spec == null) return fallback;
  if (typeof spec === 'number') return Math.max(0, Math.round(spec));
  if (Array.isArray(spec)) return Math.max(0, Math.round(Number(spec[0])));
  if (typeof spec === 'object') {
    const v = pick(spec, ['frames', 'frame', 'value', 'length', 'max', 'limit', 'maxFrames']);
    const unit = pick(spec, ['unit', 'timeUnit']);
    if (v !== undefined) return Math.max(0, unitToFrames(Number(v), unit || 'frames', rate));
  }
  return fallback;
}

// Adapt a typed edit-list shape ([{"type":"delete","start":..,"end":..},
// {"type":"keep",...}, {"type":"transition","leftMax":..,"rightMax":..}])
// into the canonical field names, leaving explicit canonical fields untouched.
function expandTypedEdits(input) {
  if (Array.isArray(input)) input = { edits: input };
  if (!input || typeof input !== 'object') return input;
  const list = pick(input, ['edits', 'editList', 'edit_list', 'markers', 'marksList', 'annotations', 'items', 'entries']);
  if (!Array.isArray(list)) return input;
  const deletes = [];
  const keeps = [];
  let transition = input.transition || input.transitionLimits || null;
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const kind = String(e.type ?? e.kind ?? e.role ?? e.label ?? e.tag ?? e.name ?? '').toLowerCase();
    const hasBounds = e.start !== undefined || e.startFrame !== undefined || e.start_frame !== undefined || e.begin !== undefined || e.from !== undefined;
    const iv = hasBounds ? e : (e.interval ?? e.range ?? e.bounds ?? e.segment ?? null);
    if (/delete|remov|redact|cut|ban|mute|删/.test(kind)) deletes.push(iv ?? e);
    else if (/keep|retain|preserve|protect|保留|留/.test(kind)) keeps.push(iv ?? e);
    if (/transition|fade|crossfade|ramp|过渡/.test(kind)) {
      transition = { ...(transition || {}), ...e };
    }
  }
  if (!deletes.length && !keeps.length && !transition) return input;
  return {
    ...input,
    ...(deletes.length && input.deleteIntervals === undefined && input.mustDelete === undefined && input.deletes === undefined
      ? { deleteIntervals: deletes } : {}),
    ...(keeps.length && input.mustKeepFrames === undefined && input.keeps === undefined && input.keep === undefined
      ? { mustKeepFrames: keeps } : {}),
    ...(transition ? { transition } : {}),
  };
}

export function normalizeMarks(input, rate, { knownBedFrames = null } = {}) {
  let marks = input;
  if (Array.isArray(marks)) marks = { edits: marks };
  if (marks && typeof marks === 'object' && !Array.isArray(marks)) {
    const wrapper = pick(marks, ['marks', 'editMarks', 'edit_marks', 'task', 'spec', 'edit']);
    if (wrapper && typeof wrapper === 'object' && (wrapper.delete || wrapper.deletes || wrapper.mustDelete || wrapper.deleteIntervals || wrapper.edits)) {
      marks = wrapper;
    }
  }
  marks = expandTypedEdits(marks);
  if (!marks || typeof marks !== 'object') throw new Error('编辑标记必须是 JSON 对象。');

  const topUnit = pick(marks, ['timeUnit', 'unit', 'time_unit']) || 'frames';
  const declaredRate = num(pick(marks, ['rate', 'sampleRate', 'sample_rate', 'sampleRateHz']));
  if (declaredRate && declaredRate !== rate) {
    throw new Error(`标记采样率 ${declaredRate} 与原录音 ${rate} 不一致。`);
  }

  // ---- must-delete half-open source-frame intervals (stereo, both channels) ----
  const deleteRaw = pick(marks, [
    'deleteIntervals', 'mustDeleteIntervals', 'must_delete_intervals', 'mustDelete', 'must_delete',
    'deletes', 'delete', 'redactionIntervals', 'redactIntervals', 'redact', 'redactions',
    'removeIntervals', 'removedIntervals', 'remove', 'removed', 'bannedIntervals', 'banned',
    'cutIntervals', 'cuts', 'segments', 'intervals', '必删区间', '必删帧区间', '必须删除', '删除区间',
  ]);
  if (deleteRaw === undefined) throw new Error('标记中缺少双声道必删帧区间（delete/mustDelete）。');
  const deleteList = Array.isArray(deleteRaw) ? deleteRaw : (deleteRaw.intervals || deleteRaw.frames || []);
  if (!Array.isArray(deleteList) || deleteList.length === 0) throw new Error('必删区间列表为空。');

  const globalLeftCap = readCap(pick(marks, [
    'leftTransitionMax', 'left_transition_max', 'leftTransitionLimit', 'leftTransitionMaxFrames', 'left_transition_max_frames',
    'leftFadeMax', 'leftFadeLimit', 'maxLeftTransition', 'max_left_transition', 'transitionLeftMax', 'transition_left_max',
    'transitionLeft', 'leftMax', 'left_max', 'leftMaxFrames', 'left_max_frames', 'leftLimitFrames', 'left_limit_frames',
    'maxLeftFrames', 'max_left_frames', 'leftFramesMax', 'leftCap', 'left_cap', 'leftTransition', 'left_transition', 'leftTransitionFrames',
    '左过渡上限', '左侧过渡上限', '左过渡最大长度',
  ]), rate, null);
  const globalRightCap = readCap(pick(marks, [
    'rightTransitionMax', 'right_transition_max', 'rightTransitionLimit', 'rightTransitionMaxFrames', 'right_transition_max_frames',
    'rightFadeMax', 'rightFadeLimit', 'maxRightTransition', 'max_right_transition', 'transitionRightMax', 'transition_right_max',
    'transitionRight', 'rightMax', 'right_max', 'rightMaxFrames', 'right_max_frames', 'rightLimitFrames', 'right_limit_frames',
    'maxRightFrames', 'max_right_frames', 'rightFramesMax', 'rightCap', 'right_cap', 'rightTransition', 'right_transition', 'rightTransitionFrames',
    '右过渡上限', '右侧过渡上限', '右过渡最大长度',
  ]), rate, null);
  const transitionSpec = pick(marks, ['transition', 'transitions', 'transitionLimits', 'transitionMax', 'transition_max', 'transitionConfig', 'transitionSettings', 'fades', 'fadeLimits', '过渡']);
  let specLeft = globalLeftCap;
  let specRight = globalRightCap;
  if (transitionSpec && typeof transitionSpec === 'object' && !Array.isArray(transitionSpec)) {
    const l = pick(transitionSpec, ['left', 'leftMax', 'left_max', 'leftMaxFrames', 'left_max_frames', 'leftFrames', 'left_frames', 'leftLimit', 'left_limit', 'leftLimitFrames', 'left_limit_frames',
      'leftTransitionMax', 'left_transition_max', 'leftTransitionMaxFrames', 'left_transition_max_frames', 'maxLeft', 'max_left', 'in', 'fadeIn', 'fade_in', 'fadeInMax', 'fadeInMaxFrames']);
    const r = pick(transitionSpec, ['right', 'rightMax', 'right_max', 'rightMaxFrames', 'right_max_frames', 'rightFrames', 'right_frames', 'rightLimit', 'right_limit', 'rightLimitFrames', 'right_limit_frames',
      'rightTransitionMax', 'right_transition_max', 'rightTransitionMaxFrames', 'right_transition_max_frames', 'maxRight', 'max_right', 'out', 'fadeOut', 'fade_out', 'fadeOutMax', 'fadeOutMaxFrames']);
    const tu = pick(transitionSpec, ['unit', 'timeUnit']);
    if (l !== undefined) specLeft = readCap({ ...(typeof l === 'object' ? l : { value: l, unit: tu }) }, rate, specLeft);
    if (r !== undefined) specRight = readCap({ ...(typeof r === 'object' ? r : { value: r, unit: tu }) }, rate, specRight);
  }
  // null means the marks impose no numeric cap on that side; the geometric
  // margin (file bounds / must-keep frames / neighbouring cores) still clamps.
  const capLeft = specLeft == null ? null : specLeft;
  const capRight = specRight == null ? null : specRight;

  const deletes = deleteList.map((item, i) => {
    const iv = normalizeInterval(item && typeof item === 'object' && !Array.isArray(item)
      ? (pick(item, ['interval', 'range', 'bounds']) ?? item)
      : item, rate, topUnit, `必删段#${i + 1}`);
    let cl = capLeft;
    let cr = capRight;
    let candidates = null;
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const il = pick(item, ['leftTransitionMax', 'left_transition_max', 'leftCap', 'left_cap', 'leftMax', 'left_max', 'leftMaxFrames', 'left_max_frames', 'leftFadeMax', 'fadeInMaxFrames', 'left']);
      const ir = pick(item, ['rightTransitionMax', 'right_transition_max', 'rightCap', 'right_cap', 'rightMax', 'right_max', 'rightMaxFrames', 'right_max_frames', 'rightFadeMax', 'fadeOutMaxFrames', 'right']);
      if (il !== undefined) cl = readCap(il, rate, cl);
      if (ir !== undefined) cr = readCap(ir, rate, cr);
      const tc = pick(item, ['transition', 'transitions', 'fades']);
      if (tc && typeof tc === 'object') {
        const tl = pick(tc, ['left', 'leftMax', 'left_max', 'leftMaxFrames', 'left_max_frames', 'max', 'frames']);
        const tr = pick(tc, ['right', 'rightMax', 'right_max', 'rightMaxFrames', 'right_max_frames', 'max', 'frames']);
        if (tl !== undefined) cl = readCap(tl, rate, cl);
        if (tr !== undefined) cr = readCap(tr, rate, cr);
      }
      const sc = pick(item, ['startCandidates', 'bedStartCandidates', 'startPoints', 'licenseStarts', 'starts']);
      if (Array.isArray(sc)) candidates = sc.map((v) => unitToFrames(Number(v), topUnit, rate)).filter((v) => Number.isInteger(v) && v >= 0);
      const ps = pick(item, ['preferredStart', 'preferredBedStart', 'bedStart', 'anchorStart', 'start']);
      if (ps !== undefined && typeof ps !== 'object') {
        item._preferredStart = unitToFrames(Number(ps), topUnit, rate);
      }
    }
    return { ...iv, capLeft: cl, capRight: cr, startCandidates: candidates, preferredStart: item?._preferredStart ?? null, index: i };
  });

  // ---- must-keep frames / intervals ----
  const keepRaw = pick(marks, [
    'mustKeepFrames', 'must_keep_frames', 'mustKeep', 'must_keep', 'keepFrames', 'keep_frames',
    'keeps', 'keep', 'protectedFrames', 'protected_frames', 'preserveFrames', 'preserve_frames',
    'mustRetain', 'must_retain', 'retainFrames', 'retain_frames', '必留帧', '必保留帧', '必须保留帧', '保留帧', '必留区间',
  ]);
  let keeps = [];
  if (keepRaw !== undefined) {
    const list = Array.isArray(keepRaw) ? keepRaw : (keepRaw.frames || keepRaw.intervals || keepRaw.list || []);
    for (const item of list) {
      if (typeof item === 'number') keeps.push({ start: item, end: item + 1 });
      else if (Array.isArray(item) && item.length === 2 && item.every((x) => typeof x === 'number') && Number.isInteger(item[0]) && Number.isInteger(item[1])) {
        // A pair of integer frame indices in the keep list denotes a protected
        // half-open range as well.
        keeps.push({ start: item[0], end: item[1] });
      } else {
        keeps.push(normalizeInterval(item, rate, topUnit, '必留帧区间'));
      }
    }
  }
  keeps = mergeIntervals(keeps);

  // ---- dialogue measurement windows / gate ----
  const dialogue = pick(marks, ['dialogue', 'dialogueConfig', 'dialogueSettings', 'measurement', 'measure', '对白', '对白测量']) || {};
  const dObj = (dialogue && typeof dialogue === 'object' && !Array.isArray(dialogue)) ? dialogue : {};
  const windowFrames = Math.max(1, Math.round(num(pick(marks, ['windowFrames', 'window_length_frames', 'window_frames', 'windowLengthFrames', 'analysisWindowFrames']))
    ?? num(pick(dObj, ['windowFrames', 'windowLengthFrames', 'window', 'window_frames']))
    ?? Math.round(rate * 0.1)));
  const windowMs = pick(marks, ['windowMs', 'windowMillis', 'window_ms'], pick(dObj, ['windowMs', 'windowMillis', 'window_ms']));
  const windowSec = pick(marks, ['windowSeconds', 'windowSec', 'window_seconds'], pick(dObj, ['windowSeconds', 'windowSec', 'window_seconds']));
  const resolvedWindow = windowMs != null ? Math.round((Number(windowMs) / 1000) * rate)
    : windowSec != null ? Math.round(Number(windowSec) * rate) : windowFrames;
  const hopFrames = Math.max(1, Math.round(num(pick(marks, ['hopFrames', 'hop_frames', 'hop', 'stepFrames', 'step_frames', 'windowHop']))
    ?? num(pick(dObj, ['hopFrames', 'hop', 'stepFrames', 'hop_frames'])) ?? resolvedWindow));
  const gateFloorDb = Number(pick(marks, [
    'gateFloorDb', 'gate_floor_db', 'sourceGateDb', 'source_gate_db', 'gateThresholdDb', 'gate_threshold_db',
    'floorDb', 'floor_db', 'gateDb', 'gate_db', 'sourceThresholdDb', 'thresholdDb', 'threshold_db', '门限',
  ]) ?? pick(dObj, ['gateFloorDb', 'gate_floor_db', 'sourceGateDb', 'gateThresholdDb', 'floorDb', 'floor_db']) ?? -34);

  const regionRaw = pick(marks, ['dialogueRegions', 'dialogue_regions', 'dialogueIntervals', 'dialogue_intervals', 'speechRegions', 'speech_regions', 'voiceRegions', 'dialogueRanges', 'dialogueSegments', 'dialogue_segments', '对白区间', '对白段'])
    ?? pick(dObj, ['regions', 'intervals', 'ranges', 'dialogue_regions']);
  let dialogueRegions = null;
  if (regionRaw !== undefined) {
    const list = Array.isArray(regionRaw) ? regionRaw : (regionRaw.intervals || []);
    dialogueRegions = mergeIntervals(list.map((v) => normalizeInterval(v, rate, topUnit, '对白区间')));
  }
  const explicitWindowsRaw = pick(marks, ['windows', 'measurementWindows', 'analysisWindows', '划窗']) ?? pick(dObj, ['windows', 'measurementWindows']);
  let explicitWindows = null;
  if (Array.isArray(explicitWindowsRaw) && explicitWindowsRaw.length) {
    explicitWindows = mergeIntervals(explicitWindowsRaw.map((v) => normalizeInterval(v, rate, topUnit, '测量窗')));
  }

  // ---- dialogue target RANGE (read back from the deliverable) ----
  let targetLowDb = null;
  let targetHighDb = null;
  const targetSpec = pick(marks, ['target', 'dialogueTarget', 'dialogue_target', 'targetRange', 'target_range', 'dialogueTargetRange', 'dialogue_target_range', 'targetDbRange', 'target_db_range', '对白目标', '目标范围']);
  if (Array.isArray(targetSpec) && targetSpec.length >= 2) {
    targetLowDb = Number(targetSpec[0]); targetHighDb = Number(targetSpec[1]);
  } else if (targetSpec && typeof targetSpec === 'object') {
    const lo = pick(targetSpec, ['lowDb', 'low_db', 'low', 'minDb', 'min_db', 'min', 'lo', 'targetLowDb', 'target_low_db', 'lower']);
    const hi = pick(targetSpec, ['highDb', 'high_db', 'high', 'maxDb', 'max_db', 'max', 'hi', 'targetHighDb', 'target_high_db', 'upper']);
    if (lo !== undefined && hi !== undefined) { targetLowDb = Number(lo); targetHighDb = Number(hi); }
    else {
      const t = num(pick(targetSpec, ['targetDb', 'target', 'midDb', 'centerDb']));
      const tol = num(pick(targetSpec, ['toleranceDb', 'rangeDb', 'halfRangeDb', 'tolerance', 'plusMinusDb']));
      if (t != null && tol != null) { targetLowDb = t - tol; targetHighDb = t + tol; }
      else if (t != null) { targetLowDb = targetHighDb = t; }
    }
  } else {
    const t = num(pick(marks, ['targetDb', 'dialogueTargetDb', 'targetMidDb']));
    const tol = num(pick(marks, ['targetToleranceDb', 'targetRangeHalfDb', 'toleranceDb']));
    if (t != null) { targetLowDb = t - (tol ?? 0); targetHighDb = t + (tol ?? 0); }
  }
  if (targetLowDb == null || targetHighDb == null) {
    // Fall back to the scaffold's single -18 dB target as a zero-width range.
    targetLowDb = targetHighDb = -18;
  }
  if (targetLowDb > targetHighDb) [targetLowDb, targetHighDb] = [targetHighDb, targetLowDb];
  const targetMidDb = (targetLowDb + targetHighDb) / 2;

  // ---- peak ceiling (optional; PCM16 int range is always enforced) ----
  const ceilingDbRaw = pick(marks, ['ceilingDb', 'ceiling_db', 'peakCeilingDb', 'peak_ceiling_db', 'peakLimitDb', 'peak_limit_db', 'ceiling', 'peakCeiling', 'peak_ceiling', '峰值上限', '峰值']);
  const ceilingDb = ceilingDbRaw == null ? null : Number(ceilingDbRaw);

  // ---- junction dual-channel code-difference limit (actual PCM codes) ----
  const jRaw = pick(marks, [
    'junctionMaxDeltaCodes', 'junction_max_delta_codes', 'maxJunctionDeltaCodes', 'max_junction_delta_codes',
    'junctionDeltaLimitCodes', 'junction_delta_limit_codes', 'junctionMaxCodeDelta',
    'maxCodeJumpCodes', 'max_code_jump_codes', 'maxAdjacentCodeDeltaCodes',
    'junctionMaxJump', 'codeJumpLimit', 'maxJumpCodes', 'max_jump_codes',
    'junctionDelta', 'junction_delta', 'maxCodeDelta', 'junctionCodeDelta',
    '交界码差上限', '双路码差上限', '码差上限',
  ]);
  const junctionMaxDeltaCodes = jRaw == null ? null : Math.max(0, Math.round(Number(jRaw)));

  // ---- finite gain choice grids ----
  const commonGainDb = gridFromSpec(
    pick(marks, ['commonGainDb', 'common_gain_db', 'commonGainCandidatesDb', 'common_gain_candidates_db', 'commonGainCandidates', 'commonGainGridDb', 'common_gain_grid_db', 'commonGain', 'common_gain', '共同增益', '共同增益候选']),
    Array.from({ length: 25 }, (_, i) => -12 + i), // integer dB -12..+12
    '共同增益',
  );
  const replacementGainDb = gridFromSpec(
    pick(marks, [
      'replacementGainDb', 'replacement_gain_db', 'replacementGainCandidatesDb', 'replacement_gain_candidates_db',
      'replacementGainGridDb', 'replacement_gain_grid_db', 'replacementGain', 'replacement_gain',
      'replaceGainDb', 'bedGainDb', 'bed_gain_db', 'bedReplacementGainDb', '替换增益', '替换增益候选',
    ]) ?? pick(marks, ['gainGridDb', 'gain_grid_db']),
    Array.from({ length: 31 }, (_, i) => -24 + i), // integer dB -24..+6
    '替换增益',
  );

  // ---- licensed bed start range (anchor s at the delete core start) ----
  let bedLicense = null;
  const bl = pick(marks, ['bedLicense', 'bed_license', 'bedStartRange', 'bed_start_range', 'licenseRange', 'license_range', 'licensedRange', 'bed', '底声许可']);
  if (bl && typeof bl === 'object') {
    const lo = pick(bl, ['startMin', 'start_min', 'start', 'startFrame', 'start_frame', 'lo', 'min', 'from']);
    const hi = pick(bl, ['startMax', 'start_max', 'end', 'endFrame', 'end_frame', 'hi', 'max', 'to']);
    const unit = pick(bl, ['unit', 'timeUnit']);
    if (lo !== undefined && hi !== undefined) {
      bedLicense = { startMin: unitToFrames(Number(lo), unit || topUnit, rate), startMax: unitToFrames(Number(hi), unit || topUnit, rate) };
    }
  }
  const bsm = pick(marks, ['bedStartMin', 'bed_start_min', 'licenseStartMin', 'license_start_min', 'bedAnchorMin', 'bed_anchor_min']);
  const bsx = pick(marks, ['bedStartMax', 'bed_start_max', 'licenseStartMax', 'license_start_max', 'bedAnchorMax', 'bed_anchor_max']);
  if (bsm != null || bsx != null) {
    bedLicense = {
      startMin: bsm != null ? unitToFrames(Number(bsm), topUnit, rate) : 0,
      startMax: bsx != null ? unitToFrames(Number(bsx), topUnit, rate) : (knownBedFrames ?? Number.POSITIVE_INFINITY),
    };
  }
  if (bedLicense && knownBedFrames != null) {
    bedLicense.startMax = Math.min(bedLicense.startMax, knownBedFrames);
  }

  const ramp = String(pick(marks, ['ramp', 'weightLaw', 'crossfade', '过渡曲线']) || 'linear').toLowerCase();

  return {
    schema: 'public-redaction-marks/1',
    declaredRate,
    timeUnit: topUnit,
    deletes,
    keeps,
    capLeft,
    capRight,
    windowFrames: resolvedWindow,
    hopFrames,
    gateFloorDb,
    dialogueRegions,
    explicitWindows,
    targetLowDb,
    targetHighDb,
    targetMidDb,
    ceilingDb,
    junctionMaxDeltaCodes,
    commonGainDb,
    replacementGainDb,
    bedLicense,
    ramp: ramp.includes('equal') ? 'equal-power' : 'linear',
    raw: marks,
  };
}
