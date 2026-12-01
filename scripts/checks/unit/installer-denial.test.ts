const assert = require('node:assert/strict');
const test = require('node:test');
const { run } = require('../../../base/install-platform.js');

const denial = 'User executor is not allowed to run sudo on mac-fixture.';
const denied = /^User executor is not allowed to run sudo on [A-Za-z0-9_.-]+\.\n?$/;

function result(text: string, status: number, stream = 'stdout', limit?: number) {
  return run(
    '/usr/bin/perl',
    [
      '-e',
      'my ($text, $status, $stream) = @ARGV; print {$stream eq "stderr" ? *STDERR : *STDOUT} $text; exit $status;',
      text,
      String(status),
      stream,
    ],
    { denied, limit },
  );
}

test('exact denial with status 0 returns null', async () => {
  for (const stream of ['stdout', 'stderr']) assert.equal(await result(denial, 0, stream), null);
});

test('exact denial with status 1 returns null', async () => {
  for (const stream of ['stdout', 'stderr']) assert.equal(await result(denial, 1, stream), null);
});

test('successful permission listing, mixed output and unexpected text remain output', async () => {
  for (const text of ['(ALL) ALL\n', `${denial}\n(ALL) ALL\n`, `prefix ${denial}`, 'unexpected'])
    assert.equal((await result(text, 0)).toString(), text);
});

test('nonzero modified denial and other statuses remain errors', async () => {
  for (const [text, status] of [
    [`${denial}\n(ALL) ALL\n`, 1],
    ['unexpected', 1],
    [denial, 2],
  ] as const)
    await assert.rejects(result(text, status), { message: 'boundary-program' });
});

test('denial exceeding the output limit remains an error', async () => {
  await assert.rejects(result(denial, 1, 'stdout', denial.length - 1), {
    message: 'boundary-program',
  });
});
