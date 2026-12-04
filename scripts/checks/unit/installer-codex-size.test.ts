const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const { createHash }: typeof import('node:crypto') = require('node:crypto');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const processApi: typeof import('node:child_process') = require('node:child_process');

const megabyte = 1024 * 1024;
// The installed vendor binary crosses the archive limit after decompression.
const vendorSize = 270_815_376;
const maxBinary = 512 * megabyte;

function zeroDigest(length: number) {
  const block = Buffer.alloc(megabyte);
  const hash = createHash('sha256');
  for (let remaining = length; remaining > 0; remaining -= block.length)
    hash.update(block.subarray(0, Math.min(remaining, block.length)));
  return hash.digest('hex');
}

test('проверяет распакованный Codex на обоих краях предела бинарника', async (t) => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'foliome-codex-size-'));
  const binary = path.join(scratch, 'codex');
  await fs.writeFile(binary, Buffer.alloc(0), { mode: 0o600 });
  await fs.chmod(binary, 0o755);
  // Only the system ownership and path are emulated. The file, size and streaming hash are real.
  const sha = 'e'.repeat(40);
  const trusted = '/Library/Application Support/Foliome/executor/share/' + sha + '/codex';
  const translate = (name: string) => {
    assert.ok(name === trusted || trusted.startsWith(name === '/' ? name : name + '/'));
    return name === trusted ? binary : scratch;
  };
  const asRoot = (stat: import('node:fs').Stats) => Object.assign(stat, { uid: 0, gid: 0 });
  const lstat = fs.lstat;
  const open = fs.open;
  const spawn = processApi.spawn;
  t.mock.method(fs, 'lstat', async (name: string) => asRoot(await lstat(translate(name))));
  t.mock.method(fs, 'open', async (name: string, flags: number) => {
    const handle = await open(translate(name), flags);
    const stat = handle.stat.bind(handle);
    t.mock.method(handle, 'stat', async () => asRoot(await stat()));
    return handle;
  });
  const modulePath = require.resolve('../../../base/install-platform.js');
  const previous = require.cache[modulePath];
  try {
    delete require.cache[modulePath];
    const spawnMock = t.mock.method(
      processApi,
      'spawn',
      (program: string, args: string[], options: import('node:child_process').SpawnOptions) => {
        assert.equal(program, '/bin/ls');
        assert.equal(args[0], '-lde');
        return spawn(program, ['-lde', translate(args[1])], options);
      },
    );
    const {
      installedCodexDigest,
    }: {
      installedCodexDigest: (sha: string, expected: string) => Promise<string>;
    } = require(modulePath);
    spawnMock.mock.restore();

    for (const size of [vendorSize, maxBinary]) {
      await fs.truncate(binary, size);
      const expected = zeroDigest(size);
      assert.equal(await installedCodexDigest(sha, expected), expected);
      if (size === vendorSize)
        await assert.rejects(installedCodexDigest(sha, '0'.repeat(64)), /boundary-base/);
    }
    await fs.truncate(binary, maxBinary + 1);
    await assert.rejects(installedCodexDigest(sha, '0'.repeat(64)), /boundary-permissions/);
  } finally {
    t.mock.restoreAll();
    delete require.cache[modulePath];
    if (previous) require.cache[modulePath] = previous;
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
