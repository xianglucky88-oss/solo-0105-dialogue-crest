// Self-contained PCM16 RIFF/WAV codec used by the public-redaction solver.
// Convention matches domain/quantize.js + domain/wave.js:
//   decode: code / 32768 -> Float32 (so -32768 maps to -1)
//   encode: Math.round(v * 32768), clamped to [-32768, 32767]
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function pcm16Code(value) {
  const code = Math.round(value * 32768);
  if (code > 32767) return 32767;
  if (code < -32768) return -32768;
  return code;
}

export function readWavBuffer(buffer, label = 'WAV') {
  const view = buffer instanceof ArrayBuffer ? new DataView(buffer) : new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (view.byteLength < 12) throw new Error(`${label}: 文件过短，不是 RIFF/WAVE。`);
  const four = (at) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
  if (four(0) !== 'RIFF' || four(8) !== 'WAVE') throw new Error(`${label}: 缺少 RIFF/WAVE 标识。`);
  const riffSize = view.getUint32(4, true);
  const declaredEnd = 8 + riffSize;
  if (declaredEnd > view.byteLength) throw new Error(`${label}: RIFF 长度超出文件（截断输入）。`);

  let fmt = null;
  let data = null;
  let at = 12;
  while (at + 8 <= declaredEnd) {
    const key = four(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (body + size > declaredEnd) throw new Error(`${label}: 区块 ${key} 长度越界（截断输入）。`);
    if (key === 'fmt ') {
      if (size < 16) throw new Error(`${label}: fmt 区块过短。`);
      const formatCode = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const rate = view.getUint32(body + 4, true);
      const blockAlign = view.getUint16(body + 12, true);
      const bits = view.getUint16(body + 14, true);
      fmt = { formatCode, channels, rate, blockAlign, bits };
    } else if (key === 'data') {
      data = { body, size };
    }
    at = body + size + (size & 1); // chunks are word-aligned
  }
  if (!fmt) throw new Error(`${label}: 缺少 fmt 区块。`);
  if (!data) throw new Error(`${label}: 缺少 data 区块。`);
  if (fmt.formatCode !== 1) throw new Error(`${label}: 只接受 PCM（format=1），收到 format=${fmt.formatCode}。`);
  if (fmt.bits !== 16) throw new Error(`${label}: 只接受 16-bit PCM，收到 ${fmt.bits} bit。`);
  if (fmt.channels !== 2) throw new Error(`${label}: 任务要求双声道，收到 ${fmt.channels} 声道。`);
  const stride = fmt.channels * 2;
  if (fmt.blockAlign !== stride) throw new Error(`${label}: blockAlign 与声道/位深不符。`);
  if (data.size % stride !== 0) throw new Error(`${label}: data 长度不是完整采样帧（末尾样本不全）。`);
  const frames = data.size / stride;
  if (frames <= 0) throw new Error(`${label}: 没有采样帧。`);
  const codes = new Int16Array(frames * fmt.channels);
  for (let i = 0; i < codes.length; i++) codes[i] = view.getInt16(data.body + i * 2, true);
  const samples = new Float32Array(codes.length);
  for (let i = 0; i < codes.length; i++) samples[i] = codes[i] / 32768;
  return { rate: fmt.rate, channels: fmt.channels, frames, codes, samples, label };
}

// Load a PCM16 WAV from disk (the Buffer's backing ArrayBuffer may be pooled,
// so slice to the exact byte range before building the DataView).
export function loadWavFile(path) {
  const buf = readFileSync(path);
  return readWavBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), path);
}

export function writeWavBuffer({ rate, channels, frames, codes }) {
  const dataBytes = frames * channels * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const text = (at, s) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, dataBytes, true);
  const out = new Int16Array(buffer, 44, frames * channels);
  out.set(codes);
  return buffer;
}

export function writeWavFile(path, audio) {
  const buffer = writeWavBuffer(audio);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, Buffer.from(buffer));
  renameSync(tmp, path);
}

export function codesFromSamples(samples) {
  const codes = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) codes[i] = pcm16Code(samples[i]);
  return codes;
}
