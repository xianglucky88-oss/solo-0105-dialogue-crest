import {definitionList} from './elements.js';
import {channelLabel} from '../domain/channels.js';
const db=x=>`${x.toFixed(2)} dBFS`;
export function reading(node,report){
  const {original,gain,output,peak,channels}=report;
  node.replaceChildren(definitionList([['原对白',db(original.dB)],['输出对白',db(output.dB)],['统一增益',`${gain.applied.toFixed(2)} dB`],
  ['成品样本峰',`${db(peak.dB)} · ${channelLabel(peak.channel,channels)} · ${peak.seconds.toFixed(3)} 秒`],['有效／排除窗',`${original.accepted}／${original.rejected}`]]));
}
