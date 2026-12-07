// Node 侧夹具辅助：纯构造逻辑在 domain/migrate-fixture.js（浏览器共用），
// 本模块只负责把夹具写成 CLI 所需的 WAV 与工单文件。

import {writeFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {writePcm16} from '../domain/migrate-wav.js';

export {
  buildMainFixture,
  buildTieFixture,
  FIXTURE_RATE as RATE,
  FIXTURE_CHANNELS as CHANNELS,
} from '../domain/migrate-fixture.js';

/** 把夹具写成 CLI 所需的 WAV 与工单文件。 */
export function writeFixtureFiles(dir, fixture, {orderName = 'order.json'} = {}) {
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, 'old.wav'), Buffer.from(writePcm16(fixture.oldAudio)));
  writeFileSync(join(dir, 'edited.wav'), Buffer.from(writePcm16(fixture.filmAudio)));
  const order = {
    ...fixture.order,
    old: 'old.wav',
    film: 'edited.wav',
  };
  writeFileSync(join(dir, orderName), JSON.stringify(order, null, 2));
  return {orderPath: join(dir, orderName), oldPath: join(dir, 'old.wav'), filmPath: join(dir, 'edited.wav')};
}
