// 迁移流程的内置合成夹具（浏览器与 Node 共用，无 Node 依赖）。
// 新片“真实落点”处用与规格相同的合成公式生成段并经 PCM16 量化写入，
// 因而正确候选的 MSE 应只有量化底噪量级，诱饵候选则是明显不同的信号。

import {wave} from './wave.js';
import {decode} from './decode.js';
import {pcm16} from './quantize.js';
import {synthesizeSegment} from './migrate-synth.js';

export const FIXTURE_RATE = 16000;
export const FIXTURE_CHANNELS = 2;

function toneRange(samples, start, frames, spec) {
  const {freq, amplitude, phase = 0, balance = 0.9} = spec;
  for (let j = 0; j < frames; j++) {
    const frame = start + j;
    const t = frame / FIXTURE_RATE;
    const envelope = 0.85 + 0.15 * Math.sin((Math.PI * j) / frames);
    const left = amplitude * envelope * Math.sin(2 * Math.PI * freq * t + phase);
    const right = amplitude * balance * envelope * Math.sin(2 * Math.PI * freq * t + phase + 0.25);
    samples[frame * FIXTURE_CHANNELS] = left;
    samples[frame * FIXTURE_CHANNELS + 1] = right;
  }
}

function audioFromSamples(samples, frames) {
  return decode(wave({rate: FIXTURE_RATE, count: FIXTURE_CHANNELS, frames, samples}));
}

/** 把一段合成结果按 PCM16 量化后的满幅归一化值写入目标音频。 */
function placeQuantized(targetSamples, frame, segment) {
  for (let i = 0; i < segment.samples.length; i++) {
    targetSamples[frame * FIXTURE_CHANNELS + i] = pcm16(segment.samples[i]) / 32768;
  }
}

/**
 * 主夹具：4 句、每句多个候选（含唯一真实落点与冲突/远位诱饵），
 * 真实落点在新片中按工单倍率/增益存在，全部可在紧容限下唯一裁决。
 */
export function buildMainFixture() {
  const oldFrames = 48000;
  const filmFrames = 64000;
  const sentenceSpecs = [
    {id: 'S1', oldStart: 2000, frames: 2000, freq: 440, amplitude: 0.5, multiplier: 1, gain: 1.0,
     trueFrame: 4000, candidates: [1000, 4000, 30000, 50000], tolerance: 0.001},
    {id: 'S2', oldStart: 10000, frames: 3200, freq: 660, amplitude: 0.45, multiplier: 1.25, gain: 0.8,
     trueFrame: 9000, candidates: [9000, 4000, 40000], tolerance: 0.001},
    {id: 'S3', oldStart: 20000, frames: 2400, freq: 880, amplitude: 0.4, multiplier: 1, gain: 1.1,
     trueFrame: 16000, candidates: [16000, 12000, 48000], tolerance: 0.001},
    {id: 'S4', oldStart: 30000, frames: 1600, freq: 1200, amplitude: 0.35, multiplier: 1.5, gain: 0.9,
     trueFrame: 22000, candidates: [22000, 26000, 56000], tolerance: 0.001},
  ];

  const oldRaw = new Float32Array(oldFrames * FIXTURE_CHANNELS);
  for (let f = 0; f < oldFrames; f++) {
    const bed = 0.002 * Math.sin(2 * Math.PI * 120 * f / FIXTURE_RATE);
    oldRaw[f * FIXTURE_CHANNELS] = bed;
    oldRaw[f * FIXTURE_CHANNELS + 1] = bed;
  }
  for (const spec of sentenceSpecs) toneRange(oldRaw, spec.oldStart, spec.frames, spec);
  const oldAudio = audioFromSamples(oldRaw, oldFrames);

  const filmRaw = new Float32Array(filmFrames * FIXTURE_CHANNELS);
  for (let f = 0; f < filmFrames; f++) {
    const bed = 0.001 * Math.sin(2 * Math.PI * 90 * f / FIXTURE_RATE);
    filmRaw[f * FIXTURE_CHANNELS] = bed;
    filmRaw[f * FIXTURE_CHANNELS + 1] = bed;
  }
  for (const spec of sentenceSpecs) {
    const sentence = {id: spec.id, start: spec.oldStart, frames: spec.frames};
    const segment = synthesizeSegment(oldAudio, sentence, spec.multiplier, spec.gain);
    placeQuantized(filmRaw, spec.trueFrame, segment);
  }
  const filmAudio = audioFromSamples(filmRaw, filmFrames);

  const order = {
    schema: 'dialogue-migration-order/1',
    resolution: 1e-9,
    gateFloor: -34,
    sentences: sentenceSpecs.map((spec) => ({
      id: spec.id,
      oldStart: spec.oldStart,
      frames: spec.frames,
      candidates: spec.candidates,
      multiplier: spec.multiplier,
      gain: spec.gain,
      tolerance: spec.tolerance,
    })),
  };
  return {oldAudio, filmAudio, order, sentenceSpecs};
}

/**
 * 歧义夹具：A、B 各有两个等距真实落点（新片两处内容相同），
 * 分辨差带内存在 4 个等价最优安排，A/B 都不能自动；另加唯一落点的 C 应自动。
 */
export function buildTieFixture({withUniqueC = true} = {}) {
  const oldFrames = 12000;
  const filmFrames = withUniqueC ? 2000 : 8000;
  const specs = [
    {id: 'A', oldStart: 0, frames: 100, freq: 300, amplitude: 0.4, multiplier: 1, gain: 1,
     placements: [100, 300], candidates: [100, 300]},
    {id: 'B', oldStart: 2000, frames: 100, freq: 500, amplitude: 0.4, multiplier: 1, gain: 1,
     placements: [500, 700], candidates: [500, 700]},
  ];
  if (withUniqueC) {
    specs.push({id: 'C', oldStart: 4000, frames: 100, freq: 700, amplitude: 0.4, multiplier: 1, gain: 1,
      placements: [1000], candidates: [1000, 1500], decoySilence: true});
  }

  const oldRaw = new Float32Array(oldFrames * FIXTURE_CHANNELS);
  for (const spec of specs) toneRange(oldRaw, spec.oldStart, spec.frames, spec);
  const oldAudio = audioFromSamples(oldRaw, oldFrames);

  const filmRaw = new Float32Array(filmFrames * FIXTURE_CHANNELS);
  for (const spec of specs) {
    const sentence = {id: spec.id, start: spec.oldStart, frames: spec.frames};
    const segment = synthesizeSegment(oldAudio, sentence, spec.multiplier, spec.gain);
    for (const frame of spec.placements) placeQuantized(filmRaw, frame, segment);
    if (spec.decoySilence) {
      for (let j = 0; j < spec.frames; j++) {
        const f = 1500 + j;
        const value = 0.001 * Math.sin(2 * Math.PI * 90 * f / FIXTURE_RATE);
        filmRaw[f * FIXTURE_CHANNELS] = value;
        filmRaw[f * FIXTURE_CHANNELS + 1] = value;
      }
    }
  }
  const filmAudio = audioFromSamples(filmRaw, filmFrames);

  const order = {
    schema: 'dialogue-migration-order/1',
    resolution: 1e-9,
    gateFloor: -34,
    sentences: specs.map((spec) => ({
      id: spec.id,
      oldStart: spec.oldStart,
      frames: spec.frames,
      candidates: spec.candidates,
      multiplier: spec.multiplier,
      gain: spec.gain,
      // 不给容限：所有候选都进入优化，制造带内多安排。
    })),
  };
  return {oldAudio, filmAudio, order, specs};
}
