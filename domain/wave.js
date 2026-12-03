import {pcm16} from './quantize.js';
export function wave(audio) {
  const view=new DataView(new ArrayBuffer(44+audio.samples.length*2));
  const text=(at,s)=>{for(let i=0;i<s.length;i++) view.setUint8(at+i,s.charCodeAt(i));};
  text(0,'RIFF');view.setUint32(4,view.byteLength-8,true);text(8,'WAVE');text(12,'fmt ');
  view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,audio.count,true);
  view.setUint32(24,audio.rate,true);view.setUint32(28,audio.rate*audio.count*2,true);
  view.setUint16(32,audio.count*2,true);view.setUint16(34,16,true);text(36,'data');view.setUint32(40,view.byteLength-44,true);
  for(let i=0;i<audio.samples.length;i++) view.setInt16(44+i*2,pcm16(audio.samples[i]),true);
  return view.buffer;
}
