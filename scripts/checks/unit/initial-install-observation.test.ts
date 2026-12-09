const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
const {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} = require('node:fs') as typeof import('node:fs');
const { tmpdir } = require('node:os') as typeof import('node:os');
const { join } = require('node:path') as typeof import('node:path');
const { test } = require('node:test') as typeof import('node:test');

const first = '12345678-1234-4234-8234-123456789ABC';
const second = '87654321-4321-4321-8321-CBA987654321';
const completed = 'This installation attempt completed.\n';
const unknown = 'The result of this installation attempt is not confirmed.\n';
const receipt = (id: string) => `foliome-initial-install-result-v1\n${id}\n`;

function readmeParts() {
  const readme = readFileSync('README.md', 'utf8');
  const body = readme.split("<<'FOLIOME'\n")[1]?.split('\nFOLIOME')[0];
  assert.ok(body, 'initial installation shell body is present');
  const start = '# Initial installation observation';
  const end = '# End initial installation observation';
  assert.equal(body.split(start).length, 2, 'one observation start marker');
  assert.equal(body.split(end).length, 2, 'one observation end marker');
  const begin = body.indexOf(start);
  const finish = body.indexOf(end);
  assert.ok(finish > begin, 'observation markers are ordered');
  const functions = body.slice(begin + start.length, finish);
  assert.match(functions, /\brecord_initial_result\s*\(\s*\)/);
  assert.match(functions, /\bshow_initial_result\s*\(\s*\)/);
  return { body, functions };
}

function shell(script: string, args: string[], home: string) {
  return spawnSync('/bin/sh', ['-se', '--', ...args], {
    input: script,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: home },
    timeout: 5000,
  });
}

function fixture(fn: (parent: string, results: string) => void) {
  const parent = mkdtempSync(join(tmpdir(), 'initial-observation-'));
  const data = join(parent, 'Library', 'Application Support', 'Foliome', 'data');
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const results = join(data, 'initial-install-results');
  try {
    fn(parent, results);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

function callFunction(
  name: 'record_initial_result' | 'show_initial_result',
  results: string,
  id: string,
  parent: string,
) {
  const { functions } = readmeParts();
  return shell(`${functions}\n${name} "$1" "$2"\n`, [results, id], parent);
}

function show(results: string, id: string, parent: string) {
  return callFunction('show_initial_result', results, id, parent).stdout;
}

test('Повтор после зафиксированной первичной установки', () => {
  fixture((parent, results) => {
    mkdirSync(results, { mode: 0o700 });
    // The function call represents only the documented successful callback outcome.
    const result = callFunction('record_initial_result', results, first, parent);
    assert.equal(result.status, 0, result.stderr);
    const file = join(results, first);
    assert.equal(readFileSync(file, 'utf8'), receipt(first));
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
    assert.equal(lstatSync(results).mode & 0o777, 0o700);
    assert.equal(lstatSync(file).uid, process.getuid?.());
    assert.equal(lstatSync(results).uid, process.getuid?.());
    assert.equal(show(results, first, parent), completed);
    assert.equal(show(results, second, parent), unknown);
    assert.equal(callFunction('record_initial_result', results, second, parent).status, 0);
    assert.equal(show(results, first, parent), completed);
    assert.equal(show(results, second, parent), completed);
    assert.equal(readFileSync(file, 'utf8'), receipt(first));
    assert.equal(readFileSync(join(results, second), 'utf8'), receipt(second));
  });
});

test('missing, unbound, corrupt and ambiguous receipts do not confirm an attempt', () => {
  fixture((parent, results) => {
    mkdirSync(results, { mode: 0o700 });
    assert.equal(show(results, first, parent), unknown);
    for (const id of ['', '../outside', first.toLowerCase(), `${first}\n${second}`]) {
      assert.equal(show(results, id, parent), unknown);
    }
    const file = join(results, first);
    for (const contents of [
      receipt(second),
      '',
      receipt(first).trimEnd(),
      `${receipt(first)}extra\n`,
      `wrong\n${first}\n`,
      receipt(first).replaceAll('\n', '\r\n'),
    ]) {
      writeFileSync(file, contents, { mode: 0o600 });
      assert.equal(show(results, first, parent), unknown);
    }
    writeFileSync(file, receipt(first));
    chmodSync(file, 0o644);
    assert.equal(show(results, first, parent), unknown);
    chmodSync(file, 0o600);
    chmodSync(results, 0o755);
    assert.equal(show(results, first, parent), unknown);
    chmodSync(results, 0o700);
    rmSync(file);
    const target = join(parent, 'outside');
    writeFileSync(target, receipt(first), { mode: 0o600 });
    symlinkSync(target, file);
    assert.equal(show(results, first, parent), unknown);
  });
});

test('status executes the README body against owner fixture without installation', () => {
  fixture((parent, results) => {
    const { body } = readmeParts();
    // Refuse to execute the full body until its status branch is proven to exit
    // before the existing work-directory creation on these exact arguments.
    const boundary = body.search(/\n(?:cd \/|work=\$\()/);
    assert.ok(boundary > 0, 'work boundary is identifiable');
    const prefix = body.slice(0, boundary);
    assert.match(prefix, /\bstatus\b/, 'status guard precedes work');
    const args = [
      'ignored-sha',
      join(parent, 'absent-input'),
      join(parent, 'absent-archives'),
      'status',
      first,
    ];
    mkdirSync(results, { mode: 0o700 });
    writeFileSync(join(results, first), receipt(first), { mode: 0o600 });
    const probe = shell(`${prefix}\nprintf 'STATUS-GUARD-FELL-THROUGH\\n'\n`, args, '/dev/null');
    assert.equal(probe.stdout, completed);
    assert.equal(probe.status, 0, probe.stderr);
    const actual = shell(body, args, '/dev/null');
    assert.equal(actual.status, 0, actual.stderr);
    assert.equal(actual.stdout, completed);
    rmSync(join(results, first));
    const missingProbe = shell(
      `${prefix}\nprintf 'STATUS-GUARD-FELL-THROUGH\\n'\n`,
      args,
      '/dev/null',
    );
    assert.equal(missingProbe.stdout, unknown);
    assert.equal(missingProbe.status, 0, missingProbe.stderr);
    const missing = shell(body, args, '/dev/null');
    assert.equal(missing.status, 0, missing.stderr);
    assert.equal(missing.stdout, unknown);
  });
});
