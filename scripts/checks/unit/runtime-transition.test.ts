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
  const source = readFileSync(file, 'utf8');
  const prefix = 'const firstRootCommand = String.raw' + String.fromCharCode(96);
  assert.ok(source.includes(prefix));
  const literal = source.split(prefix)[1].split(String.fromCharCode(96) + ';')[0];
  assert.ok(literal.length > 0);
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  execFileSync('/usr/bin/perl', ['-c', '-e', literal], { stdio: 'pipe' });
  const readme = readFileSync('README.md', 'utf8');
  const fence = String.fromCharCode(96).repeat(3);
  const section = readme.split('## Recover an installed v1.0.16')[1];
  const command = section.split(fence + 'sh\n')[1].split('\n' + fence)[0];
  const body = command.split("<<'FOLIOME'\n")[1].split('\nFOLIOME')[0];
  for (const script of [command, body])
    execFileSync('/bin/sh', ['-n'], { input: script, stdio: 'pipe' });
});
