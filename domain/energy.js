import {sampleOffset} from './channels.js';
export function sumSquares(audio,start,end) {
  let sum=0;
  for(let i=sampleOffset(audio,start);i<sampleOffset(audio,end);i++) sum+=audio.samples[i]**2;
  return sum;
}
