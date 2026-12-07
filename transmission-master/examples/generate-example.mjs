// Generate a small, deterministic mono PCM16 fixture and its work order.
// This is a self-test/demo ticket, not the missing production source/ticket.
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeMonoPcm16Wav } from '../src/wav.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const rate = 16000;
const frames = rate * 3; // 3.000 s
const samples = new Int16Array(frames);

// Deterministic constant program segment; every frame in the head window is nonzero.
const programStart = 12000; // 0.750 s
const programEnd = 36000;   // 2.250 s
const programCode = 4000;
for (let i = programStart; i < programEnd; i += 1) samples[i] = programCode;

const P = 24000;
const leaderStart = 9000; // Two adjacent source-zero frames at 0.56250 s.
const reviewStart = 8500;
const reviewEnd = 40000;
const reviewFrames = reviewEnd - reviewStart;

// Exact review RMS for the intended gain=1 leader candidate, used as the demo target.
const programEnergy = (programEnd - programStart) * programCode * programCode;
const leaderEnergy = 2 * P * P;
const leaderReviewRms = Math.sqrt((programEnergy + leaderEnergy) / reviewFrames);
const targetRmsCode = Math.round(leaderReviewRms);

const order = {
  schema: 'squelch-transmission-work-order/1',
  description: '自包含示例工单：演示增益档搜索、+P/-P 引导对、迟滞门检与前帧补回。',
  gainUnit: 'linear',
  gainTiers: [0.75, 1, 1.25],
  reservedP: P,
  peakLimitCode: 28000,
  targetRmsCode,
  gate: {
    openThresholdCode: 2000,
    closeThresholdCode: 1000,
    openConfirmFrames: 2,
    closeConfirmFrames: 4,
    backfillFrames: 240,
  },
  headWindow: { startFrame: 12000, endFrame: 18000, unit: 'frame' },
  quietWindows: [
    { startFrame: 0, endFrame: 8000, unit: 'frame' },
    { startFrame: 40000, endFrame: 48000, unit: 'frame' },
  ],
  reviewWindow: { startFrame: reviewStart, endFrame: reviewEnd, unit: 'frame' },
  silenceRegions: [{ startFrame: 8000, endFrame: 12000, unit: 'frame' }],
  leader: {
    enabled: true,
    maxPairs: 1,
    allowedStarts: [leaderStart],
    pattern: ['+P', '-P'],
  },
};

await mkdir(here, { recursive: true });
await writeFile(path.join(here, 'source.wav'), writeMonoPcm16Wav(samples, rate));
await writeFile(path.join(here, 'work-order.json'), `${JSON.stringify(order, null, 2)}\n`);
console.log(`Generated ${path.join(here, 'source.wav')} (${frames} frames, ${rate} Hz)`);
console.log(`Generated ${path.join(here, 'work-order.json')} targetRmsCode=${targetRmsCode} (leader RMS=${leaderReviewRms.toFixed(6)})`);
