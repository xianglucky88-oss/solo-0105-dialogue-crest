export const amplitude = dB => Math.pow(10,dB/20);
export const level = value => value>0 ? 20*Math.log10(value) : -Infinity;
export const rmsLevel = energy => energy>0 ? 10*Math.log10(energy) : -Infinity;
