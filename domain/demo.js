export function demo() {
  const rate=16000, frames=rate*5, count=2, samples=new Float32Array(frames*count);
  for(let frame=0;frame<frames;frame++){
    const t=frame/rate, voice=(t>0.65&&t<2.15)||(t>2.6&&t<4.05), envelope=voice ? 0.06+0.075*Math.sin(t*13)**2 : 0.002;
    samples[frame*2]=envelope*(Math.sin(t*820)+0.4*Math.sin(t*1730));
    samples[frame*2+1]=samples[frame*2]*0.8+0.01*Math.sin(t*320);
  }
  samples[4.4*rate*2]=0.86;
  return {rate,frames,count,samples};
}
