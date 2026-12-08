'use strict';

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
const initialSha = 'd9a712c05abf8f92f5824b61ef84b1764ef8b812';
const networkSource = '2899de2966a9f245eeebbbddab6171aea3c4cff6';
const networkActive = 'c2563d379dc802c0fb3d0ec6bc34b6ba6659f36c';
const archiveNames = new Set(['node', 'codex', 'playwrightCore', 'pfHelper']);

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
  const { readInstallationRelease, parseInstallationRelease, releasePolicy } = require(
    path.join(base, 'installation-release.js'),
  );
  const { stageReleaseFromOrigin } = require(path.join(base, 'release-pipeline.js'));
  const owner = await platform.localOwner();
  const scratch = path.dirname(__filename);
  const program = await fs.lstat(__filename);
  if (
    path.dirname(scratch) !== admin ||
    !/^runtime-recovery-[A-Za-z0-9_]{8}$/.test(path.basename(scratch)) ||
    !platform.fileMode(program, 0, 0o600, 0)
  )
    throw Error('recovery-input');
  await platform.rootParents(scratch);
  await platform.requireAcl(scratch, []);
  await platform.requireAcl(__filename, []);
  const pending = !!(await platform.stat(platform.rootFence));
  const authority = await readInstallationRelease().catch(async (error) => {
    if (!pending || error.code !== 'ENOENT') throw error;
    const file = path.join(scratch, 'authority.json');
    const handle = await platform.openProtectedFile(file, 0o600, 131072);
    try {
      return parseInstallationRelease(JSON.parse(await handle.readFile('utf8')));
    } finally {
      await handle.close();
    }
  });
  const network = from === networkSource;
  const sourceVersion = network ? '1.0.17' : '1.0.16';
  if (
    owner.uid !== authority.ownerUid ||
    authority.initialSha !== initialSha ||
    !(
      (authority.sha === from && authority.version === sourceVersion) ||
      (pending && authority.sha === target && authority.version === version)
    )
  )
    throw Error('boundary-state');
  const prefix =
    'Library/Application Support/Foliome/data/install-staging/' + target + '/.release-artifacts/';
  const stage = await stageReleaseFromOrigin(
    { commit: target, version },
    {
      mode: 'admin',
      policy: releasePolicy(network ? '1.0.23' : sourceVersion, authority),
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
  if (network) {
    const script = stage.tree.find(({ path }) => path === 'scripts/runtime-recovery.js');
    const { parseHandoff } = require(path.join(base, 'install-production.js'));
    const handoff = parseHandoff(
      JSON.parse(
        await platform.readOwnerStage(
          owner.home,
          owner.uid,
          'Library/Application Support/Foliome/data/updates/handoff.json',
          0o600,
          4096,
        ),
      ),
    );
    if (
      script?.sha256 !==
        createHash('sha256')
          .update(await fs.readFile(__filename))
          .digest('hex') ||
      handoff.kind !== 'update' ||
      !handoff.password ||
      handoff.current !== networkActive ||
      handoff.fromVersion !== '1.0.23' ||
      handoff.sha !== target ||
      handoff.version !== version ||
      ['id', 'runId', 'attempt'].some((key) => handoff.workflow[key] !== stage.workflow[key])
    )
      throw Error('boundary-state');
  }
  const source = path.join(stage.stagingDir, 'base');
  const { installApprovedSystem } = require(path.join(source, 'install-production.js'));
  await installApprovedSystem(target, false, { from, version, stage });
}

async function ownerStage(from, target, version, digest, archives, finish) {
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
  const { recoverApprovedRelease } = require('../base/launcher.js');
  const decision = await recoverApprovedRelease({
    from,
    sha: target,
    version,
    checkBoundary,
    readArchive: (name, limit) => {
      if (!archiveNames.has(name)) throw Error('release-stage');
      return readPrivate(path.join(archives, name), limit);
    },
    finish,
  });
  process.stdout.write(decision + '\n');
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
    (from !== initialSha &&
      !(
        from === networkSource &&
        version === '1.0.24' &&
        target !== initialSha &&
        target !== networkActive
      )) ||
    !hex40.test(target ?? '') ||
    target === from ||
    !versionPattern.test(version ?? '')
  )
    throw Error('recovery-input');
  if (
    (mode === 'prepare' || mode === 'finish') &&
    process.argv.length === 8 &&
    process.getuid() >= 501
  )
    return ownerStage(from, target, version, digest, archives, mode === 'finish');
  if (mode === 'apply' && process.argv.length === 6 && process.getuid() === 0)
    return rootStage(from, target, version);
  throw Error('recovery-input');
}

main().catch((error) => {
  const code = /^[a-z][a-z0-9-]{2,63}$/.test(error.message) ? error.message : 'recovery-failed';
  process.stderr.write(code + '\n');
  process.exitCode = 1;
});
