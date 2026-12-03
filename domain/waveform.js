import {sampleOffset} from './channels.js';
export function envelope(audio, columns) {
  return Array.from({length:columns},(_,column)=>{
    const start=Math.floor(audio.frames*column/columns), end=Math.ceil(audio.frames*(column+1)/columns);
    let high=0,low=0;
    for(let i=sampleOffset(audio,start);i<sampleOffset(audio,end);i++){high=Math.max(high,audio.samples[i]);low=Math.min(low,audio.samples[i]);}
    return {high,low};
  });
}
