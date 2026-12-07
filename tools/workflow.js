import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {calibrate} from '../domain/project.js';
import {demo} from '../domain/demo.js';
import {decode} from '../domain/decode.js';
import {wave} from '../domain/wave.js';
import {envelope} from '../domain/waveform.js';
const prefs={floor:-34,target:-18,ceiling:-1}, text='0.50, 2.25\n2.50, 4.15';
const run=(rules=prefs,regions=text,audio=demo())=>calibrate(audio,regions,rules);
const checks={
  decode(){const audio=decode(wave(demo()));assert.deepEqual([audio.rate,audio.count,audio.frames],[16000,2,80000]);assert.equal(run(prefs,text,audio).output.frames,80000);},
  union(){assert.deepEqual(run(prefs,'0.5,1.8\n1.2,2.25').report.regions,[{start:8000,end:36000}]);},
  rejection(){assert.throws(()=>run(prefs,'0,6'),/超出/);const reject=run().report.original.rejected;assert.ok(reject>0);},
  silence(){assert.throws(()=>run(prefs,'2.3,2.5'),/没有达到门限/);},
  target(){const result=run({...prefs,target:-25});assert.ok(!result.report.gain.limited);assert.ok(Math.abs(result.report.output.dB+25)<0.01);},
  ceiling(){const result=run();assert.ok(result.report.gain.limited);assert.ok(result.report.peak.dB<=-1);assert.equal(result.report.peak.frame,70400);},
  unity(){const audio=demo(), result=run(prefs,text,audio), i=21000;assert.ok(Math.abs((result.output.samples[i]/audio.samples[i])-result.report.gain.scale)<0.01);assert.ok(Math.abs((result.output.samples[i+1]/audio.samples[i+1])-result.report.gain.scale)<0.01);},
  waveform(){const result=run();const columns=envelope(result.output,100);assert.equal(columns.length,100);assert.ok(columns[88].high>0.8);assert.ok(result.report.records.every(r=>r.end>r.start));},
  export(){const {wav,report}=run();const data=decode(wav);assert.equal(data.frames,80000);assert.equal(report.schema,'dialogue-crest/1');assert.equal(report.peak.channel,0);assert.ok(Math.abs(report.peak.seconds-4.4)<1e-9);},
  truncated(){const invalid=wave(demo()).slice(0,48);assert.throws(()=>decode(invalid),/长度无效/);assert.equal(run().output.frames,80000);},
  migration(){
    const script=new URL('./migrate-check.js',import.meta.url).pathname;
    const result=spawnSync(process.execPath,[script],{stdio:'inherit'});
    if(result.status!==0)throw new Error('迁移流程检查未通过。');
  },
};

const ids=process.argv.length>2?process.argv.slice(2):Object.keys(checks);
for(const id of ids){
  if(!Object.hasOwn(checks,id))throw new Error(`未知流程：${id}`);
  checks[id]();
  console.log(`通过 ${id}`);
}
