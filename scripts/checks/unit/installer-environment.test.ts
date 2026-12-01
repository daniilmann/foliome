const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { spawnSync }: typeof import('node:child_process') = require('node:child_process');
const { test }: typeof import('node:test') = require('node:test');

const probe = '--probe-installer-environment';
const encodingKey = '__CF_USER_TEXT_ENCODING';
const extraKey = 'FOLIOME_TEST_EXTRA';
const isMac = process.platform === 'darwin';

function runGuard(env: NodeJS.ProcessEnv): { before: string[]; clean: boolean; after: string[] } {
  const child = spawnSync(
    process.execPath,
    ['--disable-sigusr1', '--require', require.resolve('../check-set.cjs'), __filename, probe],
    { cwd: '/', env, encoding: 'utf8', timeout: 5000 },
  );
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

if (process.argv[2] === probe) {
  const before = Object.keys(process.env).sort();
  const {
    hasCleanInstallerEnvironment,
  }: { hasCleanInstallerEnvironment: () => boolean } = require('../../../base/install-platform.js');
  const clean = hasCleanInstallerEnvironment();
  const after = Object.keys(process.env).sort();
  process.stdout.write(JSON.stringify({ before, clean, after }));
} else {
  test('accepts an empty launch environment and removes the macOS text encoding key', () => {
    const { before, clean, after } = runGuard({});
    if (isMac && process.arch !== 'arm64') {
      assert.deepEqual(
        before.filter((key) => key !== encodingKey),
        [],
      );
    } else {
      assert.deepEqual(before, isMac ? [encodingKey] : []);
    }
    assert.equal(clean, true);
    assert.deepEqual(after, []);
  });

  test('accepts the text encoding key only on macOS', () => {
    const { before, clean, after } = runGuard({ [encodingKey]: '0:0:0' });
    assert.deepEqual(before, [encodingKey]);
    assert.equal(clean, isMac);
    assert.deepEqual(after, isMac ? [] : [encodingKey]);
  });

  test('rejects an extra environment key even when the text encoding key is present', () => {
    const extra = { [extraKey]: 'present' };
    for (const env of [extra, { ...extra, [encodingKey]: '0:0:0' }]) {
      const { before, clean, after } = runGuard(env);
      assert.ok(before.includes(extraKey));
      if (Object.hasOwn(env, encodingKey)) assert.ok(before.includes(encodingKey));
      assert.equal(clean, false);
      assert.deepEqual(after, isMac ? [extraKey] : before);
    }
  });
}
