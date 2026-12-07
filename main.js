import {demo} from './domain/demo.js';
import {calibrate} from './domain/project.js';
import {traces} from './ui/traces.js';
import {readWav,exportWave,exportReport} from './ui/files.js';
import {sourceAudio,setSource,clearSource} from './ui/listen.js';
import {reading} from './ui/reading.js';
import {parameters} from './ui/parameters.js';
import {handle,show} from './ui/notice.js';
import {mountBleed} from './ui/bleed.js';
const $=id=>document.getElementById(id), form=$('measure'), notice=$('notice');
let audio, result;
function clearResult(){
  result=null; clearSource($('after')); $('report').replaceChildren();
  traces($('trace'),audio); $('wav').disabled=$('json').disabled=true;
}
function use(next,label,regions){audio=next;$('filename').textContent=label;form.elements.regions.value=regions;sourceAudio($('before'),audio);clearResult();}
$('sample').onclick=()=>{use(demo(),'示例：有瞬时峰值的五秒节目','0.50, 2.25\n2.50, 4.15');show(notice,'已加载示例。');};
$('open').onchange=handle(notice,async e=>{const file=e.target.files[0]; use(await readWav(file),file.name,'');show(notice,'请填写对白秒数。');});
form.oninput=clearResult;
form.onsubmit=handle(notice,e=>{
  e.preventDefault(); clearResult(); result=calibrate(audio,form.elements.regions.value,parameters(form));
  traces($('trace'),audio,result.report.records);setSource($('after'),result.wav);reading($('report'),result.report);
  $('wav').disabled=$('json').disabled=false; show(notice,result.report.gain.limited?'全节目样本峰限制了增益。':'已完成校准。');
});
$('wav').onclick=()=>exportWave(result);$('json').onclick=()=>exportReport(result);$('sample').click();

mountBleed($('view-bleed'));
const tabs=[[$('tab-calibrate'),$('view-calibrate')],[$('tab-bleed'),$('view-bleed')]];
for(const [button,view] of tabs) button.onclick=()=>{
  for(const [otherButton,otherView] of tabs){otherButton.classList.toggle('active',otherButton===button);otherView.hidden=otherView!==view;}
};
