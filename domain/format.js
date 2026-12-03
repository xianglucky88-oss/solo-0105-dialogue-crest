export function format(view, chunk) {
  if (!chunk || chunk.size < 16) throw new Error('WAV 缺少格式区块。');
  const at=chunk.body, code=view.getUint16(at,true), count=view.getUint16(at+2,true), rate=view.getUint32(at+4,true);
  const bytes=view.getUint32(at+8,true), stride=view.getUint16(at+12,true), bits=view.getUint16(at+14,true);
  if (code!==1 || bits!==16 || ![1,2].includes(count) || rate<8000 || rate>96000 || stride!==count*2 || bytes!==rate*stride)
    throw new Error('支持 8–96 kHz、单声道或立体声的 PCM16 WAV。');
  return {count,rate,stride};
}
