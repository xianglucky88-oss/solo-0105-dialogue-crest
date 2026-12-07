// 同帧三种听法：原声母带、成品（含公共增益）、原强度串声（仅串声码，不含母带节目）。
// 校验帧在成品与串声中均为静音；三者帧数、声道完全一致，可同帧切听。
import {wave} from './wave.js';
import {codeToSample} from './pcm-codes.js';

export function listeningBuffers(order, solution, rendered) {
  const original = wave(order.master);
  const product = wave({rate: order.master.rate, frames: order.totalFrames, count: order.master.count, samples: rendered.samples});
  const bleedSamples = Float32Array.from(rendered.crosstalk, codeToSample);
  const bleedOnly = wave({rate: order.master.rate, frames: order.totalFrames, count: order.master.count, samples: bleedSamples});
  return {original, product, bleedOnly};
}
