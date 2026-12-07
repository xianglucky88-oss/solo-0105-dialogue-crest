// Strict, dependency-free mono PCM16 WAV codec.
// The processing contract is sample-frame exact: mono means one Int16 code per frame.

export class WavError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WavError';
  }
}

function fourCc(view, at) {
  return String.fromCharCode(
    view.getUint8(at),
    view.getUint8(at + 1),
    view.getUint8(at + 2),
    view.getUint8(at + 3),
  );
}

function requireAscii(view, at, expected) {
  if (at + expected.length > view.byteLength) throw new WavError('WAV 文件头不完整。');
  for (let i = 0; i < expected.length; i += 1) {
    if (view.getUint8(at + i) !== expected.charCodeAt(i)) {
      throw new WavError(`WAV 标识错误：需要 ${expected}。`);
    }
  }
}

/**
 * Parse a mono PCM16 WAV into exact integer sample codes.
 * @param {ArrayBuffer|Buffer|Uint8Array} input
 * @returns {{rate:number, frames:number, samples:Int16Array}}
 */
export function readMonoPcm16Wav(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 44) throw new WavError('WAV 数据长度无效。');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  requireAscii(view, 0, 'RIFF');
  requireAscii(view, 8, 'WAVE');

  const riffSize = view.getUint32(4, true);
  const riffEnd = riffSize + 8;
  if (riffEnd > bytes.byteLength || riffSize < 36) {
    throw new WavError('WAV RIFF 块长度无效或输入被截断。');
  }

  const chunks = new Map();
  let at = 12;
  while (at + 8 <= riffEnd) {
    const id = fourCc(view, at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    const paddedEnd = body + size + (size & 1);
    if (body + size > riffEnd || paddedEnd > riffEnd) {
      throw new WavError(`WAV 区块 ${id} 长度越界或输入被截断。`);
    }
    if (chunks.has(id) && (id === 'fmt ' || id === 'data')) {
      throw new WavError(`WAV 包含重复的 ${id} 区块。`);
    }
    chunks.set(id, { body, size });
    at = paddedEnd;
  }

  const fmt = chunks.get('fmt ');
  const data = chunks.get('data');
  if (!fmt) throw new WavError('WAV 缺少 fmt 区块。');
  if (!data) throw new WavError('WAV 缺少 data 区块。');
  if (fmt.size < 16) throw new WavError('WAV fmt 区块长度无效。');

  const formatTag = view.getUint16(fmt.body, true);
  const channels = view.getUint16(fmt.body + 2, true);
  const rate = view.getUint32(fmt.body + 4, true);
  const byteRate = view.getUint32(fmt.body + 8, true);
  const blockAlign = view.getUint16(fmt.body + 12, true);
  const bitsPerSample = view.getUint16(fmt.body + 14, true);

  if (formatTag !== 1) throw new WavError('仅支持未压缩 PCM WAV。');
  if (channels !== 1) throw new WavError(`任务要求单声道，实际为 ${channels} 声道。`);
  if (bitsPerSample !== 16) throw new WavError('仅支持 PCM16。');
  if (blockAlign !== 2) throw new WavError('PCM16 单声道帧幅长必须为 2 字节。');
  if (byteRate !== rate * blockAlign) throw new WavError('WAV 字节率与格式参数不一致。');
  if (!Number.isInteger(rate) || rate < 1 || rate > 384000) {
    throw new WavError('WAV 采样率无效。');
  }
  if (data.size % 2 !== 0) throw new WavError('WAV data 末尾缺少完整 PCM16 样本。');

  const frames = data.size / 2;
  if (frames === 0) throw new WavError('WAV 不包含音频帧。');

  const samples = new Int16Array(frames);
  for (let i = 0; i < frames; i += 1) {
    samples[i] = view.getInt16(data.body + i * 2, true);
  }
  return { rate, frames, samples };
}

/** Write a canonical 44-byte-header mono PCM16 WAV from exact integer codes. */
export function writeMonoPcm16Wav(samples, rate) {
  if (!(samples instanceof Int16Array)) throw new WavError('WAV 写入需要 Int16Array 样本码。');
  if (!Number.isInteger(rate) || rate < 1 || rate > 384000) throw new WavError('WAV 采样率无效。');

  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const text = (at, value) => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(at + i, value.charCodeAt(i));
  };

  text(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i += 1) view.setInt16(44 + i * 2, samples[i], true);
  return new Uint8Array(buffer);
}
