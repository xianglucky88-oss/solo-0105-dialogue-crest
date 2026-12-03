import {decode} from '../domain/decode.js';
import {save,saveJson} from './save.js';
export async function readWav(file) {
  if(!file || file.size>48*1024*1024) throw new Error('请选择不超过 48 MB 的 PCM16 WAV。');
  return decode(await file.arrayBuffer());
}
export function exportWave(data){save(new Blob([data.wav],{type:'audio/wav'}),'对白刻度-校准.wav');}
export function exportReport(data){saveJson(data.report,'对白刻度-量测.json');}
