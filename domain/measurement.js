import {rmsLevel} from './decibels.js';
export function measurement(records) {
  let sum=0, count=0, frames=0, accepted=0;
  for(const row of records) if(row.accepted){sum+=row.sum;count+=row.count;frames+=row.end-row.start;accepted++;}
  if(!accepted) throw new Error('对白区间没有达到门限的采样窗。');
  return {dB:rmsLevel(sum/count),frames,accepted,rejected:records.length-accepted};
}
