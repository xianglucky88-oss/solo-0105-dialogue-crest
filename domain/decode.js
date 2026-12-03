import {chunks} from './chunks.js';
import {format} from './format.js';
export function decode(buffer) {
  const view=new DataView(buffer), parts=chunks(view), spec=format(view,parts.get('fmt ')), pcm=parts.get('data');
  if (!pcm || pcm.size%spec.stride) throw new Error('WAV 数据未按完整采样帧排列。');
  const frames=pcm.size/spec.stride;
  if (!frames || frames>spec.rate*120) throw new Error('录音须在 0–120 秒内。');
  const samples=new Float32Array(frames*spec.count);
  for(let i=0;i<samples.length;i++) samples[i]=view.getInt16(pcm.body+i*2,true)/32768;
  return {samples,frames,count:spec.count,rate:spec.rate};
}
