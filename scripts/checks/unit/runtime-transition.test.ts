const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');

const {
  recoveryPhase,
}: {
  recoveryPhase: (
    state: { sha: string; initialSha: string; version: string },
    sha: string,
    version: string,
    pending: boolean,
  ) => 'prepare' | 'resume' | 'complete';
} = require('../../../base/installation-release.js');

const from = 'd9a712c05abf8f92f5824b61ef84b1764ef8b812';
const target = '7'.repeat(40);
const unrelated = '8'.repeat(40);
const current = { sha: from, initialSha: from, version: '1.0.16' };

test('разовый переход принимает только исходный выпуск и различает восстановление и завершение', () => {
  const complete = { ...current, sha: target, version: '1.0.17' };
  assert.equal(recoveryPhase(current, target, '1.0.17', false), 'prepare');
  assert.equal(recoveryPhase(current, target, '1.0.17', true), 'resume');
  assert.equal(recoveryPhase(complete, target, '1.0.17', true), 'resume');
  assert.equal(recoveryPhase(complete, target, '1.0.17', false), 'complete');
  for (const state of [
    { ...current, initialSha: unrelated },
    { ...current, sha: unrelated },
    { ...current, version: '1.0.15' },
    { ...complete, version: '1.0.18' },
  ]) {
    assert.throws(() => recoveryPhase(state, target, '1.0.17', false), /boundary-state/);
  }
  assert.throws(() => recoveryPhase(current, from, '1.0.17', true), /boundary-state/);
  assert.throws(() => recoveryPhase(current, target, '1.0.16', false), /boundary-state/);
  assert.throws(() => recoveryPhase(current, '../other', '1.0.17', false), /boundary-state/);
  assert.throws(() => recoveryPhase(current, target, '01.0.17', false), /boundary-state/);
});

test('команда восстановления проверяет синтаксис владельца и первого root-входа', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
  const file = 'scripts/runtime-recovery.js';
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  const readme = readFileSync('README.md', 'utf8');
  const fence = String.fromCharCode(96).repeat(3);
  const section = readme.split('## Recover an installed v1.0.16')[1];
  const command = section.split(fence + 'sh\n')[1].split('\n' + fence)[0];
  const body = command.split("<<'FOLIOME'\n")[1].split('\nFOLIOME')[0];
  const root = body.split("<<'ROOT_CHECK'\n")[1].split('\nROOT_CHECK')[0];
  const bindings = "my ($source, $target, $version, $digest) = ('', '', '', '');\n";
  execFileSync('/usr/bin/perl', ['-c', '-e', bindings + root], { stdio: 'pipe' });

  for (const script of [command, body])
    execFileSync('/bin/sh', ['-n'], { input: script, stdio: 'pipe' });
});

test('журнал восстанавливает authority после остановки между переименованиями', async (t) => {
  const fs = require('node:fs/promises') as typeof import('node:fs/promises');
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs');
  const { join } = require('node:path') as typeof import('node:path');
  const { tmpdir } = require('node:os') as typeof import('node:os');
  const { installationJournal } = require('../../../base/install-transaction.js');
  const work = mkdtempSync(join(tmpdir(), 'foliome-recovery-journal-'));
  const authority = join(work, 'installation-release.json');
  const selection = { kind: 'update', current: from, sha: target };
  const original = JSON.stringify({ sha: from });
  try {
    await fs.writeFile(authority, original, { mode: 0o600 });
    const journal = installationJournal(work, async (candidate: string) => {
      assert.equal(candidate, authority);
    });
    const tx = await journal.begin(selection);
    const rename = fs.rename;
    const failure = t.mock.method(fs, 'rename', async (source: string, destination: string) => {
      if (destination === authority) throw Error('interrupted-before-publication');
      await rename(source, destination);
    });
    try {
      await assert.rejects(
        tx.replace(
          authority,
          async (temp: string) => {
            await fs.writeFile(temp, JSON.stringify({ sha: target }), { mode: 0o600 });
          },
          async () => {},
        ),
        /interrupted-before-publication/,
      );
    } finally {
      failure.mock.restore();
    }
    await assert.rejects(fs.lstat(authority), { code: 'ENOENT' });
    await journal.recover(undefined, async (pending: unknown) => {
      assert.deepEqual(pending, selection);
      return false;
    });
    assert.equal(await fs.readFile(authority, 'utf8'), original);
    assert.deepEqual(await fs.readdir(work), ['installation-release.json']);
  } finally {
    await fs.rm(work, { force: true, recursive: true });
  }
});

test('только фиксированная внешняя команда выбирает аргументы системного вызова', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
  const readme = readFileSync('README.md', 'utf8');
  const recovery = readme.split('## Recover an installed v1.0.16')[1];
  const start = recovery.indexOf('case "$decision" in');
  assert.ok(start >= 0);
  const dispatch = recovery.slice(start, recovery.indexOf('esac', start) + 'esac'.length);
  assert.ok(dispatch.includes('/usr/bin/sudo --'));
  const shell = [
    'capture() { printf "%s\\n" "$@"; }',
    'decision=$1',
    "root_program='approved fixed code'",
    "script='/approved/private/recovery.js'",
    dispatch.replace('/usr/bin/sudo --', 'capture --'),
  ].join('\n');
  const authorized = spawnSync('/bin/sh', ['-se', '--', 'authorize'], { input: shell });
  assert.equal(authorized.status, 0);
  assert.deepEqual(authorized.stdout.toString().trimEnd().split('\n'), [
    '--',
    '/usr/bin/env',
    '-i',
    '/usr/bin/perl',
    '-e',
    'approved fixed code',
    '--',
    '/approved/private/recovery.js',
  ]);
  const complete = spawnSync('/bin/sh', ['-se', '--', 'complete'], { input: shell });
  assert.equal(complete.status, 0);
  assert.equal(complete.stdout.length, 0);
  for (const verdict of ['', 'authorize extra', 'authorize\ncomplete']) {
    const result = spawnSync('/bin/sh', ['-se', '--', verdict], { input: shell });
    assert.equal(result.status, 1);
    assert.equal(result.stdout.length, 0);
  }
});
