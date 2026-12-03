import {amplitude,level} from './decibels.js';
export function gain(input, peak, settings) {
  const wanted=settings.target-input.dB;
  const quantizedCeiling=Math.floor(amplitude(settings.ceiling)*32768)/32768;
  const limit=level(quantizedCeiling)-peak.dB;
  const applied=Math.min(wanted,limit);
  return {wanted,limit,applied,scale:amplitude(applied),limited:limit<wanted};
}
