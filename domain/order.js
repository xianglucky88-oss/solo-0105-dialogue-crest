import {toCodes} from './pcm-codes.js';

// 解析并校验一份串声工单。
// 输入结构（全部帧以母带时基为基准）：
// {
//   master: 音频对象 {rate,frames,count,samples}
//   references: [{id, audio 单声道}, ...]          同起点、同采样率的 PCM16 隔离参考
//   checks: [{frame, channel, code}, ...]          无节目校验帧上的回读串声码
//   switchRanges: [[start,end], ...]               各次换线的候选帧范围（含端点）
//   gate: {windowFrames, floorDb}                  窗长与门限（dBFS RMS）
//   targetDb, gainTiers:[{db}|{linear}], delayMax
//   tolerance: 整数码容差（默认 0，即严格相等）
// }
export function parseOrder(order) {
  if (!order || typeof order !== 'object') throw new Error('工单为空或格式无效。');
  const master = order.master;
  if (!master || !Number.isInteger(master.frames) || master.frames <= 0) throw new Error('工单缺少对白母带。');
  if (![1, 2].includes(master.count)) throw new Error('母带须为单声道或双声道 PCM。');
  const masterCodes = toCodes(master);

  const references = parseReferences(order.references, master);
  const switchRanges = parseSwitchRanges(order.switchRanges, master.frames);
  const checkFrames = parseChecks(order.checks, master);
  const gate = parseGate(order.gate, master.frames);
  const targetDb = parseNumber(order.targetDb, '对白目标 dB');
  const gainTiers = parseTiers(order.gainTiers, '公共增益档');
  // 接线增益档可单独指定；缺省与公共增益档同集合。
  const routeTiers = parseTiers(order.routeTiers ?? order.gainTiers, '接线增益档');
  const delayMax = parseNonNegInt(order.delayMax, '最大延迟');
  const tolerance = order.tolerance === undefined ? 0 : parseNonNegInt(order.tolerance, '码容差');
  const checkSet = new Set(checkFrames.map(row => row.frame));
  for (const frame of checkSet) {
    for (let channel = 0; channel < master.count; channel++) {
      if (masterCodes[frame * master.count + channel] !== 0) throw new Error(`帧 ${frame} 不是无节目校验帧（母带存在非零码）。`);
    }
  }
  return {
    master, masterCodes, references, switchRanges, checkFrames, checkSet,
    gate, targetDb, gainTiers, routeTiers, delayMax, tolerance,
    segmentCount: switchRanges.length + 1, totalFrames: master.frames,
  };
}

function parseReferences(input, master) {
  if (!Array.isArray(input) || input.length === 0) throw new Error('工单至少需要一条隔离参考。');
  const seen = new Set();
  return input.map((entry, index) => {
    const id = entry.id ?? `参考${index + 1}`;
    if (seen.has(id)) throw new Error(`参考标识重复：${id}。`);
    seen.add(id);
    const audio = entry.audio;
    if (!audio || audio.count !== 1) throw new Error(`参考 ${id} 须为 PCM16 单声道。`);
    if (audio.rate !== master.rate) throw new Error(`参考 ${id} 采样率与母带不一致。`);
    if (audio.frames !== master.frames) throw new Error(`参考 ${id} 与母带帧数不同，起点或长度未对齐。`);
    return {id, audio, codes: toCodes(audio)};
  });
}

function parseSwitchRanges(input, frames) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error('换线候选帧范围须为数组。');
  let last = -1;
  return input.map((range, index) => {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isInteger))
      throw new Error(`第 ${index + 1} 个换线范围须为 [起点帧, 终点帧]。`);
    const [start, end] = range;
    if (start < 0 || end >= frames || start > end) throw new Error(`第 ${index + 1} 个换线范围越过母带边界。`);
    if (start <= last) throw new Error('换线候选范围须严格递增且互不重叠。');
    last = end;
    return [start, end];
  });
}

function parseChecks(input, master) {
  if (input === undefined || input === null) return []; // 允许撤空后重判，由求解器判不可交
  if (!Array.isArray(input)) throw new Error('校验帧须为数组。');
  const rows = [];
  const seen = new Set();
  for (const row of input) {
    const frame = parseNonNegInt(row.frame, '校验帧位置');
    if (frame >= master.frames) throw new Error('校验帧越过母带结尾。');
    const channel = parseNonNegInt(row.channel, '校验帧声道');
    if (channel >= master.count) throw new Error('校验帧声道超出母带声道数。');
    if (!Number.isInteger(row.code) || row.code < -32768 || row.code > 32767)
      throw new Error('校验码须为 PCM16 整数码。');
    const key = `${frame}:${channel}`;
    if (seen.has(key)) throw new Error(`校验帧重复：${key}。`);
    seen.add(key);
    rows.push({frame, channel, code: row.code});
  }
  return rows.sort((a, b) => a.frame - b.frame || a.channel - b.channel);
}

function parseGate(input, frames) {
  if (!input) throw new Error('工单缺少测量窗参数。');
  const windowFrames = parseNonNegInt(input.windowFrames, '窗长');
  if (windowFrames <= 0 || windowFrames > frames) throw new Error('测量窗长无效。');
  const floorDb = parseNumber(input.floorDb, '门限 dB');
  return {windowFrames, floorDb};
}

function parseTiers(input, label) {
  if (!Array.isArray(input) || input.length === 0) throw new Error(`工单缺少非负整数${label}。`);
  const tiers = input.map((entry, index) => {
    if (entry && Number.isFinite(entry.db)) {
      if (entry.db < 0) throw new Error(`第 ${index + 1} 档增益不得为负。`);
      return {db: entry.db, linear: Math.pow(10, entry.db / 20)};
    }
    if (entry && Number.isInteger(entry.linear) && entry.linear >= 0) {
      return {db: 20 * Math.log10(entry.linear === 0 ? 1 : entry.linear), linear: entry.linear};
    }
    throw new Error(`第 ${index + 1} 档增益须为非负整数档（dB 或整数线性档）。`);
  });
  const keys = new Set(tiers.map(tier => tier.linear));
  if (keys.size !== tiers.length) throw new Error('增益档存在重复。');
  return tiers;
}

function parseNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label}须为非负整数。`);
  return value;
}
function parseNumber(value, label) {
  if (!Number.isFinite(value)) throw new Error(`${label}须为有限数值。`);
  return value;
}
