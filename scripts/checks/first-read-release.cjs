'use strict';

const { createHash } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { execute } = require('./first-read-process.cjs');
const { artifactLimits } = require('./first-read-input.cjs');

const planner = 'base/system-install-layout.js';
const manifestPath = 'release/manifest.json';
const lockedBase = '65ee175bf8843234ff1eded46d7bada244d48835';
const lockedApp = 'c8f7a2674a6abcba01dea13912c0b9bc70c05493';
const sha = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const pass = (actual, metadata) => ({ actual, metadata });
const fail = (actual) => ({ actual });
const blocked = (reason) => ({ reason });

async function git(repository, env, signal, ...args) {
  return execute('/usr/bin/git', ['-C', repository, '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repository,
    env,
    signal,
    capture: true,
  });
}

async function commitTree(repository, env, signal, commit) {
  const type = await git(repository, env, signal, 'cat-file', '-t', commit);
  if (type.code !== 0) return { observation: blocked(type.reason ?? 'commit-missing') };
  if (type.output !== 'commit\n') return { observation: fail('wrong-object-type') };
  const raw = await git(repository, env, signal, 'cat-file', 'commit', commit);
  if (raw.code !== 0) return { observation: blocked(raw.reason ?? 'commit-missing') };
  const lines = raw.output.split('\n\n', 1)[0].split('\n');
  const tree = /^tree ([a-f0-9]{40})$/.exec(lines[0])?.[1];
  if (!tree) return { observation: fail('invalid-commit') };
  const parents = lines.filter((line) => line.startsWith('parent ')).map((line) => line.slice(7));
  const result = await git(repository, env, signal, 'ls-tree', '-r', '-z', tree);
  if (result.code !== 0) return { observation: blocked(result.reason ?? 'tree-unavailable') };
  const entries = result.output
    .split('\0')
    .slice(0, -1)
    .map((line) => {
      const [, mode, blob, file] =
        /^(100(?:644|755)) blob ([a-f0-9]{40})\t([^\r\n]+)$/.exec(line) ?? [];
      return { mode, blob, file };
    });
  if (
    !entries.length ||
    entries.length > 2000 ||
    entries.some(
      ({ mode, file }) =>
        !mode ||
        !file
          .split('/')
          .every((part) => part.length <= 255 && !['.', '..', '.git'].includes(part.toLowerCase())),
    ) ||
    new Set(entries.map(({ file }) => file.toLowerCase())).size !== entries.length
  )
    return { observation: fail('invalid-tree') };
  return {
    tree,
    parents,
    files: new Map(entries.map(({ file, ...entry }) => [file, entry])),
    observation: pass('exact-commit', { commit, tree, parents }),
  };
}

async function jsonBlob(repository, env, signal, commit, file) {
  const fetched = await git(repository, env, signal, 'show', commit + ':' + file);
  if (fetched.code !== 0) return { reason: fetched.reason ?? 'file-missing' };
  try {
    return { data: JSON.parse(fetched.output), sha256: digest(fetched.output) };
  } catch {
    return { data: null };
  }
}

function validManifest(data) {
  return (
    data?.schema === 'foliome-release/1' &&
    version.test(data.version) &&
    /^26\.13\.\d+$/.test(data.node?.version) &&
    sha256.test(data.node?.sha256) &&
    version.test(data.codex?.version) &&
    sha256.test(data.codex?.sha256) &&
    data.codex.url ===
      'https://github.com/openai/codex/releases/download/rust-v' +
        data.codex.version +
        '/codex-aarch64-apple-darwin.tar.gz' &&
    version.test(data.playwrightCore?.version) &&
    /^sha512-[A-Za-z0-9+/]{86}==$/.test(data.playwrightCore?.integrity) &&
    sha256.test(data.pfHelper?.sha256) &&
    typeof data.rootChange === 'boolean' &&
    typeof data.baseChange === 'boolean'
  );
}

async function packageTree(repository, env, signal, commit) {
  const [manifest, pkg, lock] = await Promise.all(
    [manifestPath, 'package.json', 'package-lock.json'].map((file) =>
      jsonBlob(repository, env, signal, commit, file),
    ),
  );
  const missing = [manifest, pkg, lock].find(({ reason }) => reason);
  if (missing) return { observation: blocked(missing.reason) };
  const release = manifest.data;
  if (!validManifest(release)) return { observation: fail('manifest-invalid') };
  const runtime = lock.data?.packages?.['node_modules/playwright-core'];
  const root = lock.data?.packages?.[''];
  const onlyRuntime = (item) =>
    item?.name === pkg.data?.name &&
    item?.version === release.version &&
    Object.keys(item.dependencies ?? {}).length === 1 &&
    item.dependencies['playwright-core'] === release.playwrightCore.version &&
    item.engines?.node === release.node.version;
  if (
    !pkg.data?.name ||
    pkg.data.type !== 'commonjs' ||
    !onlyRuntime(pkg.data) ||
    !onlyRuntime(root) ||
    lock.data.name !== pkg.data.name ||
    lock.data.version !== release.version ||
    lock.data.lockfileVersion !== 3 ||
    runtime?.version !== release.playwrightCore.version ||
    runtime.integrity !== release.playwrightCore.integrity ||
    runtime.resolved !==
      'https://registry.npmjs.org/playwright-core/-/playwright-core-' +
        release.playwrightCore.version +
        '.tgz'
  )
    return { observation: fail('package-lock-mismatch') };
  return {
    release,
    manifestSha256: manifest.sha256,
    observation: pass('package-tree-verified', {
      manifestSha256: manifest.sha256,
      packageSha256: pkg.sha256,
      lockSha256: lock.sha256,
      version: release.version,
      node: release.node.version,
      codex: release.codex.version,
      playwrightCore: release.playwrightCore.version,
    }),
  };
}

function relationships(commits, trees, packages) {
  if (!trees.prepare?.parents || !trees.target?.parents) return blocked('commit-missing');
  if (trees.target.parents.length !== 1 || trees.target.parents[0] !== commits.prepare)
    return fail('direct-parent-mismatch');
  if (commits.baselineBase !== lockedBase || commits.baselineApp !== lockedApp)
    return fail('baseline-pair-mismatch');
  if (
    !trees.baselineBase?.files ||
    !trees.baselineApp?.files ||
    !packages.baselineApp?.release ||
    !packages.prepare?.release ||
    !packages.target?.release
  )
    return blocked('package-tree-unavailable');
  const basePlanner = trees.baselineBase.files.get(planner)?.blob;
  if (
    !basePlanner ||
    trees.prepare.files.get(planner)?.blob !== basePlanner ||
    trees.target.files.get(planner)?.blob === basePlanner ||
    trees.prepare.files.get('.github/workflows/release.yml')?.blob !==
      trees.baselineApp.files.get('.github/workflows/release.yml')?.blob
  )
    return fail('transition-tree-mismatch');
  const { baselineApp, prepare, target } = packages;
  const versions = [baselineApp, prepare, target].map(({ release }) => release.version);
  function newer(left, right) {
    const a = left.split('.').map(BigInt);
    const b = right.split('.').map(BigInt);
    const different = a.findIndex((value, i) => value !== b[i]);
    return different >= 0 && a[different] > b[different];
  }
  if (
    !prepare.release.baseChange ||
    !target.release.baseChange ||
    !target.release.rootChange ||
    !newer(versions[1], versions[0]) ||
    !newer(versions[2], versions[1])
  )
    return fail('transition-manifest-mismatch');
  return pass('release-pair-verified', { directParent: commits.prepare });
}

function provenance(state, commit, tree, pkg) {
  if (!state) return blocked('synthetic-state-missing');
  if (!tree?.tree || !pkg?.release) return blocked('package-tree-unavailable');
  if (
    state.sha !== commit ||
    state.tree !== tree.tree ||
    state.manifestSha256 !== pkg.manifestSha256
  )
    return fail('provenance-mismatch');
  return pass('synthetic-origin-bound', {
    ...state.origin,
    tree: tree.tree,
    manifestSha256: pkg.manifestSha256,
  });
}

async function stageArtifact(file, destination, cap, signal) {
  const source = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await source.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > cap) return { invalid: true };
    const hashes = [createHash('sha256'), createHash('sha512')];
    const buffer = Buffer.alloc(Math.min(stat.size, 1024 ** 2));
    const copy = await fs.open(destination, 'wx', 0o600);
    let offset = 0;
    try {
      while (offset < stat.size) {
        signal.throwIfAborted();
        const { bytesRead } = await source.read(
          buffer,
          0,
          Math.min(buffer.length, stat.size - offset),
          offset,
        );
        if (!bytesRead) return { invalid: true };
        const chunk = buffer.subarray(0, bytesRead);
        const { bytesWritten } = await copy.write(chunk, 0, bytesRead, offset);
        if (bytesWritten !== bytesRead) return { invalid: true };
        for (const hash of hashes) hash.update(chunk);
        offset += bytesRead;
      }
    } finally {
      await copy.close();
    }
    const after = await source.stat();
    if (
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    )
      return { invalid: true };
    return {
      sha256: hashes[0].digest('hex'),
      integrity: 'sha512-' + hashes[1].digest('base64'),
      size: offset,
    };
  } finally {
    await source.close();
  }
}

async function stageArchives(directory, artifacts, release, signal) {
  if (!release) return { observation: blocked('package-tree-unavailable') };
  const names = Object.keys(artifactLimits);
  if (!artifacts || names.some((name) => !artifacts[name]))
    return { observation: blocked('artifacts-missing') };
  await fs.mkdir(directory, { mode: 0o700 });
  const paths = {};
  const metadata = {};
  const expected = {
    nodeArchive: release.node.sha256,
    codexArchive: release.codex.sha256,
    pfHelper: release.pfHelper.sha256,
  };
  for (const name of names) {
    const artifact = artifacts[name];
    const path = join(directory, name);
    let staged;
    try {
      staged = await stageArtifact(artifact.path, path, artifactLimits[name], signal);
    } catch {
      return { observation: blocked(signal.aborted ? 'timeout' : 'artifact-unavailable') };
    }
    if (
      staged.invalid ||
      staged.sha256 !== artifact.sha256 ||
      (expected[name] && staged.sha256 !== expected[name]) ||
      (name === 'playwrightArchive' && staged.integrity !== release.playwrightCore.integrity)
    )
      return { observation: fail('artifact-mismatch') };
    paths[name] = path;
    metadata[name] = { sha256: staged.sha256, size: staged.size };
  }
  return { observation: pass('artifact-bytes-verified', metadata), paths };
}

async function verifyHarness(directory, target) {
  if (!target?.files) return blocked('commit-missing');
  const files = (await fs.readdir(join(directory, 'scripts/checks')))
    .filter((name) => /^first-read-[a-z-]+\.(?:cjs|ts)$/.test(name))
    .sort();
  const blobs = {};
  for (const name of files) {
    const file = 'scripts/checks/' + name;
    const bytes = await fs.readFile(join(directory, file));
    const blob = createHash('sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex');
    if (target.files.get(file)?.blob !== blob) return fail('gate-source-mismatch');
    blobs[name] = blob;
  }
  return pass('gate-source-verified', { blobs });
}

async function checkout(repository, env, signal, directory, commit, tree) {
  if (!tree?.files) return blocked('commit-missing');
  const cloned = await git(
    repository,
    env,
    signal,
    'clone',
    '--quiet',
    '--shared',
    '--no-checkout',
    '--',
    repository,
    directory,
  );
  if (cloned.code !== 0) return blocked(cloned.reason ?? 'checkout-unavailable');
  const checked = await git(directory, env, signal, 'checkout', '--quiet', '--detach', commit);
  if (checked.code !== 0) return blocked(checked.reason ?? 'checkout-unavailable');
  const head = await git(directory, env, signal, 'rev-parse', 'HEAD', 'HEAD^{tree}');
  if (head.output !== commit + '\n' + tree.tree + '\n') return fail('checkout-mismatch');
  return pass('checkout-verified');
}

module.exports = {
  git,
  commitTree,
  packageTree,
  relationships,
  provenance,
  stageArchives,
  verifyHarness,
  checkout,
  pass,
  fail,
  blocked,
  digest,
  manifestPath,
  planner,
  sha,
  sha256,
};
