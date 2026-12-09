const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
const { createHash } = require('node:crypto') as typeof import('node:crypto');
const {
  chmodSync,
  existsSync,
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

function assertNoEarlyResultWrite(body: string, bootstrapStart: number) {
  const start = '# Initial installation observation';
  const end = '# End initial installation observation';
  assert.equal(body.split(start).length, 2, 'one observation start marker');
  assert.equal(body.split(end).length, 2, 'one observation end marker');
  const begin = body.indexOf(start);
  const finish = body.indexOf(end) + end.length;
  assert.ok(begin < finish && finish <= bootstrapStart, 'definitions precede bootstrap');
  const beforeBootstrap = body.slice(0, begin) + body.slice(finish, bootstrapStart);
  assert.doesNotMatch(beforeBootstrap, /\brecord_initial_result\b/, 'no early public writer');
  assert.doesNotMatch(
    beforeBootstrap,
    /\binitial_result\s+['"]?record\b/,
    'no early underlying record call',
  );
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

test('wrapper records only a successful bootstrap return, without changing its outcome', () => {
  const { body, functions } = readmeParts();
  assert.equal(
    createHash('sha256').update(functions).digest('hex'),
    'f22cc144a9c9c83d3f1cef8d243d52c4d98ca205c128a9dc43a0c3b44f3af7ee',
    'unexpected observer code is never executed',
  );
  const invocation =
    '/usr/bin/env -i /usr/bin/perl "$work/bootstrap-root.pl" --owner "$sha" "$input" "$work" "$4"';
  const expectedTail = `if ${invocation}; then
  if [ -n "$attempt" ]; then
    record_initial_result "$results" "$attempt" || :
  fi
else
  exit $?
fi`;
  const start = body.indexOf(`if ${invocation}; then`);
  assert.ok(start >= 0, 'known bootstrap boundary exists');
  assertNoEarlyResultWrite(body, start);
  for (const call of [
    'record_initial_result "$results" "$attempt"',
    'initial_result record "$results" "$attempt"',
  ]) {
    const mutated = `${body.slice(0, start)}${call}\n${body.slice(start)}`;
    assert.throws(() => assertNoEarlyResultWrite(mutated, start + call.length + 1));
  }
  assert.equal(body.slice(start).trim(), expectedTail, 'unexpected wrapper tail is never executed');
  assert.equal(body.split(invocation).length, 2, 'one known bootstrap invocation');
  const signalTrap = "trap 'exit 1' HUP INT TERM";
  assert.equal(body.split(signalTrap).length, 2, 'one known signal trap');
  const tail = body
    .slice(start)
    .replace(invocation, 'local_bootstrap --owner "$sha" "$input" "$work" "$4"');
  const sha = '0123456789abcdef0123456789abcdef01234567';

  fixture((parent, results) => {
    function run(id: string, outcome: 'success' | 'failure' | 'interrupt') {
      const script = `${functions}
sha=$1 input=$2 work=$3 attempt=$5 results=$6 outcome=$7
${signalTrap}
local_bootstrap() {
  [ "$#" -eq 5 ] && [ "$1" = --owner ] && [ "$2" = "$sha" ] &&
    [ "$3" = "$input" ] && [ "$4" = "$work" ] && [ "$5" = fresh ] || return 90
  [ ! -e "$results/$attempt" ] && [ ! -L "$results/$attempt" ] || return 91
  show_initial_result "$results" "$attempt"
  case "$outcome" in
    success) return 0 ;;
    failure) return 47 ;;
    interrupt) kill -TERM "$$"; return 92 ;;
    *) return 93 ;;
  esac
}
${tail}
`;
      return shell(
        script,
        [sha, 'inert-input', 'inert-work', 'fresh', id, results, outcome],
        parent,
      );
    }

    const success = run(first, 'success');
    assert.equal(success.status, 0, success.stderr);
    assert.equal(success.stdout, unknown);
    assert.equal(show(results, first, parent), completed);
    assert.equal(readFileSync(join(results, first), 'utf8'), receipt(first));

    const failure = run(second, 'failure');
    assert.equal(failure.status, 47, failure.stderr);
    assert.equal(failure.stdout, unknown);
    assert.equal(existsSync(join(results, second)), false);
    assert.equal(show(results, second, parent), unknown);

    const interrupted = run(second, 'interrupt');
    assert.equal(interrupted.status, 1, interrupted.stderr);
    assert.equal(interrupted.stdout, unknown);
    assert.equal(existsSync(join(results, second)), false);
    assert.equal(show(results, second, parent), unknown);
    assert.equal(readFileSync(join(results, first), 'utf8'), receipt(first));

    chmodSync(results, 0o755);
    const unavailable = run(second, 'success');
    assert.equal(unavailable.status, 0, unavailable.stderr);
    assert.equal(unavailable.stdout, unknown);
    chmodSync(results, 0o700);
    assert.equal(existsSync(join(results, second)), false);
    assert.equal(show(results, second, parent), unknown);
  });
});
