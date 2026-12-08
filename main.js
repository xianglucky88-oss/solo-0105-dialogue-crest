import {demo} from './domain/demo.js';
import {calibrate} from './domain/project.js';
import {traces} from './ui/traces.js';
import {readWav,exportWave,exportReport} from './ui/files.js';
import {sourceAudio,setSource,clearSource} from './ui/listen.js';
import {reading} from './ui/reading.js';
import {parameters} from './ui/parameters.js';
import {handle,show} from './ui/notice.js';
import {runDub,dubExample,dubReading,exportDub,exportDubReport} from './ui/dub.js';
const $=id=>document.getElementById(id), form=$('measure'), dubForm=$('dubbing'), notice=$('notice');
let audio, result, dubResult;
function clearResult(){
  result=null; clearSource($('after')); $('report').replaceChildren();
  traces($('trace'),audio); $('wav').disabled=$('json').disabled=true;
}
function clearDub(){
  dubResult=null; $('dub-report').replaceChildren();
  $('dub-wav').disabled=$('dub-json').disabled=true;
}
function use(next,label,regions){audio=next;$('filename').textContent=label;form.elements.regions.value=regions;sourceAudio($('before'),audio);clearResult();clearDub();}
$('sample').onclick=()=>{use(demo(),'示例：有瞬时峰值的五秒节目','0.50, 2.25\n2.50, 4.15');show(notice,'已加载示例。');};
$('open').onchange=handle(notice,async e=>{const file=e.target.files[0]; use(await readWav(file),file.name,'');show(notice,'请填写对白秒数。');});
form.oninput=clearResult;
form.onsubmit=handle(notice,e=>{
  e.preventDefault(); clearResult(); result=calibrate(audio,form.elements.regions.value,parameters(form));
  traces($('trace'),audio,result.report.records);setSource($('after'),result.wav);reading($('report'),result.report);
  $('wav').disabled=$('json').disabled=false; show(notice,result.report.gain.limited?'全节目样本峰限制了增益。':'已完成校准。');
});
$('wav').onclick=()=>exportWave(result);$('json').onclick=()=>exportReport(result);
$('dub-sample').onclick=handle(notice,()=>{const example=dubExample();dubForm.elements.order.value=JSON.stringify(example.order,null,2);show(notice,'已填入示例帧点工单。');});
dubForm.onsubmit=handle(notice,e=>{
  e.preventDefault(); clearDub();
  dubResult=runDub(audio,dubForm.elements.order.value,parameters(form));
  dubReading($('dub-report'),dubResult);
  if(!dubResult.solvable){show(notice,'无可行编辑方案，保留旧件并标出冲突。',true);return;}
  // 试听与下载取同份成片；任一同步点可起播由同一 WAV 承载。
  setSource($('after'),dubResult.wav);
  $('dub-wav').disabled=$('dub-json').disabled=false;
  show(notice,`配音成片完成，编辑总代价 ${dubResult.cost}。`);
});
$('dub-wav').onclick=handle(notice,()=>exportDub(dubResult));
$('dub-json').onclick=handle(notice,()=>exportDubReport(dubResult));
$('sample').click();
