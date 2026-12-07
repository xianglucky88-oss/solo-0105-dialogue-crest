// 测量窗：按工单窗长切片，校验帧既不贡献能量也不贡献分母；落在校验帧上的空窗不取。
export function measureWindows(order, outputSamples) {
  const {windowFrames} = order.gate;
  const records = [];
  for (let start = 0; start < order.totalFrames; start += windowFrames) {
    const end = Math.min(start + windowFrames, order.totalFrames);
    let sum = 0;
    let denominator = 0;
    for (let frame = start; frame < end; frame++) {
      if (order.checkSet.has(frame)) continue; // 校验帧不计能量与分母
      for (let channel = 0; channel < order.master.count; channel++) {
        sum += outputSamples[frame * order.master.count + channel] ** 2;
        denominator++;
      }
    }
    if (denominator === 0) {
      records.push({start, end, sum: 0, denominator: 0, rms: 0, dB: null, accepted: false}); // 空窗不取
      continue;
    }
    const rms = Math.sqrt(sum / denominator);
    const dB = rms > 0 ? 20 * Math.log10(rms) : null;
    records.push({start, end, sum, denominator, rms, dB, accepted: dB !== null && dB >= order.gate.floorDb});
  }
  return records;
}

// 汇总通过门限的有效窗；无有效窗返回 null（上层停交）。
export function effectiveMeasurement(records) {
  const active = records.filter(record => record.accepted);
  if (active.length === 0) return null;
  let sum = 0;
  let denominator = 0;
  for (const record of active) {sum += record.sum; denominator += record.denominator;}
  const rms = Math.sqrt(sum / denominator);
  return {rms, dB: rms > 0 ? 20 * Math.log10(rms) : -Infinity, frames: active.length, active};
}
