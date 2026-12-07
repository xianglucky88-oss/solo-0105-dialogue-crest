import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');

test('CLI writes complete master, received, report, and monitor artifacts', () => {
  const out = mkdtempSync(path.join(tmpdir(), 'squelch-cli-'));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, 'src', 'cli.js'),
        path.join(root, 'examples', 'source.wav'),
        path.join(root, 'examples', 'work-order.json'),
        out,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    for (const name of ['master.wav', 'received.wav', 'report.json', 'monitor.html']) {
      assert.ok(existsSync(path.join(out, name)), `missing ${name}`);
    }

    const master = readFileSync(path.join(out, 'master.wav'));
    const received = readFileSync(path.join(out, 'received.wav'));
    assert.equal(master.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(master.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(master.length, 44 + 48000 * 2);
    assert.equal(received.length, master.length);

    const report = JSON.parse(readFileSync(path.join(out, 'report.json'), 'utf8'));
    assert.equal(report.schema, 'squelch-transmission-master-report/1');
    assert.equal(report.selection.leaderStart, 9000);
    assert.deepEqual(report.selection.leaderPair, [24000, -24000]);
    assert.equal(report.selection.checks.head.failures, 0);
    assert.ok(report.selection.checks.quiet.every((q) => q.stateClosed && q.noBackfill && q.receivedSilent));

    const monitor = readFileSync(path.join(out, 'monitor.html'), 'utf8');
    assert.ok(monitor.includes('master.wav'));
    assert.ok(monitor.includes('received.wav'));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('CLI missing inputs exits nonzero without creating a default output', () => {
  const out = mkdtempSync(path.join(tmpdir(), 'squelch-no-input-'));
  try {
    const result = spawnSync(
      process.execPath,
      [path.join(root, 'src', 'cli.js'), '--source', path.join(out, 'missing.wav'), '--order', path.join(out, 'missing.json'), '--outdir', out],
      { encoding: 'utf8' },
    );
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes('未找到源 WAV') || result.stdout.includes('未找到源 WAV'));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
