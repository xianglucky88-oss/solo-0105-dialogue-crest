export function label(view, at) { return String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + at, 4)); }
export function chunks(view) {
  if (view.byteLength < 12 || label(view,0) !== 'RIFF' || label(view,8) !== 'WAVE') throw new Error('请使用 RIFF/WAVE 文件。');
  const end = view.getUint32(4,true) + 8;
  if (end > view.byteLength || end < 12) throw new Error('WAV 容器长度无效。');
  const sections = new Map();
  for (let at=12; at<end;) {
    if (at+8 > end) throw new Error('WAV 区块头无效。');
    const key=label(view,at), size=view.getUint32(at+4,true), body=at+8;
    if (body+size+(size%2)>end) throw new Error('WAV 区块长度无效。');
    if (sections.has(key) && (key==='fmt ' || key==='data')) throw new Error('WAV 包含重复音频区块。');
    sections.set(key,{body,size}); at=body+size+(size%2);
  }
  return sections;
}
