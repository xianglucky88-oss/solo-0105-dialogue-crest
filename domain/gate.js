import {rmsLevel} from './decibels.js';
import {sumSquares} from './energy.js';
export function gate(audio, windows, floor) {
  return windows.map(window=>{
    const sum=sumSquares(audio,window.start,window.end), count=(window.end-window.start)*audio.count;
    const dB=rmsLevel(sum/count);
    return {...window,sum,count,dB,accepted:dB>=floor};
  });
}
