// 迁移流程专用 PCM16 WAV 读写。
// 写入与 domain/wave.js 完全同一封装（满幅归一化、pcm16 四舍五入限幅）；
// 读取复用 RIFF 分块与格式校验，但不套用刻度台 120 秒演示上限。

import {chunks} from './chunks.js';
import {format} from './format.js';
import {wave} from './wave.js';

export function readPcm16(input) {
  let buffer;
  let byteOffset = 0;
  if (input instanceof ArrayBuffer) {
    buffer = input;
  } else if (ArrayBuffer.isView(input)) {
    buffer = input.buffer;
    byteOffset = input.byteOffset;
  } else if (input && typeof input === 'object' && input.buffer instanceof ArrayBuffer) {
    buffer = input.buffer;
    byteOffset = input.byteOffset ?? 0;
  } else {
    throw new Error('无法识别的 WAV 数据。');
  }
  const byteLength = input instanceof ArrayBuffer ? input.byteLength : input.byteLength;
  const view = new DataView(buffer, byteOffset, byteLength);
  const sections = chunks(view);
  const spec = format(view, sections.get('fmt '));
  const pcm = sections.get('data');
  if (!pcm || pcm.size % spec.stride !== 0) {
    throw new Error('WAV 数据未按完整采样帧排列。');
  }
  const frames = pcm.size / spec.stride;
  if (frames <= 0) throw new Error('WAV 没有音频帧。');
  const samples = new Float32Array(frames * spec.count);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = view.getInt16(pcm.body + i * 2, true) / 32768;
  }
  return {rate: spec.rate, frames, count: spec.count, samples};
}

/** 把音频形状编码为 PCM16 WAV ArrayBuffer（同采样率、同声道）。 */
export function writePcm16(audio) {
  return wave(audio);
}
