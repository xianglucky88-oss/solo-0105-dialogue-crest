// 参考窗 / 对白窗的原录样本测量：RMS、样本峰、触满幅检测。
// 音频结构与 domain/decode.js 一致：{ samples: Float32Array(交错), frames, count, rate }。

// PCM16 满幅判定阈值：int16 的 +32767 / -32768 归一化后分别为 32767/32768 与 -1。
export const FULL_SCALE = 32767 / 32768;
const FULL_SCALE_EPS = 1e-12;

export function channelSampleIndex(audio, frame, channel) {
  return frame * audio.count + channel;
}

// 测量某一声道 [start, end) 帧区间内的原录样本。
export function measureChannel(audio, channel, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > audio.frames) {
    throw new Error(`测量区间无效：声道 ${channel}，帧 [${start}, ${end})，录音共 ${audio.frames} 帧。`);
  }
  if (channel < 0 || channel >= audio.count) throw new Error(`声道编号超出录音声道数：${channel}`);

  const count = (end - start); // 每帧每声道一个样本
  let sumSquares = 0;
  let peak = 0;
  let peakFrame = start;
  let fullScale = false;
  let nonzero = false;

  for (let frame = start; frame < end; frame++) {
    const value = audio.samples[frame * audio.count + channel];
    const abs = Math.abs(value);
    sumSquares += value * value;
    if (abs > peak) { peak = abs; peakFrame = frame; }
    if (abs >= FULL_SCALE - FULL_SCALE_EPS) fullScale = true;
    if (value !== 0) nonzero = true;
  }

  const rms = Math.sqrt(sumSquares / count);
  return {
    channel, start, end, frames: end - start, sampleCount: count,
    sumSquares, rms,
    peak, peakFrame, peakChannel: channel,
    fullScale, zeroRms: sumSquares === 0 || !nonzero,
  };
}

// 测量跨多个声道的同一帧区间（共享对白窗按全部指定声道合池）。
export function measureChannels(audio, channels, start, end) {
  const parts = channels.map(c => measureChannel(audio, c, start, end));
  const sampleCount = parts.reduce((acc, p) => acc + p.sampleCount, 0);
  const sumSquares = parts.reduce((acc, p) => acc + p.sumSquares, 0);
  let peak = 0, peakFrame = start, peakChannel = channels[0], fullScale = false;
  for (const p of parts) {
    if (p.peak > peak) { peak = p.peak; peakFrame = p.peakFrame; peakChannel = p.peakChannel; }
    fullScale = fullScale || p.fullScale;
  }
  return {
    channels: [...channels], start, end, frames: end - start, sampleCount,
    sumSquares, rms: Math.sqrt(sumSquares / sampleCount),
    peak, peakFrame, peakChannel, fullScale, zeroRms: sumSquares === 0,
  };
}

// 整段双路实样本峰（恢复后的浮点音频也用同一函数）。
export function wholePeak(audio) {
  let peak = 0;
  let index = 0;
  for (let i = 0; i < audio.samples.length; i++) {
    const abs = Math.abs(audio.samples[i]);
    if (abs > peak) { peak = abs; index = i; }
  }
  return {
    value: peak,
    frame: Math.floor(index / audio.count),
    channel: index % audio.count,
    sampleIndex: index,
  };
}
