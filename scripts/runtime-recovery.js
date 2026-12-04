'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = '/Library/Application Support/Foliome';
const base = path.join(root, 'base');
const node = path.join(base, 'node');
const admin = path.join(root, '.install');
const hex40 = /^[a-f0-9]{40}$/;
const hex64 = /^[a-f0-9]{64}$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const archiveNames = new Set(['node', 'codex', 'playwrightCore', 'pfHelper']);

// The operator pins this file's digest independently of the copy passed to sudo.
// This literal verifies the full source before writing or executing root code.
const firstRootCommand = String.raw`
use strict;
use warnings;
use Digest::SHA qw(sha256_hex);
use Fcntl qw(O_NOFOLLOW O_NONBLOCK O_RDONLY);
use File::Temp qw(tempdir);
umask 0077;
my ($file, $source, $target, $version, $digest) = @ARGV;
sub fail { die "recovery-bootstrap\n"; }
$^O eq 'darwin' && $< == 0 && $> == 0 && @ARGV == 5 &&
  $file =~ m{\A/private/tmp/foliome-recovery\.[A-Za-z0-9]{8}/tree/scripts/runtime-recovery\.js\z} &&
  $source =~ /\A[a-f0-9]{40}\z/ && $target =~ /\A[a-f0-9]{40}\z/ && $target ne $source &&
  $version =~ /\A(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\z/ &&
  $digest =~ /\A[a-f0-9]{64}\z/ or fail();
my @console = lstat('/dev/console');
@console && -c _ && $console[4] >= 501 or fail();
sysopen(my $input, $file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or fail();
my @s = stat($input);
@s && -f $input && $s[3] == 1 && $s[4] == $console[4] &&
  ($s[2] & 07777) == 0600 && $s[7] > 0 && $s[7] <= 131072 or fail();
binmode($input);
local $/ = \131073;
my $bytes = <$input>;
close($input) && defined($bytes) && length($bytes) == $s[7] &&
  sha256_hex($bytes) eq $digest or fail();
my $system = '/Library/Application Support/Foliome';
my $admin = "$system/.install";
for my $dir ('/', '/Library', '/Library/Application Support', $system, $admin, "$system/base") {
  my @s = lstat($dir);
  @s && -d _ && $s[4] == 0 && ($s[2] & 07022) == 0 or fail();
}
my @admin = lstat($admin);
($admin[2] & 07777) == 0700 && $admin[5] == 0 or fail();
my $node = "$system/base/node";
my @node = lstat($node);
@node && -f _ && $node[3] == 1 && $node[4] == 0 && $node[5] == 0 &&
  ($node[2] & 07777) == 0755 or fail();
system('/usr/bin/codesign', '--verify', '--strict', '--check-notarization', '-R',
  '=anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "HX7739G8FX"',
  $node) == 0 or fail();
my $sandbox = tempdir('runtime-recovery-XXXXXXXX', DIR => $admin, CLEANUP => 1);
my $program = "$sandbox/runtime-recovery.js";
open(my $out, '>', $program) or fail();
binmode($out) && (print {$out} $bytes) && close($out) or fail();
chdir '/' or fail();
my $status = system('/usr/bin/env', '-i', $node, '--disable-sigusr1', $program,
  'apply', $source, $target, $version);
exit($status == 0 ? 0 : 1);
`;

function trustedCommand(program, args, capture = false) {
  const result = spawnSync(program, args, {
    cwd: '/',
    env: {},
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    encoding: 'utf8',
  });
  if (result.status !== 0) throw Error('recovery-command');
  return result.stdout;
}

function checkBoundary() {
  if (
    trustedCommand(
      node,
      ['--disable-sigusr1', path.join(base, 'install-platform.js'), 'check-boundary'],
      true,
    ) !== 'refused'
  )
    throw Error('boundary-refused');
}

async function verifyTrustedTree(stage) {
  for (const { path: relative, sha256 } of stage.tree) {
    const file = path.join(stage.stagingDir, relative);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || (stat.mode & 0o077) !== 0)
      throw Error('release-stage');
    if (
      createHash('sha256')
        .update(await fs.readFile(file))
        .digest('hex') !== sha256
    )
      throw Error('release-stage');
  }
}

async function rootStage(from, target, version) {
  const platform = require(path.join(base, 'install-platform.js'));
  const { readInstallationRelease, releasePolicy } = require(
    path.join(base, 'installation-release.js'),
  );
  const { stageReleaseFromOrigin } = require(path.join(base, 'release-pipeline.js'));
  const owner = await platform.localOwner();
  const authority = await readInstallationRelease();
  if (
    owner.uid !== authority.ownerUid ||
    authority.initialSha !== from ||
    (authority.sha !== from && authority.sha !== target)
  )
    throw Error('boundary-state');
  const scratch = path.dirname(__filename);
  const program = await fs.lstat(__filename);
  if (
    path.dirname(scratch) !== admin ||
    !/^runtime-recovery-[A-Za-z0-9]{8}$/.test(path.basename(scratch)) ||
    !platform.fileMode(program, 0, 0o600, 0)
  )
    throw Error('recovery-input');
  await platform.rootParents(scratch);
  await platform.requireAcl(scratch, []);
  await platform.requireAcl(__filename, []);
  const prefix =
    'Library/Application Support/Foliome/data/install-staging/' + target + '/.release-artifacts/';
  const stage = await stageReleaseFromOrigin(
    { commit: target, version },
    {
      mode: 'admin',
      policy: releasePolicy('1.0.16', authority),
      scratchRoot: scratch,
      stagingRoot: scratch,
      productionErrors: true,
    },
    {
      readArchive: (name, limit) => {
        if (!archiveNames.has(name)) throw Error('release-stage');
        return platform.readOwnerStage(owner.home, owner.uid, prefix + name, 0o600, limit);
      },
    },
  );
  if (!stage.ok || stage.sha !== target || stage.version !== version)
    throw Error(stage.code ?? 'release-verification');
  await verifyTrustedTree(stage);
  const source = path.join(stage.stagingDir, 'base');
  const { recoverySource, recoveryPhase } = require(path.join(source, 'installation-release.js'));
  if (recoverySource !== from) throw Error('boundary-state');
  const pending = !!(await platform.stat(platform.rootFence));
  const phase = recoveryPhase(authority, target, version, pending);
  if (phase === 'complete') throw Error('boundary-state');
  const { installApprovedSystem } = require(path.join(source, 'install-production.js'));
  await installApprovedSystem(target, false, { version, stage });
}

async function ownerStage(from, target, version, digest, archives) {
  if (
    !hex64.test(digest ?? '') ||
    !archives ||
    !path.isAbsolute(archives) ||
    path.normalize(archives) !== archives
  )
    throw Error('recovery-input');
  const uid = process.getuid();
  const console = await fs.lstat('/dev/console');
  const source = await fs.lstat(__filename);
  const directory = await fs.lstat(archives);
  if (
    uid < 501 ||
    console.uid !== uid ||
    !console.isCharacterDevice() ||
    !source.isFile() ||
    source.uid !== uid ||
    (source.mode & 0o7777) !== 0o600 ||
    createHash('sha256')
      .update(await fs.readFile(__filename))
      .digest('hex') !== digest ||
    !directory.isDirectory() ||
    directory.uid !== uid ||
    (directory.mode & 0o7777) !== 0o700
  )
    throw Error('recovery-input');
  const { readPrivate } = require('../base/first-install.js');
  const { recoverySource } = require('../base/installation-release.js');
  const { recoverApprovedRelease } = require('../base/launcher.js');
  if (from !== recoverySource) throw Error('boundary-state');
  await recoverApprovedRelease({
    sha: target,
    version,
    checkBoundary,
    readArchive: (name, limit) => {
      if (!archiveNames.has(name)) throw Error('release-stage');
      return readPrivate(path.join(archives, name), limit);
    },
    approveRoot: (sha) => {
      assert.equal(sha, target);
      trustedCommand('/usr/bin/sudo', [
        '--',
        '/usr/bin/env',
        '-i',
        '/usr/bin/perl',
        '-e',
        firstRootCommand,
        '--',
        __filename,
        from,
        target,
        version,
        digest,
      ]);
    },
  });
  process.stdout.write('recovery-complete\n');
}

async function main() {
  const [mode, from, target, version, digest, archives] = process.argv.slice(2);
  const { hasCleanInstallerEnvironment } = require(path.join(base, 'install-platform.js'));
  if (
    process.platform !== 'darwin' ||
    process.arch !== 'arm64' ||
    process.cwd() !== '/' ||
    process.execPath !== node ||
    process.execArgv.join(' ') !== '--disable-sigusr1' ||
    process.getuid() !== process.geteuid() ||
    !hasCleanInstallerEnvironment() ||
    !hex40.test(from ?? '') ||
    !hex40.test(target ?? '') ||
    !versionPattern.test(version ?? '')
  )
    throw Error('recovery-input');
  if (mode === 'prepare' && process.argv.length === 8 && process.getuid() >= 501)
    return ownerStage(from, target, version, digest, archives);
  if (mode === 'apply' && process.argv.length === 6 && process.getuid() === 0)
    return rootStage(from, target, version);
  throw Error('recovery-input');
}

main().catch((error) => {
  const code = /^[a-z][a-z0-9-]{2,63}$/.test(error.message) ? error.message : 'recovery-failed';
  process.stderr.write(code + '\n');
  process.exitCode = 1;
});
