// 对白迁移：合成与声差度量。
// 所有样点均为满幅归一化值（PCM16 解码后为 int16 / 32768），与 domain/decode.js 同一时基约定。

export const PCM16_FULL_SCALE = 32768;

/** 四舍五入（半值向上）：半开长度 = roundHalfUp(原帧数 * 倍率)。 */
export function roundHalfUp(value) {
  return Math.floor(Number(value) + 0.5);
}

/** 新段半开帧数：原帧数 N 乘有限正倍率 m 后四舍五入。 */
export function segmentLength(frames, multiplier) {
  const n = Number(frames);
  const m = Number(multiplier);
  if (!Number.isInteger(n) || n <= 0) throw new Error('旧句原帧数必须是正整数。');
  if (!Number.isFinite(m) || m <= 0) throw new Error('时长倍率必须是有限正数。');
  return roundHalfUp(n * m);
}

/**
 * 按倍率线性读取旧句并生成新段。
 *
 * 输出第 j 帧对应旧句内坐标 p = j / m（首帧对齐）；相邻旧样之间线性插值；
 * 读取坐标越过旧句末样（下标 N-1）时沿用末样。各声道使用同一标量增益。
 *
 * @param {{rate:number,count:number,samples:Float32Array}} oldAudio 旧片整段音频
 * @param {{start:number,frames:number}} sentence 旧句身份区间（start 为旧片首帧）
 * @param {number} multiplier 时长倍率 m
 * @param {number} gain 正增益 g，各声道相同
 * @returns {{rate:number,count:number,frames:number,samples:Float32Array}}
 */
export function synthesizeSegment(oldAudio, sentence, multiplier, gain) {
  const n = sentence.frames;
  const m = Number(multiplier);
  const g = Number(gain);
  if (!Number.isFinite(m) || m <= 0) throw new Error('时长倍率必须是有限正数。');
  if (!Number.isFinite(g) || g <= 0) throw new Error('迁移增益必须是正有限数。');
  const length = segmentLength(n, m);
  const channels = oldAudio.count;
  const output = new Float32Array(length * channels);
  const first = sentence.start;
  const lastIndex = n - 1;
  for (let j = 0; j < length; j++) {
    const position = j / m;
    let leftIndex = Math.floor(position);
    let fraction = position - leftIndex;
    if (position >= lastIndex) {
      // 越末沿用末样（含恰好落在末样的情形）。
      leftIndex = lastIndex;
      fraction = 0;
    } else if (leftIndex < 0) {
      leftIndex = 0;
      fraction = 0;
    }
    const frameA = first + leftIndex;
    const frameB = first + Math.min(leftIndex + 1, lastIndex);
    for (let channel = 0; channel < channels; channel++) {
      const a = oldAudio.samples[frameA * channels + channel];
      const b = oldAudio.samples[frameB * channels + channel];
      output[j * channels + channel] = (a + (b - a) * fraction) * g;
    }
  }
  return {rate: oldAudio.rate, count: channels, frames: length, samples: output};
}

/** 满幅归一化样点均方差（对全部交错声道样点取平均）。 */
export function meanSquaredError(audioA, audioB) {
  const a = audioA.samples;
  const b = audioB.samples;
  if (a.length !== b.length) {
    throw new Error(`声差比较长度不一致：${a.length} 对 ${b.length} 个样点。`);
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const delta = a[i] - b[i];
    sum += delta * delta;
  }
  return sum / a.length;
}

/** 把音频按帧切成 [start,end) 的连续段（声道排列与原片一致）。 */
export function sliceFrames(audio, start, end) {
  if (start < 0 || end > audio.frames || end <= start) {
    throw new Error(`切片区间越界：[${start}, ${end}) / ${audio.frames} 帧。`);
  }
  const frames = end - start;
  const samples = new Float32Array(frames * audio.count);
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < audio.count; channel++) {
      samples[frame * audio.count + channel] =
        audio.samples[(start + frame) * audio.count + channel];
    }
  }
  return {rate: audio.rate, count: audio.count, frames, samples};
}
