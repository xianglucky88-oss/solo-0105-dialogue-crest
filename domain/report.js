import {seconds} from './sample-meta.js';
export function report(audio,regions,records,original,gain,output,peak,settings) {
  return {schema:'dialogue-crest/1',rate:audio.rate,channels:audio.count,settings,regions,original,gain,output,
    peak:{...peak,seconds:seconds(peak.frame,audio.rate)},records:records.map(({start,end,dB,accepted})=>({start,end,dB:Number.isFinite(dB)?dB:null,accepted}))};
}
