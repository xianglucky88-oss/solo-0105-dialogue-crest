// 把内置工单样例落盘成 order.json + source.wav，便于手工运行 CLI 或交外部核对：
//   node tools/gear-demo.js [scenario] [dir]
//  scenario: happy(默认) | ceiling | conflict | ambiguous | pin |
//            exclusions | no-anchor | dialogue-exclusion | pair-conflict
import {allScenarios, writeScenarioDir} from '../gear/fixture.js';
import {resolve} from 'node:path';

const name = process.argv[2] ?? 'happy';
const dir = resolve(process.argv[3] ?? `tmp-scratch/gear-${name}`);
const scenario = allScenarios().find(s => s.name === name);
if (!scenario) {
  console.error(`未知样例：${name}\n可选：${allScenarios().map(s => s.name).join('、')}`);
  process.exit(1);
}
writeScenarioDir(dir, scenario);
console.log(`${scenario.title} -> ${dir}/order.json, ${dir}/source.wav`);
console.log(`运行：node gear/cli.js --order ${dir}/order.json --wav ${dir}/source.wav --out ${dir}/delivered.wav --report ${dir}/report.json`);
