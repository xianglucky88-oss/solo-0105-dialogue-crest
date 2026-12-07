// 精确 PCM16 WAV 读写：链路状态一律使用整型采样码（Int16Array），
// 不经过归一化浮点，保证“原料 -> 逐代实码 -> 末代 WAV”可逐字节复核。

export const PCM_MIN = -32768;
export const PCM_MAX = 32767;
// PCM16 负端点 -32768 的绝对值为 32768，即 0 dBFS 的全片绝对峰码上限。
export const PCM_FULLSCALE_PEAK = 32768;
export const CODE_OFFSET = 32768;

function fourCC(view, at) {
  let s = '';
  for (let i = 0; i < 4; i++) s += String.fromCharCode(view.getUint8(at + i));
  return s;
}

// 接受 ArrayBuffer 或 Node Buffer/Uint8Array（含池化偏移）。
function toDataView(input) {
  if (input instanceof ArrayBuffer) return new DataView(input);
  if (ArrayBuffer.isView(input)) return new DataView(input.buffer, input.byteOffset, input.byteLength);
  throw new Error('WAV 数据必须是 ArrayBuffer 或字节视图。');
}

// 严格读取 RIFF/WAVE PCM16（单/双声道）。块边界先于格式解析，
// 末尾样本不全（data 尺寸不是帧幅整倍数）一律拒绝。
export function readPcm16(input) {
  const view = toDataView(input);
  if (view.byteLength < 44 || fourCC(view, 0) !== 'RIFF' || fourCC(view, 8) !== 'WAVE') {
    throw new Error('原料不是 RIFF/WAVE 文件。');
  }
  const riffEnd = view.getUint32(4, true) + 8;
  if (riffEnd > view.byteLength || riffEnd < 12) throw new Error('WAV 容器长度无效。');

  let fmt = null;
  let data = null;
  for (let at = 12; at < riffEnd;) {
    if (at + 8 > riffEnd) throw new Error('WAV 区块头无效。');
    const key = fourCC(view, at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (body + size + (size % 2) > riffEnd) throw new Error('WAV 区块长度无效。');
    if (key === 'fmt ') {
      if (size < 16) throw new Error('WAV 缺少格式区块。');
      fmt = {
        format: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        rate: view.getUint32(body + 4, true),
        byteRate: view.getUint32(body + 8, true),
        blockAlign: view.getUint16(body + 12, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (key === 'data') {
      data = { body, size };
    }
    at = body + size + (size % 2);
  }
  if (!fmt) throw new Error('WAV 缺少格式区块。');
  if (!data) throw new Error('WAV 缺少 data 区块。');
  if (fmt.format !== 1 || fmt.bits !== 16 || ![1, 2].includes(fmt.channels)) {
    throw new Error('仅接受单声道或立体声 PCM16 WAV。');
  }
  if (fmt.rate < 8000 || fmt.rate > 96000) throw new Error('采样率须在 8–96 kHz。');
  const stride = fmt.channels * 2;
  if (fmt.blockAlign !== stride || fmt.byteRate !== fmt.rate * stride) {
    throw new Error('WAV 帧幅/字节率与 PCM16 声道数不一致。');
  }
  if (data.size % stride !== 0) throw new Error('WAV 数据末尾样本不全，拒绝截断输入。');
  const frames = data.size / stride;
  if (!frames || frames > fmt.rate * 120) throw new Error('录音时长须在 0–120 秒内。');

  const codes = new Int16Array(frames * fmt.channels);
  for (let i = 0; i < codes.length; i++) codes[i] = view.getInt16(data.body + i * 2, true);
  return { rate: fmt.rate, channels: fmt.channels, frames, codes, dataSize: data.size };
}

// 把整型码直接写成标准 44 字节头的 PCM16 立体声/单声道 WAV（不做任何二次量化）。
export function writePcm16Wav({ rate, channels, codes }) {
  if (channels !== 1 && channels !== 2) throw new Error('仅支持单/双声道写出。');
  const dataBytes = codes.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const text = (at, s) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < codes.length; i++) view.setInt16(44 + i * 2, codes[i], true);
  return Buffer.from(buffer);
}

// 半档舍入：恰好落在两码中点时远离零（正数向上、负数向下）。
export function roundTiesAwayFromZero(value) {
  return value >= 0 ? Math.floor(value + 0.5) : Math.ceil(value - 0.5);
}

// 把一个增益档位（dB，位于公开步长网格上）转成精确乘法系数。
export function dbToMultiplier(db) {
  return Math.pow(10, db / 20);
}

// 依公开步长把任意 dB 值取到最近档码；半步（网格中点）远离零；再按上下界截平。
export function quantizeGainDb(requestedDb, stepDb, minDb, maxDb) {
  if (!(stepDb > 0)) throw new Error('增益公开步长必须为正数。');
  const rawIndex = requestedDb / stepDb;
  // 网格以 0 为锚点；中点舍入远离零。
  const index = rawIndex >= 0 ? Math.floor(rawIndex + 0.5) : Math.ceil(rawIndex - 0.5);
  let db = index * stepDb;
  if (db < minDb) db = minDb;
  if (db > maxDb) db = maxDb;
  return Number(db.toFixed(12));
}

// 生成有限档：[minDb, maxDb] 上按公开步长排列的全部档码（含端点，容差对齐）。
export function buildTiers(ladder) {
  const { stepDb, minDb, maxDb } = ladder;
  if (![stepDb, minDb, maxDb].every(Number.isFinite) || stepDb <= 0 || minDb > maxDb) {
    throw new Error('增益档位定义无效。');
  }
  const tiers = [];
  const count = Math.round((maxDb - minDb) / stepDb);
  for (let k = 0; k <= count; k++) {
    const db = Number((minDb + k * stepDb).toFixed(12));
    if (db > maxDb + 1e-9) break;
    tiers.push({ index: k, db, multiplier: dbToMultiplier(db) });
  }
  if (tiers.length < 1) throw new Error('增益有限档为空。');
  return tiers;
}
