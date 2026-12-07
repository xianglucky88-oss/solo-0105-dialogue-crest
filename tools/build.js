import {cpSync, readdirSync, readFileSync, existsSync} from 'node:fs';
import {resolve, dirname} from 'node:path';
import {spawnSync} from 'node:child_process';

const assets = ['index.html', 'style.css', 'main.js', 'domain', 'ui', 'gear'];
const pending = ['main.js'];
const reachable = new Set();
while (pending.length) {
  const path = resolve(pending.pop());
  if (reachable.has(path)) continue;
  if (!existsSync(path)) throw new Error(`Missing source: ${path}`);
  reachable.add(path);
  const result = spawnSync(process.execPath, ['--check', path], {stdio: 'inherit'});
  if (result.status !== 0) throw new Error(`Syntax check failed: ${path}`);
  const source = readFileSync(path, 'utf8');
  for (const [, target] of source.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g)) pending.push(resolve(dirname(path), target));
}
for (const folder of ['domain', 'ui']) {
  for (const name of readdirSync(folder)) {
    if (name.endsWith('.js') && !reachable.has(resolve(folder, name))) throw new Error(`Unreachable source: ${folder}/${name}`);
  }
}
for (const path of assets) cpSync(path, `dist/${path}`, {recursive: true});
console.log(`${reachable.size} production JavaScript modules copied to dist.`);
