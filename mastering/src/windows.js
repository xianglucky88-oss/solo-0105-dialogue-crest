// 工单分区 -> 同路合并 -> 划窗。
// 严格沿用仓库现有规则（domain/regions.js 的重叠合并与 domain/windows.js 的
// 0.1s 连续块），唯一新增是“逐区标讲话声道”：先按声道分组，再各自合并划窗，
// 两路完全独立，声道身份（0=左、1=右）全程固定。

export function secondsToFrame(seconds, rate) {
  return Math.round(seconds * rate); // 与 domain/sample-meta.js boundary 相同
}

// 校验并解析工单区域；返回按声道分组、已按现有规则合并的区间（帧单位）。
export function buildChannelRegions(order, audio) {
  const { rate, frames, channels } = audio;
  if (channels !== 2) throw new Error('本工单要求双声道节目。');
  if (!Array.isArray(order.regions) || order.regions.length === 0) {
    throw new Error('工单没有逐区对白标记。');
  }
  if (order.regions.length > 100) throw new Error('最多支持 100 段对白。');

  const byChannel = new Map([[0, []], [1, []]]);
  order.regions.forEach((row, i) => {
    const speaker = row.speaker === 'L' || row.speaker === 'left' ? 0
      : row.speaker === 'R' || row.speaker === 'right' ? 1
      : Number(row.speaker);
    if (speaker !== 0 && speaker !== 1) throw new Error(`第 ${i + 1} 区讲话声道标记无效。`);
    const start = secondsToFrame(row.startSeconds, rate);
    const end = secondsToFrame(row.endSeconds, rate);
    if (!Number.isFinite(row.startSeconds) || !Number.isFinite(row.endSeconds) || start >= end) {
      throw new Error(`第 ${i + 1} 区区间长度为零或时间无效。`);
    }
    if (end > frames) throw new Error(`第 ${i + 1} 区区间超出文件结尾，按现有规则拒绝。`);
    byChannel.get(speaker).push({ id: row.id ?? `r${i + 1}`, start, end });
  });

  const mergedByChannel = new Map();
  for (const c of [0, 1]) {
    const rows = byChannel.get(c).sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [];
    for (const row of rows) {
      const tail = merged.at(-1);
      // 现有合并规则：相交或首尾相接即并入同一段，重叠只测一次。
      if (tail && row.start <= tail.end) tail.end = Math.max(tail.end, row.end);
      else merged.push({ ...row });
    }
    mergedByChannel.set(c, merged);
  }
  return mergedByChannel;
}

// 与 domain/windows.js 同构：从每个合并段起点按 stepFrames 切块，末块截到段尾。
export function chunkWindows(mergedRegions, rate, stepSeconds = 0.1) {
  const stepFrames = Math.round(rate * stepSeconds);
  const windows = [];
  for (const region of mergedRegions) {
    for (let start = region.start; start < region.end; start += stepFrames) {
      const end = Math.min(start + stepFrames, region.end);
      windows.push({ start, end, regionId: region.id });
    }
  }
  return windows;
}

// 为两路分别生成窗列表，并给每个窗打上所属讲话声道。
export function buildChannelWindows(order, audio) {
  const merged = buildChannelRegions(order, audio);
  const stepSeconds = order.window?.stepSeconds ?? 0.1;
  const result = new Map();
  for (const c of [0, 1]) {
    const regions = merged.get(c);
    const windows = chunkWindows(regions, audio.rate, stepSeconds).map((w, i) => ({
      ...w, channel: c, index: i,
    }));
    result.set(c, { regions, windows });
  }
  return result;
}
