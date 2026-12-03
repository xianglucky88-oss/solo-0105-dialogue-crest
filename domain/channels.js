export function sampleOffset(audio, frame) {return frame*audio.count;}
export function channelLabel(channel,count){return count===1?'单声道':channel===0?'左声道':'右声道';}
