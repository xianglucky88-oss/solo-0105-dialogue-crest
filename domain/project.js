import {parseRegions} from './regions.js';
import {windows} from './windows.js';
import {gate} from './gate.js';
import {measurement} from './measurement.js';
import {peak} from './peak.js';
import {gain} from './gain.js';
import {render} from './render.js';
import {report} from './report.js';
import {settings} from './settings.js';
import {wave} from './wave.js';
import {decode} from './decode.js';
export function calibrate(audio,text,preferences) {
  const rules=settings(preferences), regions=parseRegions(text,audio), slices=windows(regions,audio.rate);
  const records=gate(audio,slices,rules.floor), original=measurement(records), highest=peak(audio), decision=gain(original,highest,rules);
  const wav=wave(render(audio,decision.scale)), output=decode(wav), actual=peak(output);
  const active=records.filter(w=>w.accepted);
  const result=measurement(gate(output,active,-Infinity));
  return {output,wav,report:report(audio,regions,records,original,decision,result,actual,rules)};
}
