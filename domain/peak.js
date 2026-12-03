import {level} from './decibels.js';
export function peak(audio) {
  let max=0, at=0;
  for(let i=0;i<audio.samples.length;i++) if(Math.abs(audio.samples[i])>max){max=Math.abs(audio.samples[i]);at=i;}
  return {value:max,dB:level(max),frame:Math.floor(at/audio.count),channel:at%audio.count};
}
