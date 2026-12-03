import {envelope} from '../domain/waveform.js';
export function traces(canvas,audio,records=[]) {
  const ctx=canvas.getContext('2d'), w=canvas.width,h=canvas.height;
  ctx.fillStyle='#141221';ctx.fillRect(0,0,w,h);
  for(const record of records){ctx.fillStyle=record.accepted?'#584072':'#432c38';ctx.fillRect(record.start/audio.frames*w,0,(record.end-record.start)/audio.frames*w,h);}
  ctx.strokeStyle='#e5b877';ctx.beginPath();
  envelope(audio,w).forEach(({high,low},x)=>{ctx.moveTo(x,h/2*(1-high));ctx.lineTo(x,h/2*(1-low));});ctx.stroke();
}
