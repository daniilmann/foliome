const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('primary bootstrap admits only a private bounded owner archive through the release reader', () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-boundary-'));
  const work = path.join(temporary, 'work');
  const archives = path.join(work, 'archives');
  const archive = path.join(archives, 'node');
  const reader = path.resolve('base/read-release-file.pl');
  const uid = process.getuid!();
  const bytes = Buffer.from('synthetic archive');
  const limit = bytes.length;
  const read = (root = work, relative = 'archives/node', owner = uid, max = limit) =>
    spawnSync('/usr/bin/perl', [reader, root, relative, String(owner), '600', String(max)]);
  const rejected = (
    label: string,
    root = work,
    relative = 'archives/node',
    owner = uid,
    max = limit,
  ) => {
    const result = read(root, relative, owner, max);
    assert.equal(result.status, 1, label);
    assert.equal(result.stdout.length, 0, label);
  };
  try {
    fs.mkdirSync(work, { mode: 0o700 });
    fs.mkdirSync(archives, { mode: 0o700 });
    fs.writeFileSync(archive, bytes, { mode: 0o600 });
    const valid = read();
    assert.equal(valid.status, 0);
    assert.deepEqual(valid.stdout, bytes);
    rejected('wrong owner', work, 'archives/node', uid + 1);
    rejected('size exceeds limit', work, 'archives/node', uid, limit - 1);
    fs.chmodSync(work, 0o755);
    rejected('work is not private');
    fs.chmodSync(work, 0o700);
    fs.chmodSync(archives, 0o755);
    rejected('archives is not private');
    fs.chmodSync(archives, 0o700);
    fs.chmodSync(archive, 0o644);
    rejected('archive is not private');
    fs.chmodSync(archive, 0o600);
    fs.linkSync(archive, path.join(temporary, 'hardlink'));
    rejected('archive has a hardlink');
    fs.unlinkSync(path.join(temporary, 'hardlink'));
    fs.renameSync(archive, path.join(temporary, 'node'));
    fs.symlinkSync(path.join(temporary, 'node'), archive);
    rejected('archive is a symlink');
    fs.unlinkSync(archive);
    fs.renameSync(path.join(temporary, 'node'), archive);
    fs.renameSync(archives, path.join(temporary, 'archives'));
    fs.symlinkSync(path.join(temporary, 'archives'), archives);
    rejected('archives is a symlink');
    fs.unlinkSync(archives);
    fs.renameSync(path.join(temporary, 'archives'), archives);
    fs.symlinkSync(work, path.join(temporary, 'work-link'));
    rejected('work is a symlink', path.join(temporary, 'work-link'));
    rejected('path escapes work', work, '../work/archives/node');
    fs.unlinkSync(archive);
    fs.mkdirSync(archive, { mode: 0o700 });
    rejected('archive is not a regular file');

    const bootstrap = fs.readFileSync('base/bootstrap-root.pl', 'utf8');
    const assemble = bootstrap.slice(
      bootstrap.indexOf('sub assemble {'),
      bootstrap.indexOf('sub boot {'),
    );
    const tar = assemble.indexOf("'/usr/bin/tar'");
    assert.ok(tar > 0, 'bootstrap must process the archive');
    const beforeTar = assemble.slice(0, tar);
    assert.ok(
      /\/usr\/bin\/perl[^;]*read-release-file\.pl/s.test(beforeTar),
      'bootstrap must invoke the verified release reader before processing the archive',
    );
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
