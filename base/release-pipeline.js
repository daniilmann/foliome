'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  isReleaseRepository,
  playwrightArchiveUrl,
  readReleaseArchives,
  readReleaseOrigin,
} = require('./release-origin.js');
const { fetchReleaseCommit, observeRelease } = require('./release-observation.js');
const {
  createProductionPublisherVerifier,
  registryReleaseSignature,
} = require('./publisher-verification.js');
const { isReleaseCheckPath, validateReleaseCandidate } = require(
  __dirname === '/Library/Application Support/Foliome/base'
    ? './release-policy.ts'
    : '../core/domain/release.ts',
);

const shaPattern = /^[a-f0-9]{40}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const packageNamePattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const installHooks = [
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'preprepare',
  'prepare',
  'postprepare',
  'dependencies',
];
const dependencyFields = [
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'bundledDependencies',
  'bundleDependencies',
];
const artifactNames = ['node', 'codex', 'playwrightCore'];
const refused = () => ({ ok: false });

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function only(value, key, expected) {
  return isObject(value) && Object.keys(value).length === 1 && value[key] === expected;
}

function hasInstallHook(value) {
  return (
    (value.hasInstallScript !== undefined && value.hasInstallScript !== false) ||
    (value.scripts !== undefined &&
      (!isObject(value.scripts) || installHooks.some((key) => Object.hasOwn(value.scripts, key))))
  );
}

function packageEvidence(entries, manifest, { metadata, publishedAgeDays }) {
  const pkg = JSON.parse(entries.get('package.json').bytes.toString('utf8'));
  const lock = JSON.parse(entries.get('package-lock.json').bytes.toString('utf8'));
  if (!isObject(lock?.packages) || entries.has('binding.gyp')) throw Error();
  const root = lock.packages[''];
  const runtime = lock.packages['node_modules/playwright-core'];
  for (const value of [pkg, root, runtime]) {
    if (
      !isObject(value) ||
      hasInstallHook(value) ||
      ['workspaces', 'overrides', ...dependencyFields].some((key) => Object.hasOwn(value, key))
    )
      throw Error();
  }
  const { version, integrity } = manifest.playwrightCore;
  const registryUrl = playwrightArchiveUrl(version);
  if (
    hasInstallHook(metadata) ||
    ['dependencies', ...dependencyFields].some(
      (key) =>
        metadata[key] !== undefined &&
        (!isObject(metadata[key]) || Object.keys(metadata[key]).length),
    ) ||
    typeof pkg.name !== 'string' ||
    !pkg.name ||
    pkg.type !== 'commonjs' ||
    lock.lockfileVersion !== 3 ||
    Object.hasOwn(lock, 'dependencies') ||
    [pkg, lock, root].some(
      (value) => value.name !== pkg.name || value.version !== manifest.version,
    ) ||
    [pkg, root].some(
      (value) =>
        !only(value.dependencies, 'playwright-core', version) ||
        !only(value.engines, 'node', manifest.node.version),
    ) ||
    runtime.version !== version ||
    runtime.resolved !== registryUrl ||
    runtime.integrity !== integrity ||
    ['dependencies', 'devDependencies'].some((key) => Object.hasOwn(runtime, key)) ||
    ['dev', 'optional', 'devOptional', 'link', 'inBundle'].some(
      (key) => runtime[key] !== undefined && runtime[key] !== false,
    ) ||
    metadata.dist?.tarball !== registryUrl ||
    metadata.dist.integrity !== integrity
  )
    throw Error();

  for (const [name, entry] of Object.entries(lock.packages)) {
    if (name === '' || name === 'node_modules/playwright-core') continue;
    if (
      !isObject(entry) ||
      !name.startsWith('node_modules/') ||
      !name
        .slice('node_modules/'.length)
        .split('/node_modules/')
        .every((part) => packageNamePattern.test(part)) ||
      entry.dev !== true ||
      entry.link ||
      entry.inBundle ||
      hasInstallHook(entry)
    )
      throw Error();
  }
  const dev = pkg.devDependencies === undefined ? {} : pkg.devDependencies;
  const devLock = root.devDependencies === undefined ? {} : root.devDependencies;
  if (
    !isObject(dev) ||
    !isObject(devLock) ||
    Object.keys(dev).length !== Object.keys(devLock).length
  )
    throw Error();
  for (const [name, exact] of Object.entries(dev)) {
    if (
      name === 'playwright-core' ||
      !packageNamePattern.test(name) ||
      typeof exact !== 'string' ||
      !versionPattern.test(exact) ||
      !Object.hasOwn(devLock, name) ||
      devLock[name] !== exact ||
      lock.packages[`node_modules/${name}`]?.version !== exact
    )
      throw Error();
  }
  return [
    { name: 'playwright-core', version, integrity, hasInstallScript: false, publishedAgeDays },
  ];
}

function digest(algorithm, bytes, encoding) {
  return crypto.createHash(algorithm).update(bytes).digest(encoding);
}

function artifactEvidence(checked, observations) {
  const byName = new Map(checked.map((item) => [item.name, item]));
  const { manifest, codexBytes } = observations;
  const node = byName.get('node');
  const codex = byName.get('codex');
  const playwright = byName.get('playwrightCore');
  if (!node?.bytes.length || !codex || !playwright?.bytes.length || !codex.bytes.equals(codexBytes))
    throw Error();
  const integrity = `sha512-${digest('sha512', playwright.bytes, 'base64')}`;
  if (
    node.sha256 !== manifest.node.sha256 ||
    codex.sha256 !== manifest.codex.sha256 ||
    integrity !== manifest.playwrightCore.integrity ||
    byName.get('pfHelper')?.sha256 !== manifest.pfHelper?.sha256
  )
    throw Error();
  return {
    signatures: {
      node: { status: 'verified', sha256: node.sha256 },
      codex: { status: 'verified', sha256: codex.sha256 },
      playwrightCore: { status: 'verified', integrity },
    },
    archive: { sha256: playwright.sha256, integrity },
  };
}

function boundaryPath(name) {
  return /^(base|system)\//i.test(name);
}

function matchingBoundary(tree, manifest, installed) {
  if (manifest.rootChange !== false || manifest.baseChange !== false || !isObject(installed?.files))
    return false;
  const boundary = tree.filter((entry) => boundaryPath(entry.path));
  return (
    boundary.length === Object.keys(installed.files).length &&
    boundary.every(
      ({ path, mode, sha256 }) =>
        Object.hasOwn(installed.files, path) &&
        installed.files[path]?.mode === mode &&
        installed.files[path].sha256 === sha256,
    ) &&
    ['node', 'codex'].every(
      (name) =>
        manifest[name]?.version === installed[name]?.version &&
        manifest[name]?.sha256 === installed[name]?.sha256,
    )
  );
}

async function compose(input, checkBoundary, provideArtifacts, beforeStage = () => {}) {
  let checks;
  let version;
  let archive;
  let workflow;
  let pinnedCheckBlobs;
  let refusal;
  let runtime;
  let pfHelperSha256;
  const result = await observeRelease(input, async (tree) => {
    const entries = new Map(tree.map((entry) => [entry.path, entry]));
    const manifestBytes = entries.get('release/manifest.json')?.bytes;
    let committed;
    try {
      committed = JSON.parse(manifestBytes.toString('utf8'));
    } catch {
      refusal = Error('release-invalid');
      throw refusal;
    }
    version = input.version ?? committed?.version;
    if (
      typeof committed?.version !== 'string' ||
      !versionPattern.test(committed.version) ||
      typeof committed?.node?.version !== 'string' ||
      !/^26\.13\.(0|[1-9]\d*)$/.test(committed.node.version) ||
      typeof committed.node.sha256 !== 'string' ||
      !sha256Pattern.test(committed.node.sha256) ||
      typeof committed.codex?.sha256 !== 'string' ||
      !sha256Pattern.test(committed.codex.sha256)
    ) {
      refusal = Error('release-invalid');
      throw refusal;
    }
    if (committed.version !== version || !checkBoundary(tree, committed)) throw Error();

    let observations;
    const origin = await readReleaseOrigin({
      policy: input.policy,
      version,
      sha: input.commit,
      now: input.now,
      transport: input.transport,
      readArchive: input.readArchive,
      initial: input.initial,
      productionErrors: input.productionErrors,
      verifyBase: (observed) => {
        if (!observed.manifestBytes.equals(manifestBytes)) return false;
        observations = observed;
        return true;
      },
    }).catch((error) => {
      refusal = error;
      throw error;
    });
    if (!origin.ok) throw Error();
    workflow = {
      id: observations.run.workflow_id,
      runId: observations.run.id,
      attempt: observations.run.run_attempt,
    };
    const policy = { ...input.policy };
    if (input.initial) {
      pinnedCheckBlobs = Object.fromEntries(
        tree
          .filter(({ path }) => isReleaseCheckPath(path))
          .map(({ path, blobSha }) => [path, blobSha]),
      );
      policy.workflowId = workflow.id;
      policy.pinnedCheckBlobs = pinnedCheckBlobs;
    }
    const runtimeDependencies = packageEvidence(entries, committed, observations.registry);
    let provided;
    try {
      provided = await provideArtifacts(observations);
    } catch (error) {
      if (['network', 'network-timeout'].includes(error.message)) refusal = error;
      throw error;
    }
    const { artifacts, verifyPublisher } = provided;
    runtime = provided.runtime;
    pfHelperSha256 = committed.pfHelper?.sha256;
    const expectedArtifacts = pfHelperSha256 ? [...artifactNames, 'pfHelper'] : artifactNames;
    if (
      artifacts.length !== expectedArtifacts.length ||
      !expectedArtifacts.every((name) => artifacts.some((item) => item.name === name))
    )
      throw Error();

    return {
      artifacts,
      verifyPublisher,
      validate: async (checked) => {
        const { signatures, archive: checkedArchive } = artifactEvidence(checked, observations);
        const decision = validateReleaseCandidate(
          {
            tag: observations.tag,
            manifest: committed,
            run: observations.candidateRun,
            evidence: {
              commitSha: input.commit,
              tree: tree.map(({ path, mode, blobSha }) => ({ path, mode, blobSha })),
              runtimeDependencies,
              signatures,
            },
          },
          policy,
        );
        if (!decision.ok) {
          if (['manifest', 'tree'].includes(decision.code)) refusal = Error('release-invalid');
          return false;
        }
        await beforeStage();
        checks = decision.checks;
        archive = checkedArchive;
        return true;
      },
    };
  });
  if (refusal && input.productionErrors) throw refusal;
  if (!result.ok)
    return input.productionErrors ? { ok: false, code: 'release-observation' } : refused();
  return {
    ...result,
    sha: input.commit,
    version,
    checks,
    archive,
    workflow,
    pinnedCheckBlobs,
    runtime,
    ...(pfHelperSha256 && { pfHelperSha256 }),
  };
}

// Local test port. The repository and issuer ports are supplied by the fixture.
async function stageRelease(input) {
  try {
    const {
      repository,
      commit,
      expectedTree,
      allowedPaths,
      stagingRoot,
      policy,
      version,
      now,
      transport,
      artifacts,
      verifyPublisher,
    } = input;
    if (!expectedTree || typeof version !== 'string' || typeof transport !== 'function')
      return refused();
    return await compose(
      {
        repository,
        commit,
        manifest: expectedTree,
        allowedPaths,
        stagingRoot,
        policy,
        version,
        now,
        transport,
      },
      (tree, manifest) =>
        manifest.rootChange === false &&
        manifest.baseChange === false &&
        !tree.some(({ path }) => boundaryPath(path)),
      () => ({
        artifacts: artifacts.map(({ name, archivePath, signaturePath, sha256 }) => ({
          name,
          archivePath,
          signaturePath,
          sha256,
        })),
        verifyPublisher,
      }),
    );
  } catch {
    return refused();
  }
}

async function publisherArtifacts(
  { manifest, registry, codexBytes, pfHelperBytes },
  scratchRoot,
  readArchive,
  readNode,
) {
  const signature = registryReleaseSignature(registry.metadata);
  const { node, nodeArchive, playwright } = await readReleaseArchives(
    manifest.node.version,
    manifest.playwrightCore.version,
    registry.metadata.dist.tarball,
    readArchive,
    readNode,
  );
  const archives = [
    {
      name: 'node',
      kind: 'node',
      version: manifest.node.version,
      archiveName: nodeArchive,
      sha256: manifest.node.sha256,
      bytes: node,
      signature: Buffer.alloc(0),
    },
    {
      name: 'codex',
      kind: 'codex',
      version: manifest.codex.version,
      archiveName: 'codex-aarch64-apple-darwin.tar.gz',
      sha256: manifest.codex.sha256,
      bytes: codexBytes,
      signature: Buffer.alloc(0),
    },
    {
      name: 'playwrightCore',
      kind: 'playwright',
      version: manifest.playwrightCore.version,
      archiveName: `playwright-core-${manifest.playwrightCore.version}.tgz`,
      sha256: digest('sha256', playwright, 'hex'),
      bytes: playwright,
      signature,
    },
  ];
  const entries = archives.map(({ name, kind, version, archiveName, sha256 }) => ({
    name,
    kind,
    version,
    archiveName,
    sha256,
  }));
  const runtime = {};
  const verifyExternalPublisher = createProductionPublisherVerifier({
    entries,
    registry,
    scratchRoot,
    observeRuntime: (name, digest) => {
      runtime[name] = digest;
    },
  });
  if (manifest.pfHelper) {
    if (!Buffer.isBuffer(pfHelperBytes)) throw Error();
    runtime.pfHelper = manifest.pfHelper.sha256;
    archives.push({
      name: 'pfHelper',
      sha256: manifest.pfHelper.sha256,
      bytes: pfHelperBytes,
      signature: Buffer.alloc(0),
    });
  }
  return {
    artifacts: archives,
    runtime,
    verifyPublisher: (artifact) =>
      artifact.name === 'pfHelper'
        ? manifest.pfHelper !== undefined &&
          artifact.signature.length === 0 &&
          artifact.bytes.length > 0 &&
          artifact.bytes.length <= 1024 * 1024 &&
          digest('sha256', artifact.bytes, 'hex') === manifest.pfHelper.sha256
        : verifyExternalPublisher(artifact),
  };
}

// The installed caller supplies its policy and state separately from the selected SHA.
// Initial mode receives the exact locally approved commit and observes its version from Git.
// Administrative mode observes boundary bytes for the installer to authorize separately.
async function stageReleaseFromOrigin(selection, installed, readers = {}) {
  let scratch;
  const removeScratch = async () => {
    await fs.rm(scratch, { recursive: true, force: true });
    scratch = undefined;
  };
  try {
    const { commit, version } = selection;
    const productionErrors = installed.productionErrors === true;
    const scratchRoot = installed.scratchRoot ?? os.tmpdir();
    const { mode, stagingRoot, policy, boundary, rejectedShas } = structuredClone(installed);
    if (
      typeof commit !== 'string' ||
      !shaPattern.test(commit) ||
      !isReleaseRepository(policy?.repository) ||
      typeof stagingRoot !== 'string' ||
      !path.isAbsolute(stagingRoot) ||
      !['initial', 'update', 'owner', 'admin'].includes(mode)
    )
      return refused();
    if (mode === 'initial') {
      if (
        version !== undefined ||
        installed.approvedInitialSha !== commit ||
        policy.workflowId !== undefined ||
        policy.pinnedCheckBlobs !== undefined
      )
        return refused();
      policy.installedVersion = '0.0.0';
    } else if (
      (mode === 'update' || mode === 'owner') &&
      (typeof version !== 'string' ||
        !versionPattern.test(version) ||
        (mode === 'update' && !boundary) ||
        !Array.isArray(rejectedShas) ||
        rejectedShas.includes(commit) ||
        rejectedShas.some((sha) => typeof sha !== 'string' || !shaPattern.test(sha)))
    ) {
      return refused();
    }
    scratch = await fs.mkdtemp(path.join(scratchRoot, '.release-read-'));
    await fs.chmod(scratch, 0o700);
    const repository = path.join(scratch, 'git');
    try {
      await fetchReleaseCommit(repository, policy.repository, commit);
    } catch (error) {
      if (error.code === 'ETIMEDOUT') throw Error('network-timeout');
      const stderr = error.stderr?.toString('utf8').slice(0, 2048) ?? '';
      if (
        /Could not resolve host|Failed to connect|Operation timed out|(?:HTTP |URL returned error: )(?:429|5\d\d)|Connection (?:reset|closed)/i.test(
          stderr,
        )
      )
        throw Error('network');
      throw Error('release-observation');
    }
    return await compose(
      {
        repository,
        commit,
        stagingRoot,
        policy,
        version,
        initial: mode === 'initial',
        productionErrors,
        readArchive: readers.readArchive,
        now: new Date().toISOString(),
      },
      (tree, manifest) => mode !== 'update' || matchingBoundary(tree, manifest, boundary),
      (observed) => publisherArtifacts(observed, scratch, readers.readArchive, readers.readNode),
      removeScratch,
    );
  } catch (error) {
    if (installed.productionErrors)
      return {
        ok: false,
        code:
          error.code === 'ETIMEDOUT'
            ? 'network-timeout'
            : ['ci-awaiting', 'network', 'network-timeout', 'release-invalid'].includes(
                  error.message,
                )
              ? error.message
              : 'release-observation',
      };
    return refused();
  } finally {
    if (scratch) await removeScratch().catch(() => {});
  }
}

module.exports = { stageRelease, stageReleaseFromOrigin };
