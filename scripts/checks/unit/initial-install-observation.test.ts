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
  assert.equal(
    createHash('sha256').update(body).digest('hex'),
    'dbfc1cd5f9210c43e1cf55b098f10c6618481078f3bd8d1d7f569308ea3e086a',
    'unexpected shell body is never executed',
  );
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

test('wrapper records only a successful bootstrap return, without changing its outcome', () => {
  const { body } = readmeParts();
  const gitFunction = String.raw`git_object_store() {
  /usr/bin/git --no-optional-locks --no-replace-objects -C "$work" \
    -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.https.allow=always \
    -c credential.helper= -c http.followRedirects=false -c http.sslVerify=true -c http.proxy= \
    -c fetch.fsckObjects=true "$@"
}`;
  const invocation =
    '/usr/bin/env -i /usr/bin/perl "$work/bootstrap-root.pl" --owner "$sha" "$input" "$work" "$4"';
  const work = 'work=$(/usr/bin/mktemp -d /private/tmp/foliome-first.XXXXXXXX)';
  function replaceOnce(source: string, original: string, replacement: string) {
    assert.equal(source.split(original).length, 2, `one exact boundary: ${original}`);
    return source.replace(original, () => replacement);
  }
  const fakeGit = `git_object_store() {
  case "$1:$2" in
    init:*|fetch:*|fsck:*) return 0 ;;
    cat-file:commit) printf 'fixture commit' ;;
    cat-file:blob) printf 'fixture blob' ;;
    hash-object:-t) if [ "$3" = commit ]; then printf '%s' "$sha"; else printf '%s' "$fixture_blob"; fi ;;
    ls-tree:*) printf '100644 blob %s\\tbase/bootstrap-root.pl\\0' "$fixture_blob" ;;
    *) return 99 ;;
  esac
}`;
  let safe = replaceOnce(body, gitFunction, fakeGit);
  safe = replaceOnce(safe, work, 'work=$6');
  safe = replaceOnce(safe, invocation, 'local_bootstrap --owner "$sha" "$input" "$work" "$4"');
  const sha = '0123456789abcdef0123456789abcdef01234567';

  fixture((parent, results) => {
    function run(outcome: 'success' | 'failure' | 'interrupt', mutated = false) {
      const workDir = mkdtempSync(join(parent, 'work-'));
      const callback = `fixture_blob=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
local_bootstrap() {
  [ "$#" -eq 5 ] && [ "$1" = --owner ] && [ "$2" = "$sha" ] &&
    [ "$3" = "$input" ] && [ "$4" = "$work" ] && [ "$5" = fresh ] || return 90
  [ -n "$attempt" ] && [ ! -e "$results/$attempt" ] && [ ! -L "$results/$attempt" ] || return 91
  show_initial_result "$results" "$attempt"
  case "$outcome" in
    success) return 0 ;;
    failure) return 47 ;;
    interrupt) kill -TERM "$$"; return 92 ;;
    *) return 93 ;;
  esac
}
outcome=$7
`;
      const script = mutated
        ? replaceOnce(
            safe,
            'if local_bootstrap --owner',
            'action=record\ninitial_result "$action" "$results" "$attempt"\nif local_bootstrap --owner',
          )
        : safe;
      return shell(
        callback + script,
        [
          sha,
          join(parent, 'input'),
          join(parent, 'missing-archives'),
          'fresh',
          '',
          workDir,
          outcome,
        ],
        parent,
      );
    }
    function attempt(stdout: string) {
      const match = stdout.match(/Installation attempt ID: ([0-9A-F-]+)\n/);
      assert.ok(match, stdout);
      return match[1];
    }
    const success = run('success');
    const successId = attempt(success.stdout);
    assert.equal(success.status, 0, success.stderr);
    assert.ok(success.stdout.endsWith(unknown));
    assert.equal(readFileSync(join(results, successId), 'utf8'), receipt(successId));
    for (const [outcome, status] of [
      ['failure', 47],
      ['interrupt', 1],
    ] as const) {
      const result = run(outcome);
      const id = attempt(result.stdout);
      assert.equal(result.status, status, result.stderr);
      assert.ok(result.stdout.endsWith(unknown));
      assert.equal(existsSync(join(results, id)), false);
      assert.equal(show(results, id, parent), unknown);
    }
    chmodSync(results, 0o755);
    const unavailable = run('success');
    const unavailableId = attempt(unavailable.stdout);
    assert.equal(unavailable.status, 0, unavailable.stderr);
    assert.ok(unavailable.stdout.endsWith(unknown));
    chmodSync(results, 0o700);
    assert.equal(existsSync(join(results, unavailableId)), false);
    const mutation = run('success', true);
    assert.equal(mutation.status, 91, mutation.stderr);
  });
});
