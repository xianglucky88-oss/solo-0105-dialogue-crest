import {boundary} from './sample-meta.js';
export function parseRegions(text, audio) {
  const lines=text.trim().split(/\r?\n/);
  if(lines.length>100) throw new Error('最多支持 100 段对白。');
  const bounds=lines.map((line,i)=>{
    const match=line.trim().match(/^(\d+(?:\.\d+)?)\s*(?:,|，|\s)\s*(\d+(?:\.\d+)?)$/);
    if(!match) throw new Error(`第 ${i+1} 行请填写开始秒数和结束秒数。`);
    const start=boundary(Number(match[1]),audio.rate), end=boundary(Number(match[2]),audio.rate);
    if(start>=end || end>audio.frames) throw new Error(`第 ${i+1} 行区间超出录音或长度为零。`);
    return {start,end};
  }).sort((a,b)=>a.start-b.start || a.end-b.end);
  const merged=[];
  for(const row of bounds){const tail=merged.at(-1); if(tail && row.start<=tail.end) tail.end=Math.max(tail.end,row.end); else merged.push(row);}
  return merged;
}
