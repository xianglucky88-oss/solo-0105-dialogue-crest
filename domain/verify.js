// 验回 WAV：先报工单能否交件；能交再验采样率、帧数、声道及全片实码。
// 形制错误立即报形制；形制正确但实码不符报首个差帧及声道。
import {processTicket} from './ticket.js';
import {decode} from './decode.js';
import {toCodes} from './pcm-codes.js';

export function verifyReturnedWav(rawOrder, wavBuffer, options = {}) {
  // 第一步：当前工单可交性。
  const expected = processTicket(rawOrder, options);
  if (!expected.deliverable) {
    return {passed: false, stage: 'deliverability', deliverable: false, status: expected.status, reason: expected.reason};
  }
  // 第二步：形制（解码即覆盖 RIFF/PCM16/完整帧等校验）。
  let returned;
  try {
    returned = decode(wavBuffer);
  } catch (error) {
    return {passed: false, stage: 'format', deliverable: true, formatError: error.message};
  }
  const shape = [
    ['rate', returned.rate, expected.output.rate],
    ['frames', returned.frames, expected.output.frames],
    ['channels', returned.count, expected.output.count],
  ];
  for (const [name, actual, wanted] of shape) {
    if (actual !== wanted) return {passed: false, stage: 'format', deliverable: true, formatError: `形制错误：${name} 为 ${actual}，应为 ${wanted}。`};
  }
  // 第三步：全片逐样本实码比对，报首个差帧及声道。
  const actualCodes = toCodes(returned);
  const wantedCodes = expected.gain.codes;
  for (let i = 0; i < wantedCodes.length; i++) {
    if (actualCodes[i] !== wantedCodes[i]) {
      return {
        passed: false, stage: 'samples', deliverable: true,
        firstDifference: {frame: Math.floor(i / returned.count), channel: i % returned.count, actual: actualCodes[i], expected: wantedCodes[i]},
      };
    }
  }
  return {passed: true, stage: 'samples', deliverable: true, frames: returned.frames, channels: returned.count, rate: returned.rate};
}
