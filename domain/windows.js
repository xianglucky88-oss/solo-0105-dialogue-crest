export function windows(regions, rate) {
  const length=Math.round(rate*0.1), result=[];
  for(const region of regions) for(let start=region.start;start<region.end;start+=length)
    result.push({start,end:Math.min(start+length,region.end)});
  return result;
}
