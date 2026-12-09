'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { serialize } = require('node:v8');
const { setTimeout: delay } = require('node:timers/promises');
const { activationCommitted, exclusive, sameSelection } = require('./activation-state.js');
const {
  applyBootBoundary,
  installationJournal,
  syncDirectory,
} = require('./install-transaction.js');
const { pfReference, native: runNative } = require('./pf-reference.js');
const { planInstalledSystemInstall } = require('./system-install-layout.js');
const { stageReleaseFromOrigin } = require('./release-pipeline.js');
const {
  encodeInstallationRelease,
  initialProofSha256,
  keySetSha256,
  parseInstallationRelease,
  parseHandoff,
  readInstallationRelease,
  receiptDigest,
  assertNetworkRecoveryPfDelta,
  recoveryAuthorityPhase,
  recoveryPolicy,
  requireRecoveryHandoff,
  releasePolicy,
  isReleaseNewer,
} = require('./installation-release.js');
const { verifiedRuntime } = require('./publisher-verification.js');
const {
  materializeForInstaller,
  materializeRelease,
  releaseReceipt,
} = require('./release-materialization.js');
const {
  bootEvidence,
  checkLocalPfEffects,
  clearOwnedPfTables,
  expectedPfPolicy,
  installedCodexDigest,
  installedOwner,
  livePfPolicy,
  output,
  probeAsOwner,
  verifyPfRules,
  verifyPfTables,
  requireBootEvidence,
  authorize,
  base,
  checkLiveBoundary,
  checkSshContexts,
  dirMode,
  etcAlias,
  executorInstaller,
  fileMode,
  hostFile,
  lintProfiles,
  loadPf,
  localExecutor,
  localOwner,
  openProtectedFile,
  protectedDigest,
  pfFile,
  pfHelperFile,
  pfSnapshot,
  plist,
  readOwnerStage,
  requireAcl,
  restorePf,
  restoreSsh,
  root,
  rootFence,
  rootParents,
  run,
  setAcl,
  shaPattern,
  sshSnapshot,
  startSsh,
  swapDirectories,
  sshMain,
  sshProfile,
  stat,
  verifyHostKey,
} = require('./install-platform.js');

const authority = path.join(root, 'installation-release.json');
const admin = path.join(root, '.install');
const pendingFile = path.join(admin, 'pending.json');
const transitionResult = path.join(admin, 'transition-result.json');
const recoveryDisplayFile = path.join(root, 'recovery-display.json');
const node = path.join(base, 'node');
const sshDirectory = path.dirname(sshProfile);
const packages = ['node', 'codex', 'playwrightCore'];
const directoryFor = (home) => path.join(home, 'Library/Application Support/Foliome');
const maxArtifact = 256 * 1024 * 1024;
const maxPfHelper = 1024 * 1024;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isOwnerUid = (value) => Number.isSafeInteger(value) && value >= 501;
const trustedNames = [
  'activation-state.js',
  'first-install.js',
  'installation-release.js',
  'install-owner.js',
  'install-platform.js',
  'install-production.js',
  'install-root.js',
  'install-transaction.js',
  'launch',
  'launcher.js',
  'pf-reference.js',
  'publisher-verification.js',
  'read-release-file.pl',
  'release-materialization.js',
  'release-observation.js',
  'release-origin.js',
  'release-pipeline.js',
  'system-install-layout.js',
];
const trustedSource = new Map(trustedNames.map((file) => ['base/' + file, path.join(base, file)]));
trustedSource.set('base/bootstrap-root.pl', path.join(root, 'bootstrap-root.pl'));
trustedSource.set('core/domain/release.ts', path.join(base, 'release-policy.ts'));
trustedSource.set('core/domain/installed-config.ts', path.join(base, 'installed-config.ts'));

async function trustedFile(file, mode) {
  if (!fileMode(await fs.lstat(file), 0, mode, 0)) throw Error('boundary-base');
  await requireAcl(file, []);
}

async function observe(
  sha,
  current,
  scratch,
  owner,
  initialInstall,
  handoff,
  preparedArchives,
  verifiedStage,
) {
  const selectedVersion = handoff?.kind === 'update' ? handoff.fromVersion : '0.0.0';
  const prefix = 'Library/Application Support/Foliome/data/install-staging/' + sha + '/';
  const get = (relative, mode, limit) =>
    readOwnerStage(owner.home, owner.uid, prefix + relative, mode, limit);
  const evidence =
    verifiedStage ??
    (await stageReleaseFromOrigin(
      { commit: sha, version: handoff?.version },
      {
        mode: current ? 'admin' : 'initial',
        approvedInitialSha: current ? undefined : sha,
        stagingRoot: scratch,
        scratchRoot: scratch,
        policy: releasePolicy(selectedVersion, current),
        productionErrors: true,
      },
      preparedArchives
        ? { readArchive: (name, limit) => get('.release-artifacts/' + name, 0o600, limit) }
        : {},
    ));
  if (!evidence.ok || evidence.sha !== sha) throw Error(evidence.code ?? 'release-verification');
  if (
    handoff &&
    (evidence.version !== handoff.version || !sameWorkflow(evidence.workflow, handoff.workflow))
  )
    throw Error('release-verification');
  if (
    current?.initialSha === sha &&
    (evidence.checks !== 'pinned' ||
      evidence.workflow.runId !== current.initialWorkflow.runId ||
      evidence.workflow.attempt !== current.initialWorkflow.attempt)
  )
    throw Error('release-verification');

  const accepted = await fs.mkdtemp(path.join(scratch, 'accepted-'));
  const replacesBase = await compareBase(evidence.tree);
  for (const { path: relative, sha256: expected, mode } of evidence.tree) {
    const privateMode = mode === '100755' ? 0o700 : 0o600;
    const bytes = await get(relative, 0o600, 8 * 1024 * 1024);
    if (hash(bytes) !== expected) throw Error('release-stage');
    const target = path.join(accepted, relative);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.writeFile(target, bytes, { flag: 'wx', mode: privateMode });
  }

  await fs.mkdir(path.join(accepted, '.release-artifacts'), { mode: 0o700 });
  const selectedPackages = evidence.pfHelperSha256 ? [...packages, 'pfHelper'] : packages;
  for (const name of selectedPackages) {
    const relative = '.release-artifacts/' + name;
    const limit = name === 'pfHelper' ? maxPfHelper : maxArtifact;
    const observedFile = path.join(evidence.stagingDir, relative);
    const observedBytes =
      name === 'pfHelper'
        ? await readPfHelper(observedFile, 0o600)
        : await fs.readFile(observedFile);
    const bytes = preparedArchives ? observedBytes : await get(relative, 0o600, limit);
    if (bytes.length > limit || !bytes.equals(observedBytes)) throw Error('release-stage');
    await fs.writeFile(path.join(accepted, relative), bytes, { flag: 'wx', mode: 0o600 });
  }
  const keys = Object.fromEntries(
    await Promise.all(
      ['owner', 'launch', 'dev'].map(async (name) => {
        const key = (await get('.install-keys/' + name + '.pub', 0o600, 256)).toString('utf8');
        if (!/^ssh-ed25519 [A-Za-z0-9+/]{68}\n?$/.test(key)) throw Error('release-stage');
        return [name, key.trimEnd()];
      }),
    ),
  );
  const manifest = JSON.parse(
    await fs.readFile(path.join(accepted, 'release/manifest.json'), 'utf8'),
  );
  if (
    manifest.version !== evidence.version ||
    (initialInstall && current && manifest.version !== current.version)
  )
    throw Error('release-verification');
  return { stage: { ...evidence, stagingDir: accepted }, keys, manifest, replacesBase };
}

function sameWorkflow(left, right) {
  return (
    left &&
    right &&
    left.id === right.id &&
    left.runId === right.runId &&
    left.attempt === right.attempt
  );
}

function sameRecoveryHandoff(left, right) {
  return (
    sameSelection(left, right) &&
    left.kind === right.kind &&
    left.sha === right.sha &&
    left.version === right.version &&
    left.fromVersion === right.fromVersion &&
    left.password === right.password &&
    sameWorkflow(left.workflow, right.workflow)
  );
}

async function compareBase(tree, except) {
  const observed = new Map(tree.map((entry) => [entry.path, entry]));
  if (
    tree.some(
      ({ path: name }) => name.toLowerCase().startsWith('base/') && !trustedSource.has(name),
    )
  )
    throw Error('boundary-base');
  let changed = false;
  for (const [name, installed] of trustedSource) {
    const entry = observed.get(name);
    await trustedFile(installed, name === 'base/launch' ? 0o755 : 0o644);
    if (!entry || entry.mode !== '100644') throw Error('boundary-base');
    if (name !== except && hash(await fs.readFile(installed)) !== entry.sha256) {
      if (name === 'base/bootstrap-root.pl') throw Error('boundary-base');
      changed = true;
    }
  }
  return changed;
}

const plannerPath = 'base/system-install-layout.js';
const installedPlannerPath = path.join(root, plannerPath);
const originalBase = '65ee175bf8843234ff1eded46d7bada244d48835';
const originalApplication = 'c8f7a2674a6abcba01dea13912c0b9bc70c05493';
const originalVersion = '1.0.25';
const legacyPlanner = 'cc6bcdd5252602c79d5f6ecdc070ccb7a77ee471d71f9b9604e14875c2994476';
const directPlanner = '2bbe5ac75c6e979905310e0e46a2989d5ba052eca24f2a46b9505c9d7c5357c8';
const workerPath = path.join(root, 'executor/root/launch');
const directSetting = ', omit_tools_from=["code_mode","deferred"]';
const workerSetting =
  '  -c \'mcp_servers={ foliome = { command = "' +
  path.join(root, 'executor/root/channel-client') +
  '", enabled_tools = ["current_task","snapshot","readText"], required = true';
const workerSettingEnd = " } }' -c 'approval_policy=\"never\"' -c 'web_search=\"disabled\"' \\";
const workerLine = (mode) =>
  workerSetting + (mode === 'direct' ? directSetting : '') + workerSettingEnd;

function workerMode(digest) {
  if (digest === legacyPlanner) return 'legacy';
  if (digest === directPlanner) return 'direct';
}

function plannedWorker(plan) {
  const found = plan.files.filter((file) => file.path === workerPath);
  const [file] = found;
  if (
    plan.paths.root !== root ||
    found.length !== 1 ||
    file.uid !== 0 ||
    file.gid !== 0 ||
    file.mode !== 0o755 ||
    (file.acl !== undefined && (!Array.isArray(file.acl) || file.acl.length !== 0)) ||
    typeof file.content !== 'string'
  )
    throw Error('boundary-config');
  return file;
}

function transitionWorkerPlan(plan, from, to) {
  const file = plannedWorker(plan);
  const lines = file.content.split('\n');
  const source = workerLine(from);
  if (
    !['legacy', 'direct'].includes(from) ||
    !['legacy', 'direct'].includes(to) ||
    lines.filter((line) => line === source).length !== 1 ||
    lines.filter((line) => line.includes('mcp_servers={ foliome')).length !== 1 ||
    file.content.split('omit_tools_from').length !== (from === 'direct' ? 2 : 1)
  )
    throw Error('boundary-config');
  if (from === to) return plan;
  const content = lines.map((line) => (line === source ? workerLine(to) : line)).join('\n');
  return {
    ...plan,
    files: plan.files.map((item) => (item === file ? { ...file, content } : item)),
  };
}

async function verifyInstalledWorkerAndCommit(plan, { readSystemFile, commit }) {
  const worker = plannedWorker(plan);
  if (!(await readSystemFile(worker.path)).equals(Buffer.from(worker.content)))
    throw Error('boundary-refused');
  await commit();
}

async function readVerifiedFile(file, mode, limit, recheckPath = false) {
  const handle = await openProtectedFile(file, mode, limit);
  try {
    const before = await handle.stat();
    if (before.size < 1 || before.size > limit) throw Error('boundary-base');
    const bytes = Buffer.alloc(before.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw Error('boundary-base');
      offset += bytesRead;
    }
    const after = await (recheckPath ? fs.lstat(file) : handle.stat());
    if (
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.size !== before.size ||
      after.ctimeMs !== before.ctimeMs
    )
      throw Error('boundary-base');
    return bytes;
  } finally {
    await handle.close();
  }
}

function readPfHelper(file, mode) {
  return readVerifiedFile(file, mode, maxPfHelper);
}

async function installedRuntime(current) {
  const runtime = {
    node: await protectedDigest(node, 0o755, maxArtifact),
    codex: await installedCodexDigest(current.sha, current.runtime?.codex),
    planner: await protectedDigest(installedPlannerPath, 0o644, maxArtifact),
  };
  if (
    current.runtime &&
    (runtime.node !== current.runtime.node || runtime.planner !== current.runtime.planner)
  )
    throw Error('boundary-base');
  if (current.runtime?.pfHelper) {
    runtime.pfHelper = hash(await readPfHelper(pfHelperFile, 0o755));
    if (runtime.pfHelper !== current.runtime.pfHelper) throw Error('boundary-base');
  }
  await rootParents(path.dirname(pfFile));
  await trustedFile(pfFile, 0o644);
  if ((await fs.lstat(pfFile)).size > 65536 || hash(await fs.readFile(pfFile)) !== current.pfDigest)
    throw Error('boundary-pf');
  return runtime;
}

function fromOriginalApplication(selection) {
  return (
    selection?.kind === 'update' &&
    selection.current === originalApplication &&
    selection.fromVersion === originalVersion
  );
}

function isPreparationReceipt(info) {
  return (
    !info.workerDigest &&
    info.runtime?.planner === legacyPlanner &&
    info.sha !== info.initialSha &&
    info.sha !== originalApplication &&
    isReleaseNewer(info.version, originalVersion)
  );
}

async function verifyLegacyPreparation(info, owner, scratch) {
  if (!isPreparationReceipt(info) || !owner || info.ownerUid !== owner.uid)
    throw Error('incompatible');
  const directory = await fs.mkdtemp(path.join(scratch, '.prepare-'));
  try {
    const prefix = 'install-staging/' + info.sha + '/.release-artifacts/';
    const stage = await stageReleaseFromOrigin(
      { commit: info.sha, version: info.version },
      {
        mode: 'admin',
        stagingRoot: directory,
        scratchRoot: directory,
        policy: releasePolicy(originalVersion, info),
        productionErrors: true,
      },
      { readArchive: (name, limit) => readRecoveryOwnerData(owner, prefix + name, limit) },
    );
    if (!stage.ok || stage.sha !== info.sha || stage.version !== info.version)
      throw Error(stage.code ?? 'release-verification');
    const manifest = JSON.parse(
      await fs.readFile(path.join(stage.stagingDir, 'release/manifest.json'), 'utf8'),
    );
    const proof = await readRecoveryOwnerRecord(owner, 'updates/' + info.sha + '.json', 4096);
    if (
      manifest.baseChange !== true ||
      stage.workflow?.id !== info.initialWorkflow.id ||
      proof.previous !== originalApplication ||
      (proof.initialSha !== undefined && proof.initialSha !== info.initialSha) ||
      proof.checks !== stage.checks ||
      !sameWorkflow(stage.workflow, proof.workflow) ||
      !['node', 'codex', 'pfHelper'].every(
        (name) =>
          info.runtime[name] === stage.runtime?.[name] &&
          info.runtime[name] === proof.runtime?.[name],
      ) ||
      proof.runtime?.planner !== legacyPlanner ||
      (await compareBase(stage.tree))
    )
      throw Error('incompatible');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function requirePreparationReceipt(current, owner, scratch) {
  if (current.transition) {
    if (!fromOriginalApplication(current.transition)) throw Error('incompatible');
  } else {
    await verifyLegacyPreparation(current, owner, scratch);
  }
}

async function needsRoot({ stage, manifest, runtime, kind, selection, owner, scratch }, current) {
  const installed = await installedRuntime(current);
  const planners = stage.tree.filter((entry) => entry.path === plannerPath);
  const [planner] = planners;
  if (
    planners.length !== 1 ||
    planner.mode !== '100644' ||
    runtime.planner !== planner.sha256 ||
    manifest.pfHelper?.sha256 !== installed.pfHelper ||
    runtime.pfHelper !== installed.pfHelper
  )
    throw Error('incompatible');
  const sameRuntime = runtime.node === installed.node && runtime.codex === installed.codex;
  const verifiedStage =
    shaPattern.test(stage.sha) &&
    stage.sha !== current.sha &&
    ['pinned', 'changed'].includes(stage.checks) &&
    stage.workflow?.id === current.initialWorkflow.id;
  if (planner.sha256 !== installed.planner) {
    const forward =
      installed.planner === legacyPlanner &&
      planner.sha256 === directPlanner &&
      kind === 'update' &&
      manifest.baseChange === true &&
      manifest.rootChange === true &&
      selection?.current === current.sha &&
      selection.previous === originalApplication &&
      selection.fromVersion === current.version &&
      stage.parent === current.sha &&
      isReleaseNewer(manifest.version, current.version);
    const reverse =
      installed.planner === directPlanner &&
      planner.sha256 === legacyPlanner &&
      kind === 'previous' &&
      selection?.current === current.sha &&
      selection.previous === stage.sha &&
      selection.fromVersion === current.version &&
      current.transition?.kind === 'update' &&
      current.transition.previous === originalApplication &&
      current.transition.current === stage.sha &&
      current.transition.fromVersion === manifest.version &&
      isReleaseNewer(current.version, manifest.version);
    if (!sameRuntime || !verifiedStage || !(forward || reverse)) throw Error('incompatible');
    if (forward) {
      if (await compareBase(stage.tree, plannerPath)) throw Error('incompatible');
      await requirePreparationReceipt(current, owner, scratch);
    }
    return true;
  }
  const baseChanged =
    kind === 'update' && ((await compareBase(stage.tree)) || runtime.node !== installed.node);
  const rootChanged = runtime.codex !== installed.codex;
  if (
    kind === 'update' &&
    ((baseChanged && !manifest.baseChange) || (rootChanged && !manifest.rootChange))
  )
    throw Error('boundary-base');
  if (
    kind === 'previous' &&
    installed.planner === legacyPlanner &&
    selection?.current === current.sha &&
    selection.fromVersion === current.version &&
    selection.previous === originalApplication &&
    stage.sha === originalApplication &&
    manifest.version === originalVersion &&
    (current.transition
      ? fromOriginalApplication(current.transition)
      : isPreparationReceipt(current))
  ) {
    if (!sameRuntime || !verifiedStage) throw Error('incompatible');
    await requirePreparationReceipt(current, owner, scratch);
    return true;
  }
  return baseChanged || rootChanged;
}

const ownerDataRelative = 'Library/Application Support/Foliome/data/';
const inventoryLimit = 1024 * 1024;
const inventoryProbe = `
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const [home, uidText, gidText, sha, digest] = process.argv.slice(1);
  const uid = Number(uidText);
  const gid = Number(gidText);
  async function observe() {
    if (uid < 501 || process.getuid() !== uid || process.geteuid() !== uid ||
        process.getgid() !== gid || process.getegid() !== gid)
      throw Error('inventory-owner');
    const library = path.join(home, 'Library');
    const support = path.join(library, 'Application Support');
    const userRoot = path.join(support, 'Foliome');
    const app = path.join(userRoot, 'app');
    const releases = path.join(app, 'releases');
    const data = path.join(userRoot, 'data');
    const accepted = path.join(data, 'accepted');
    for (const dir of [home, library, support, userRoot, app, releases, data, accepted]) {
      const entry = await fs.lstat(dir);
      const mask = dir === library || dir === support ? 0o7022 : 0o7077;
      if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & mask))
        throw Error('inventory-path');
    }
    const base = path.dirname(process.execPath);
    const { verifyInventory } = require(path.join(base, 'launcher.js'));
    const files = await verifyInventory(path.join(releases, sha), path.join(accepted, sha + '.json'), sha, uid);
    if (digest === 'digest') {
      const { receiptDigest } = require(path.join(base, 'installation-release.js'));
      process.stdout.write(receiptDigest(files));
    } else process.stdout.write('ok');
  }
  observe().catch(() => { process.exitCode = 1; });
`;

async function verifyRecoveryInventory(owner, sha, expected) {
  if (!shaPattern.test(sha) || (expected !== undefined && !isDigest(expected)))
    throw Error('receipt');
  await rootParents(base);
  await trustedFile(node, 0o755);
  await trustedFile(path.join(base, 'launcher.js'), 0o644);
  if (expected !== undefined) await trustedFile(path.join(base, 'installation-release.js'), 0o644);
  const { home, uid, gid } = owner;
  const observed = await run(
    node,
    [
      '--disable-sigusr1',
      '-e',
      inventoryProbe,
      '--',
      home,
      String(uid),
      String(gid),
      sha,
      expected === undefined ? 'check' : 'digest',
    ],
    { uid, gid, limit: inventoryLimit, timeout: 15000 },
  ).catch((error) => {
    if (expected !== undefined) throw error;
    throw Error('restore-failed');
  });
  if (observed.toString('utf8') !== (expected ?? 'ok'))
    throw Error(expected === undefined ? 'restore-failed' : 'receipt');
}

function readRecoveryOwnerData(owner, relative, limit) {
  return readOwnerStage(owner.home, owner.uid, ownerDataRelative + relative, 0o600, limit);
}

function readRecoveryOwnerRecord(owner, relative, limit) {
  return readRecoveryOwnerData(owner, relative, limit).then((bytes) =>
    JSON.parse(bytes.toString('utf8')),
  );
}

async function readOwnerHandoff(owner) {
  return parseHandoff(await readRecoveryOwnerRecord(owner, 'updates/handoff.json', 4096));
}

async function verifyNetworkRecoveryCandidate({ stage, manifest, runtime }, current) {
  const installed = await installedRuntime(current);
  if (
    manifest.version !== '1.0.24' ||
    manifest.baseChange !== true ||
    manifest.rootChange !== true ||
    manifest.securityFix !== null ||
    manifest.securityNarrowing !== null ||
    stage.tree.some(({ path }) => /^(system|executor)\//i.test(path)) ||
    !installed.pfHelper ||
    manifest.pfHelper?.sha256 !== installed.pfHelper ||
    !['node', 'codex', 'pfHelper'].every((name) => runtime[name] === installed[name]) ||
    !stage.tree.some(({ path, sha256 }) => path === plannerPath && sha256 !== installed.planner) ||
    !(await compareBase(stage.tree))
  )
    throw Error('incompatible');
  return true;
}

async function verifyObservedRecoveryReceipt(stage, materialized, previous, owner) {
  const { sha } = stage;
  const receipt = await readRecoveryOwnerRecord(owner, 'accepted/' + sha + '.json', inventoryLimit);
  const proof = await readRecoveryOwnerRecord(owner, 'updates/' + sha + '.json', 4096);
  const verified = releaseReceipt(materialized);
  const planner = stage.tree.find(({ path }) => path === plannerPath)?.sha256;
  if (
    receipt.sha !== verified.sha ||
    Object.keys(receipt).length !== 2 ||
    receiptDigest(verified.files) !== proof.receipt ||
    receiptDigest(receipt.files) !== proof.receipt ||
    proof.previous !== previous ||
    proof.checks !== stage.checks ||
    !sameWorkflow(stage.workflow, proof.workflow) ||
    Object.keys(proof.workflow).length !== 3 ||
    Object.keys(proof.runtime).length !== 4 ||
    !['node', 'codex', 'pfHelper'].every((name) => proof.runtime[name] === stage.runtime[name]) ||
    proof.runtime.planner !== planner
  )
    throw Error('receipt');
  if (process.getuid() === 0)
    await verifyRecoveryInventory(owner, sha, receiptDigest(verified.files));
  return { files: verified.files, workflow: stage.workflow };
}

async function materializeRecoveryReceipt(stage, previous, scratch, owner) {
  const releasesRoot = await fs.mkdtemp(path.join(scratch, 'receipt-'));
  const materialize = process.getuid() === 0 ? materializeForInstaller : materializeRelease;
  try {
    const materialized = await materialize({ stage, approval: stage.sha, releasesRoot });
    if (!materialized.ok) throw Error('release-materialization');
    return await verifyObservedRecoveryReceipt(stage, materialized, previous, owner);
  } finally {
    await fs.rm(releasesRoot, { recursive: true, force: true });
  }
}

async function verifyNetworkRecoveryReceipt(selection, current, policy, scratch, owner) {
  const { current: sha, previous, version } = selection;
  const prefix = 'install-staging/' + sha + '/.release-artifacts/';
  const stage = await stageReleaseFromOrigin(
    { commit: sha, version },
    {
      mode: 'admin',
      policy: releasePolicy(policy.sourceVersion, current),
      stagingRoot: scratch,
      scratchRoot: scratch,
      productionErrors: true,
    },
    { readArchive: (name, limit) => readRecoveryOwnerData(owner, prefix + name, limit) },
  );
  if (!stage.ok || stage.sha !== sha || stage.version !== version)
    throw Error(stage.code ?? 'release-verification');
  try {
    const installed = await installedRuntime(current);
    await verifyNetworkRecoveryRuntime(stage, installed);
    return await materializeRecoveryReceipt(stage, previous, scratch, owner);
  } finally {
    await fs.rm(stage.stagingDir, { recursive: true, force: true });
  }
}

async function verifyNetworkRecoveryRuntime(stage, installed) {
  if (
    !installed.pfHelper ||
    !['node', 'codex', 'pfHelper'].every((name) => stage.runtime[name] === installed[name]) ||
    stage.tree.find(({ path }) => path === plannerPath)?.sha256 !== installed.planner ||
    (await compareBase(stage.tree))
  )
    throw Error('boundary-base');
}

async function activationStatus(owner, sha, selection) {
  const result = await asUser(
    owner,
    selection ? 'recover-activation' : 'activation-status',
    sha,
    selection && serialize(selection),
  );
  return JSON.parse(result.toString('utf8'));
}

async function recoverActivation(selection) {
  parseHandoff(selection);
  const owner = await localOwner();
  const state = await activationStatus(owner, selection.sha, selection);
  return activationDecision(state, selection);
}

function activationDecision(state, selection) {
  if (sameSelection(state, selection)) return false;
  if (activationCommitted(state, selection)) return true;
  throw Error('restore-failed');
}

async function verifySettledTransition(owner, selection, committed, binding, legacyJournal) {
  const info = await readInstallationRelease();
  if (info.ownerUid !== owner.uid) throw Error('restore-failed');
  if (committed) {
    if (info.transition) {
      if (!sameRecoveryHandoff(info.transition, selection)) throw Error('restore-failed');
    } else {
      // Only the archived installer can write this receipt. While its journal
      // exists, the protected activation record includes the entire workflow.
      if (
        !legacyJournal ||
        !fromOriginalApplication(selection) ||
        !isPreparationReceipt(info) ||
        info.sha !== selection.sha ||
        info.version !== selection.version ||
        info.initialWorkflow.id !== selection.workflow.id
      )
        throw Error('restore-failed');
    }
  } else if (binding) {
    if ((await authorityDigest()) !== binding.sourceReceipt) throw Error('restore-failed');
  } else if (
    !legacyJournal ||
    !fromOriginalApplication(selection) ||
    info.sha !== originalBase ||
    info.version !== '1.0.24' ||
    info.runtime?.planner !== legacyPlanner ||
    info.transition ||
    info.workerDigest ||
    info.initialWorkflow.id !== selection.workflow.id
  ) {
    throw Error('restore-failed');
  }
  const worker = await verifyTransitionFiles(owner, info, true);
  if (!committed && binding && !info.workerDigest && worker !== binding.sourceWorker)
    throw Error('restore-failed');
  return { info, worker };
}

async function verifyTransitionFiles(owner, info, legacyWorker = false) {
  const agent = await localExecutor(owner);
  if (agent.uid !== info.executorUid || agent.guid !== info.executorGuid)
    throw Error('restore-failed');
  await checkInstalledRuntime(info);
  const { keys } = await checkApprovedBootFiles(info);
  if (!legacyWorker || info.workerDigest) return info.workerDigest;
  if (info.runtime?.planner !== legacyPlanner) throw Error('restore-failed');
  // The installed receipt selects the system plan. SQLite may select a
  // different application SHA, including on the original supported pair.
  const host = await verifyHostKey(hostFile);
  const planned = planInstalledSystemInstall({
    owner,
    agent,
    keys: { ...keys, host },
    sha: info.sha,
  });
  if (!planned.ok) throw Error('restore-failed');
  const generated = plannedWorker(planned.plan).content.includes(directSetting)
    ? 'direct'
    : 'legacy';
  const worker = plannedWorker(transitionWorkerPlan(planned.plan, generated, 'legacy'));
  if (!(await readSystemWorker(worker.path)).equals(Buffer.from(worker.content)))
    throw Error('restore-failed');
  return hash(worker.content);
}

async function authorityDigest() {
  return hash(await readVerifiedFile(authority, 0o644, 131072, true));
}

async function readTransitionFence() {
  if (!(await stat(rootFence))) return undefined;
  await trustedFile(rootFence, 0o644);
  if ((await fs.lstat(rootFence)).size === 0) return null;
  const record = JSON.parse(await readVerifiedFile(rootFence, 0o644, 8192));
  if (
    record?.boot === true &&
    (Object.keys(record).length === 1 ||
      (Object.keys(record).length === 2 && isDigest(record.initialReceipt)))
  )
    return record;
  if (
    !isOwnerUid(record?.ownerUid) ||
    (record.nonce === null
      ? Object.keys(record).length !== 3
      : !isDigest(record.nonce) ||
        !isDigest(record.sourceReceipt) ||
        (record.sourceWorker !== undefined && !isDigest(record.sourceWorker)) ||
        Object.keys(record).length !== (record.sourceWorker === undefined ? 4 : 5))
  )
    throw Error('restore-failed');
  return { ...record, handoff: parseHandoff(record.handoff) };
}

function transitionConfirmation(handoff, nonce) {
  const { kind, sha, current, previous, version, fromVersion, workflow, password } = handoff;
  const { id, runId, attempt } = workflow;
  return hash(
    JSON.stringify([
      nonce,
      kind,
      sha,
      current,
      previous,
      version,
      fromVersion,
      id,
      runId,
      attempt,
      password,
    ]),
  );
}

function createRecoveryDisplayReceipt(confirmation, ownerUid, committed) {
  if (!isDigest(confirmation) || !isOwnerUid(ownerUid) || typeof committed !== 'boolean')
    throw Error('restore-failed');
  return {
    id: hash(JSON.stringify(['foliome-recovery-display-v1', ownerUid, confirmation])),
    outcome: committed ? 'target' : 'source',
  };
}

function matchRecoveryDisplayReceipt(record, confirmation, ownerUid) {
  if (
    !isDigest(confirmation) ||
    !isOwnerUid(ownerUid) ||
    !record ||
    typeof record !== 'object' ||
    Array.isArray(record) ||
    Object.keys(record).sort().join(',') !== 'id,outcome' ||
    !isDigest(record.id) ||
    !['source', 'target'].includes(record.outcome)
  )
    return undefined;
  return record.id === createRecoveryDisplayReceipt(confirmation, ownerUid, true).id
    ? record.outcome
    : undefined;
}

async function readRecoveryDisplayReceipt(confirmation, ownerUid) {
  try {
    const record = JSON.parse(await readVerifiedFile(recoveryDisplayFile, 0o644, 1024, true));
    return matchRecoveryDisplayReceipt(record, confirmation, ownerUid);
  } catch {
    return undefined;
  }
}

async function publishRecoveryDisplayReceipt(confirmation, ownerUid, committed) {
  const temporary = path.join(admin, '.recovery-display');
  let created = false;
  try {
    await rootParents(root);
    const pending = await stat(temporary);
    if (pending) {
      if (pending.size > 1024 || ![0o600, 0o644].some((mode) => fileMode(pending, 0, mode, 0)))
        throw Error('boundary-base');
      await requireAcl(temporary, []);
      await fs.unlink(temporary);
    }
    const handle = await fs.open(temporary, 'wx', 0o600);
    created = true;
    try {
      await handle.writeFile(
        JSON.stringify(createRecoveryDisplayReceipt(confirmation, ownerUid, committed)),
      );
      await handle.chmod(0o644);
      await trustedFile(temporary, 0o644);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, recoveryDisplayFile);
    created = false;
    await syncDirectory(root);
    await syncDirectory(admin);
  } catch {
    // This observation cannot change the already verified recovery result.
  } finally {
    if (created) await fs.unlink(temporary).catch(() => {});
  }
}

async function recoveryConfirmation(handoff) {
  const fence = await readTransitionFence().catch(async (error) => {
    if (error.code !== 'ENOENT' || (await stat(rootFence))) throw error;
  });
  if (fence === undefined) return;
  if (fence?.boot || (fence && !sameRecoveryHandoff(fence.handoff, handoff)))
    throw Error('restore-failed');
  return transitionConfirmation(handoff, fence?.nonce ?? null);
}

async function readRecoveryDisplayConfirmation(
  handoff,
  ownerUid,
  { readFence = readTransitionFence } = {},
) {
  try {
    const fence = await readFence();
    if (fence === undefined) return undefined;
    if (
      !fence ||
      fence.boot ||
      !isOwnerUid(ownerUid) ||
      fence.ownerUid !== ownerUid ||
      !isDigest(fence.nonce) ||
      !isDigest(fence.sourceReceipt) ||
      (fence.sourceWorker !== undefined && !isDigest(fence.sourceWorker)) ||
      !sameRecoveryHandoff(fence.handoff, handoff)
    )
      return null;
    return transitionConfirmation(handoff, fence.nonce);
  } catch {
    return null;
  }
}

async function readPending() {
  if (!(await stat(pendingFile))) return null;
  try {
    const pending = JSON.parse(await readVerifiedFile(pendingFile, 0o600, 1024 * 1024));
    if (!Array.isArray(pending?.operations) || typeof pending.committed !== 'boolean')
      throw Error('restore-failed');
    return pending;
  } catch {
    throw Error('restore-failed');
  }
}

async function readTransitionResult() {
  if (!(await stat(transitionResult))) return null;
  const result = JSON.parse(await readVerifiedFile(transitionResult, 0o600, 8192));
  if (
    !isOwnerUid(result?.ownerUid) ||
    Object.keys(result).length !== 7 ||
    !(result.nonce === null || isDigest(result.nonce)) ||
    !isDigest(result.receipt) ||
    !isDigest(result.worker) ||
    typeof result.committed !== 'boolean' ||
    !['settled', 'complete'].includes(result.phase)
  )
    throw Error('restore-failed');
  return { ...result, handoff: parseHandoff(result.handoff) };
}

async function saveTransitionResult(result) {
  const next = transitionResult + '.next';
  if (await stat(next)) {
    await trustedFile(next, 0o600);
    await fs.unlink(next);
  }
  const handle = await fs.open(next, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(result));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(next, transitionResult);
  await syncDirectory(admin);
}

async function transitionOwner(binding, pending) {
  let info = await approvedState();
  if (!info) {
    const operation = pending?.operations?.find(({ target }) => target === authority);
    const before = operation?.before;
    if (!/^[a-f0-9]{32}$/.test(operation?.token) || !Array.isArray(before) || before.length !== 2)
      throw Error('restore-failed');
    const backup = path.join(root, '.foliome-install-' + operation.token + '.old');
    const entry = await fs.lstat(backup);
    if (entry.dev !== before[0] || entry.ino !== before[1]) throw Error('restore-failed');
    const bytes = await readVerifiedFile(backup, 0o644, 131072, true);
    if (binding?.sourceReceipt && hash(bytes) !== binding.sourceReceipt)
      throw Error('restore-failed');
    info = parseInstallationRelease(JSON.parse(bytes));
  }
  if (binding && info.ownerUid !== binding.ownerUid) throw Error('restore-failed');
  return installedOwner(info.ownerUid);
}

async function finishApprovedActivation(owner, selection) {
  if (selection.kind === 'update') {
    const state = await asUser(owner, 'finish-activation', selection.sha, serialize(selection));
    if (!activationCommitted(JSON.parse(state.toString('utf8')), selection))
      throw Error('restore-failed');
  }
}

async function verifyTransitionResult(owner, result) {
  const info = await readInstallationRelease();
  if (
    info.ownerUid !== owner.uid ||
    result.receipt !== (await authorityDigest()) ||
    result.worker !== (await verifyTransitionFiles(owner, info, true))
  )
    throw Error('restore-failed');
  return info;
}

async function recoverApprovedTransition(journal, fence, pending, request, activation) {
  const journalHandoff =
    pending?.activation === undefined ? null : parseHandoff(pending.activation);
  const handoff = fence?.handoff ?? journalHandoff;
  if (!handoff?.password || (journalHandoff && !sameRecoveryHandoff(handoff, journalHandoff)))
    throw Error('restore-failed');
  const nonce = fence?.nonce ?? null;
  const confirmation = transitionConfirmation(handoff, nonce);
  if (request && (request.sha !== handoff.sha || request.confirmation !== confirmation))
    throw Error('restore-failed');

  const owner = await transitionOwner(fence, pending);
  if (request && request.ownerUid !== owner.uid) throw Error('restore-failed');
  let result = await readTransitionResult();
  if (!result || transitionConfirmation(result.handoff, result.nonce) !== confirmation)
    result = null;
  if ((result && result.ownerUid !== owner.uid) || (pending?.initial && !journalHandoff))
    throw Error('restore-failed');

  const state = await activation?.select('status');
  if (activation && !state) await activation.close();
  const committed = activationDecision(
    state ?? (await activationStatus(owner, handoff.sha, handoff)),
    handoff,
  );
  if (result && result.committed !== committed) throw Error('restore-failed');
  await verifyRecoveryInventory(owner, committed ? handoff.sha : handoff.current);

  let info;
  async function observeSettledPair() {
    if (result) {
      info = await verifyTransitionResult(owner, result);
    } else {
      const settled = await verifySettledTransition(
        owner,
        handoff,
        committed,
        fence,
        !fence && !!journalHandoff,
      );
      info = settled.info;
      result = {
        handoff,
        nonce,
        ownerUid: owner.uid,
        committed,
        receipt: await authorityDigest(),
        worker: settled.worker,
        phase: 'settled',
      };
      await saveTransitionResult(result);
    }
    if (!fence) await publishRootFence({ handoff, nonce, ownerUid: owner.uid }, true);
  }

  if (journalHandoff) {
    // Persist the verified outcome before the journal loses the legacy handoff.
    await settleSystem(journal, () => committed, true, {
      verify: observeSettledPair,
      missingCommittedFile: bootEvidence,
    });
  } else {
    if (!result && (!fence?.sourceReceipt || committed || pending)) throw Error('restore-failed');
    if (pending) await settleSystem(journal, undefined, true);
    await observeSettledPair();
  }

  await ensureBootEvidence(journal, info);
  if (result.phase === 'settled') {
    if (committed && !state) await finishApprovedActivation(owner, handoff);
    await saveTransitionResult({ ...result, phase: 'complete' });
  }
  if (nonce !== null) await publishRecoveryDisplayReceipt(confirmation, owner.uid, committed);
  await clearRootFence();
}

async function verifyCompletedRecovery(request) {
  const result = await readTransitionResult();
  if (
    (await stat(pendingFile)) ||
    result?.phase !== 'complete' ||
    result.ownerUid !== request.ownerUid ||
    result.handoff.sha !== request.sha ||
    transitionConfirmation(result.handoff, result.nonce) !== request.confirmation
  )
    throw Error('restore-failed');
  const owner = await transitionOwner(result, null);
  const state = await activationStatus(owner, request.sha);
  if (activationDecision(state, result.handoff) !== result.committed) throw Error('restore-failed');
  await verifyRecoveryInventory(owner, state.current);
  await requireBootEvidence(await verifyTransitionResult(owner, result));
}

async function clearRootFence() {
  if (await stat(rootFence)) {
    await trustedFile(rootFence, 0o644);
    await fs.unlink(rootFence);
    await syncDirectory(root);
  }
}

async function settleSystem(journal, resolve = recoverActivation, keepFence = false, activation) {
  try {
    await journal.recover(
      restoreExternal,
      resolve,
      async (external) => {
        if (external) await restoreScopedPf(external);
      },
      async (initial, committed) => {
        if (!committed) {
          const mode = initial.preexisting ? 'rollback-initial-existing' : 'rollback-initial';
          await asUser(await installedOwner(initial.ownerUid), mode, initial.sha);
          return;
        }
        const info = await readInstallationRelease();
        if (
          info.sha !== initial.sha ||
          info.initialSha !== initial.sha ||
          info.ownerUid !== initial.ownerUid
        )
          throw Error('restore-failed');
        const fence = await readTransitionFence();
        const initialReceipt = await authorityDigest();
        if (fence?.initialReceipt === initialReceipt) return;
        if (fence !== null) throw Error('restore-failed');
        const owner = await installedOwner(initial.ownerUid);
        const agent = await localExecutor(owner);
        if (info.executorUid !== agent.uid || info.executorGuid !== agent.guid)
          throw Error('restore-failed');
        await asUser(owner, 'finish-initial', initial.sha);
        await executorInstaller(admin).finish(info, agent);
        await publishRootFence({ boot: true, initialReceipt }, true);
      },
      activation,
    );
    if (!keepFence) {
      const fence = await readTransitionFence();
      if (fence?.initialReceipt) {
        if (fence.initialReceipt !== (await authorityDigest())) throw Error('restore-failed');
        await requireBootEvidence(await readInstallationRelease());
      }
      await clearRootFence();
    }
  } catch {
    throw Error('restore-failed');
  }
}

async function ownerCommit(owner, selection, payload, selectedNode, runtime, checks) {
  const input = serialize({ selection, payload, selectedNode, runtime, checks });
  const child = spawn(
    node,
    ['--disable-sigusr1', path.join(base, 'install-owner.js'), 'activate-update', selection.sha],
    {
      cwd: '/',
      env: {},
      uid: owner.uid,
      gid: owner.gid,
      stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
    },
  );
  const waiting = Promise.withResolvers();
  const completed = Promise.withResolvers();
  const exited = new Promise((resolve) => child.once('close', resolve));
  function fail() {
    waiting.resolve('boundary-state');
    completed.resolve(null);
  }
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    fail();
  }, 540000);
  child.once('error', fail);
  child.once('close', () => {
    clearTimeout(timer);
    fail();
  });
  child.on('message', (message) => {
    if (message === 'ready') waiting.resolve(null);
    else if (
      ['self-check', 'incompatible', 'self-check-timeout', 'self-check-unavailable'].includes(
        message?.preflight,
      )
    )
      waiting.resolve(message.preflight);
    else if (message?.state) completed.resolve(message.state);
  });
  child.stdin.on('error', fail);
  child.stdin.end(input);
  const refusal = await waiting.promise;
  if (refusal) {
    child.kill('SIGKILL');
    await exited;
    throw Error(refusal);
  }
  let requested = false;
  return {
    async select(operation) {
      if (!requested) {
        requested = true;
        if (!child.connected) fail();
        else
          child.send(operation, (error) => {
            if (error) fail();
          });
      }
      return completed.promise;
    },
    async close() {
      child.kill();
      await exited;
    },
  };
}

async function approvedState() {
  if (!(await stat(authority))) return null;
  return readInstallationRelease();
}

async function requireInitialApproval(sha) {
  const target = path.join(root, '.initial-approval');
  await trustedFile(target, 0o600);
  if ((await fs.lstat(target)).size !== 106) throw Error('boundary-state');
  const approved = /^([a-f0-9]{40}) ([a-f0-9]{64})\n$/.exec(await fs.readFile(target, 'utf8'));
  if (!approved || approved[1] !== sha) throw Error('boundary-state');
  return approved[2];
}

async function readLegacyExecutor(sha, ownerUid) {
  const directory = path.join(path.dirname(root), '.foliome-before-v1.0.12');
  if (!(await stat(directory))) return null;
  if (!dirMode(await fs.lstat(directory), 0, 0o700, 0)) throw Error('boundary-account');
  await requireAcl(directory, []);
  const backup = path.join(directory, 'installation');
  if (!dirMode(await stat(backup), 0, 0o755, 0)) throw Error('boundary-account');
  await requireAcl(backup, []);
  const file = await openProtectedFile(path.join(directory, 'executor-binding.json'), 0o600, 1024);
  try {
    const bytes = Buffer.alloc(1025);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > 1024) throw Error('boundary-account');
    const value = JSON.parse(bytes.subarray(0, size).toString('utf8'));
    if (
      !value ||
      Object.keys(value).length !== 6 ||
      value.previousSha !== 'cb4c05fc027c3e72e64aebe4a77d63d2080dccdb' ||
      value.sha !== sha ||
      value.ownerUid !== ownerUid ||
      !Number.isInteger(value.uid) ||
      value.uid < 503 ||
      value.uid > 59999 ||
      !/^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(value.guid) ||
      !value.home ||
      Object.keys(value.home).length !== 2 ||
      !['dev', 'ino'].every(
        (name) => typeof value.home[name] === 'string' && /^[0-9]{1,20}$/.test(value.home[name]),
      )
    )
      throw Error('boundary-account');
    return { uid: value.uid, guid: value.guid, home: value.home };
  } finally {
    await file.close();
  }
}

async function systemDirectory(tx, { path: target, uid, gid, mode, acl }) {
  await authorize(target);
  const existing = await stat(target);
  if (existing) {
    if (!dirMode(existing, uid, mode, gid)) throw Error('boundary-permissions');
    await requireAcl(target, acl);
    return;
  }
  await tx.replace(
    target,
    async (temp) => {
      await fs.mkdir(temp, { mode: 0o700 });
      await fs.chown(temp, uid, gid);
      await fs.chmod(temp, mode);
      await setAcl(temp, acl);
    },
    (s) => {
      if (s) throw Error('boundary-permissions');
    },
    true,
  );
}

async function systemFile(tx, { path: target, mode, content, acl = [] }) {
  await tx.replace(
    target,
    async (temp) => {
      const handle = await fs.open(temp, 'wx', 0o600);
      try {
        await handle.writeFile(content);
        await handle.chown(0, 0);
        await handle.chmod(mode);
        await setAcl(temp, acl);
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    (s) => {
      if (s && (!s.isFile() || s.nlink !== 1 || s.uid !== 0 || s.gid !== 0 || s.mode & 0o7022))
        throw Error('boundary-permissions');
    },
  );
}

async function planFor(selected, owner, agent, scratch, networkRecovery = false, boundary) {
  let newHostKey;
  let privateHost = hostFile;
  await authorize(hostFile);
  if (!(await stat(hostFile))) {
    if (networkRecovery || boundary) throw Error('boundary-ssh');
    privateHost = path.join(scratch, 'host');
    await run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', privateHost]);
    newHostKey = await fs.readFile(privateHost);
  }
  const host = await verifyHostKey(privateHost);
  const input = {
    owner,
    agent,
    keys: { ...selected.keys, host },
    sha: selected.stage.sha,
    runtime: { node: selected.manifest.node.version, codex: selected.manifest.codex.version },
  };
  const result = planInstalledSystemInstall(input);
  if (!result.ok) throw Error('boundary-config');
  let { plan } = result;
  if (!networkRecovery) {
    const targetMode = workerMode(selected.runtime.planner);
    if (targetMode) {
      const generated = plannedWorker(plan).content.includes(directSetting) ? 'direct' : 'legacy';
      plan = transitionWorkerPlan(plan, generated, targetMode);
      const sourceMode = workerMode(boundary?.runtime.planner);
      if (sourceMode) {
        const source = await readSystemWorker(workerPath);
        const prior = source.toString('utf8');
        const sourceCodex = path.join(root, 'executor/share', boundary.sha, 'codex');
        const targetCodex = path.join(root, 'executor/share', input.sha, 'codex');
        const sourceEntry = `'executor-worker' '${boundary.sha}'`;
        if (
          !source.equals(Buffer.from(prior)) ||
          prior.split(sourceCodex).length !== 3 ||
          prior.split(sourceEntry).length !== 2 ||
          prior.split(workerLine(sourceMode)).length !== 2 ||
          Buffer.from(
            prior
              .replaceAll(sourceCodex, targetCodex)
              .replace(sourceEntry, `'executor-worker' '${input.sha}'`)
              .replace(workerLine(sourceMode), workerLine(targetMode)),
          ).compare(Buffer.from(plannedWorker(plan).content)) !== 0
        )
          throw Error('boundary-config');
      }
    }
  }
  let baselinePf;
  if (networkRecovery) {
    const installedPlanner = require(path.join(base, 'system-install-layout.js'));
    const baseline = installedPlanner.planInstalledSystemInstall(input);
    // Both plans use the target SHA, including the generated launcher paths.
    const withoutPf = (plan) => ({
      ...plan,
      files: plan.files.filter(({ path }) => path !== pfFile),
    });
    if (
      !baseline.ok ||
      JSON.stringify(withoutPf(baseline.plan)) !== JSON.stringify(withoutPf(plan))
    )
      throw Error('boundary-config');
    baselinePf = baseline.plan.files.find(({ path }) => path === pfFile)?.content;
    if (typeof baselinePf !== 'string') throw Error('boundary-config');
  }
  if (
    plan.paths.base !== base ||
    plan.paths.node !== node ||
    plan.paths.hostKey !== hostFile ||
    plan.paths.codex !== path.join(root, 'executor/share', selected.stage.sha, 'codex') ||
    plan.paths.release !==
      path.join(directoryFor(owner.home), 'app/releases', selected.stage.sha) ||
    plan.verification.version.node !== selected.manifest.node.version ||
    plan.verification.version.codex !== selected.manifest.codex.version
  )
    throw Error('boundary-config');
  const ownerData = path.join(directoryFor(owner.home), 'data');
  const settings = ['ssh_config', 'known_hosts'].map((name) => {
    const file = plan.files.find((candidate) => candidate.path === path.join(ownerData, name));
    if (!file || file.uid !== owner.uid || file.mode !== 0o600 || file.acl)
      throw Error('boundary-config');
    return file.content;
  });
  const sshRule = plan.files.find((file) => file.path === sshProfile);
  const pf = plan.files.find((file) => file.path === pfFile);
  const task = plan.files.find((file) => file.path === plist);
  if (!sshRule || !pf || !task) throw Error('boundary-config');
  return { plan, settings, host, newHostKey, pf, task, baselinePf };
}

async function replaceTrustedBase(tx, selected, executable, pfHelper) {
  async function put(file, bytes, mode) {
    const handle = await fs.open(file, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.chown(0, 0);
      await handle.chmod(mode);
      await setAcl(file, []);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  await tx.replace(
    base,
    async (temp) => {
      await fs.mkdir(temp, { mode: 0o700 });
      for (const [source, destination] of trustedSource) {
        if (path.dirname(destination) !== base) continue;
        const bytes = await fs.readFile(path.join(selected.stage.stagingDir, source));
        if (hash(bytes) !== selected.stage.tree.find((entry) => entry.path === source)?.sha256)
          throw Error('release-stage');
        await put(
          path.join(temp, path.basename(destination)),
          bytes,
          source === 'base/launch' ? 0o755 : 0o644,
        );
      }
      if (pfHelper) {
        const bin = path.join(temp, 'bin');
        await fs.mkdir(bin, { mode: 0o755 });
        await fs.chmod(bin, 0o755);
        await setAcl(bin, []);
        await put(path.join(bin, path.basename(pfHelperFile)), pfHelper, 0o755);
        await syncDirectory(bin);
      }
      await put(path.join(temp, 'node'), executable, 0o755);
      await put(path.join(temp, 'node.sha256'), hash(executable) + '\n', 0o600);
      await fs.chown(temp, 0, 0);
      await fs.chmod(temp, 0o755);
      await setAcl(temp, []);
      await syncDirectory(temp);
    },
    async (entry) => {
      if (!dirMode(entry, 0, 0o755, 0)) throw Error('boundary-base');
      await requireAcl(base, []);
    },
    true,
    true,
  );
}

async function restoreExternal({ pf, ssh, machine }) {
  if (ssh && (!machine || machine.boot === (await bootId()))) await restoreSsh(ssh);
  if (pf) await restorePf(pf);
}

async function bootId() {
  const value = (await output('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'])).toLowerCase();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)) throw Error('boundary-pf');
  return value;
}

const pfHome = path.join(admin, 'pf-reference');

async function pfPort(binding, verified) {
  const { boot, sha, helperSha } = binding;
  if (typeof helperSha !== 'string' || !/^[a-f0-9]{64}$/.test(helperSha))
    throw Error('boundary-base');
  const privatePfHelper = path.join(pfHome, 'helper-' + helperSha);
  if (verified) {
    try {
      await fs.mkdir(pfHome, { mode: 0o700 });
      await syncDirectory(admin);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  if (!dirMode(await stat(pfHome), 0, 0o700, 0)) throw Error('boundary-base');
  await requireAcl(pfHome, []);
  if (verified && !(await stat(privatePfHelper))) {
    const next = privatePfHelper + '.next';
    if (await stat(next)) {
      await trustedFile(next, 0o500);
      await fs.unlink(next);
    }
    const handle = await fs.open(next, 'wx', 0o500);
    try {
      await handle.writeFile(verified);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(next, privatePfHelper);
    await syncDirectory(pfHome);
  }
  if (hash(await readPfHelper(privatePfHelper, 0o500)) !== helperSha) throw Error('boundary-base');
  const reference = pfReference({ directory: pfHome, boot, sha, helperSha });
  const run = async (operation) => {
    const result = await runNative(privatePfHelper, [operation]);
    if (result.code !== 0 || (operation !== 'lo0-status' && result.stdout !== ''))
      throw Error('boundary-pf');
    return result.stdout;
  };
  return {
    reference,
    waitForIdle: (uid) => waitForQuietExecutor(privatePfHelper, uid),
    async loopback() {
      const response = await run('lo0-status');
      if (response === 'filter\n' || response === 'skip\n') return response.trim();
      throw Error('boundary-pf');
    },
    async setLoopback(target) {
      if (target !== 'skip' && target !== 'filter') throw Error('restore-failed');
      await run(target === 'skip' ? 'lo0-skip-on' : 'lo0-skip-off');
      if ((await this.loopback()) !== target) throw Error('boundary-pf');
    },
  };
}

function samePfAnchor(first, second) {
  if (first.rules !== second.rules) return false;
  const names = Object.keys(first.tables).sort();
  return (
    JSON.stringify(names) === JSON.stringify(Object.keys(second.tables).sort()) &&
    names.every(
      (name) =>
        JSON.stringify([...first.tables[name]].sort()) ===
        JSON.stringify([...second.tables[name]].sort()),
    )
  );
}

async function waitForQuietExecutor(binary, uid) {
  if (!Number.isInteger(uid) || uid < 503 || uid > 59999) throw Error('boundary-account');
  for (const wait of [0, 100, 250, 500, 1000]) {
    if (wait) await delay(wait);
    const result = await runNative(binary, ['executor-idle', String(uid)]);
    if (result.stdout !== '') throw Error('boundary-account');
    if (result.code === 0) return;
    if (result.code !== 75) throw Error('boundary-account');
  }
  throw Error('boundary-executor-busy');
}

async function preparePf(
  tx,
  binding,
  helper,
  config,
  previousConfig,
  ssh,
  executorUid,
  network = false,
) {
  const port = await pfPort(binding, network ? undefined : helper);
  const initial = await livePfPolicy(false);
  const expected = await expectedPfPolicy(config);
  if (network && (!initial.enabled || !initial.rules || !previousConfig))
    throw Error('boundary-pf');
  if (initial.rules || Object.keys(initial.tables).length) {
    if (!previousConfig || !(await matchesPfConfig(previousConfig, initial)))
      throw Error('boundary-pf');
  } else previousConfig = null;
  const loopback = await port.loopback();
  const retained = await port.reference.observe();
  if (network && (loopback !== 'filter' || !retained)) throw Error('boundary-pf');
  const changed = !verifyPfRules(expected, { ...initial, enabled: true });
  const transition = changed || loopback !== 'filter' || !retained;
  if (transition) await port.waitForIdle(executorUid);
  await tx.external({
    ssh,
    machine: { ...binding, initial, expected, previousConfig, loopback, retained },
  });
  if (changed) await loadPf(config);
  await port.reference.ensure(helper);
  if (loopback !== 'filter') await port.setLoopback('filter');
  if (transition) await port.waitForIdle(executorUid);
}

async function matchesPfConfig(config, live) {
  return withPfConfig(config, async (file) =>
    verifyPfRules(await expectedPfPolicy(file), { ...live, enabled: true }),
  );
}

async function withPfConfig(content, use, directory = pfHome) {
  if (typeof content !== 'string' || content.length > 65536) throw Error('restore-failed');
  const temp = await fs.mkdtemp(path.join(directory, 'config-'));
  try {
    const file = path.join(temp, 'anchor.conf');
    await fs.writeFile(file, content, { mode: 0o600, flag: 'wx' });
    return await use(file);
  } finally {
    await fs.rm(temp, { recursive: true });
  }
}

async function restoreScopedPf({ machine }) {
  if (!machine) return;
  if (
    typeof machine.boot !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(machine.boot)
  )
    throw Error('restore-failed');
  if (machine.boot !== (await bootId())) return;
  const port = await pfPort(machine);
  const live = await livePfPolicy(false);
  if (!samePfAnchor(live, machine.initial)) {
    const applied = verifyPfRules(machine.expected, { ...live, enabled: true });
    const clearing =
      machine.previousConfig === null &&
      !live.rules &&
      verifyPfTables(machine.expected, live.tables, true);
    if (!applied && !clearing) throw Error('restore-failed');
    if (machine.previousConfig !== null) await withPfConfig(machine.previousConfig, loadPf);
    else {
      if (applied) await loadPf('/dev/null');
      const remaining = await livePfPolicy(false);
      if (remaining.rules || !verifyPfTables(machine.expected, remaining.tables, true))
        throw Error('restore-failed');
      await clearOwnedPfTables(remaining);
    }
    if (!samePfAnchor(await livePfPolicy(false), machine.initial)) throw Error('restore-failed');
  }
  const loopback = await port.loopback();
  if (machine.loopback === 'skip' && loopback === 'filter') await port.setLoopback('skip');
  else if (loopback !== machine.loopback) throw Error('restore-failed');
  if (!machine.retained) await port.reference.release();
}

async function checkBootBoundary(host, agent, owner) {
  return checkLiveBoundary(host, agent, owner, {
    output,
    livePfPolicy,
    checkPfEffects: (_owner, agent) => checkLocalPfEffects(agent),
    probeAsOwner,
  });
}

function publishBootEvidence(tx, info, boot) {
  const { sha, pfDigest, executorUid, executorGuid } = info;
  return systemFile(tx, {
    path: bootEvidence,
    mode: 0o644,
    content: JSON.stringify({
      bootId: boot,
      sha,
      pfDigest,
      executorUid,
      executorGuid,
      ...(info.workerDigest && { workerDigest: info.workerDigest, planner: info.runtime.planner }),
      checkedAt: new Date().toISOString(),
    }),
  });
}

async function checkApprovedBootFiles(info) {
  const verified = [
    [path.join(root, 'installation.json'), 0o644, []],
    [path.join(root, 'executor/root/launch'), 0o755, []],
    [path.join(root, 'executor/root/owner-entry'), 0o755, []],
    [path.join(root, 'executor/root/channel-client'), 0o755, []],
    ['/private/etc/ssh/authorized_keys/executor', 0o600, ['user:executor allow read']],
    ['/private/etc/ssh/authorized_keys/dev', 0o600, ['user:dev allow read']],
  ];
  for (const [file, mode, acl] of verified) {
    await rootParents(path.dirname(file));
    if (!fileMode(await fs.lstat(file), 0, mode, 0)) throw Error('boundary-refused');
    await requireAcl(file, acl);
  }
  const command = path.join(root, 'executor/root');
  const userKeys = '/private/etc/ssh/authorized_keys';
  const prefix = 'restrict,from="127.0.0.1"';
  const ownerOptions =
    prefix + ',pty,command="exec \'' + path.join(command, 'owner-entry') + '\'" ';
  const workerOptions = prefix + ',command="exec \'' + path.join(command, 'launch') + '\'" ';
  const executorKeys = (await fs.readFile(path.join(userKeys, 'executor'), 'utf8')).split('\n');
  const developmentKey = await fs.readFile(path.join(userKeys, 'dev'), 'utf8');
  if (
    executorKeys.length !== 3 ||
    executorKeys[2] !== '' ||
    !executorKeys[0].startsWith(ownerOptions) ||
    !executorKeys[1].startsWith(workerOptions) ||
    !developmentKey.startsWith(prefix + ' ') ||
    !developmentKey.endsWith('\n')
  )
    throw Error('boundary-ssh');
  const keys = {
    owner: executorKeys[0].slice(ownerOptions.length),
    launch: executorKeys[1].slice(workerOptions.length),
    dev: developmentKey.slice(prefix.length + 1, -1),
  };
  if (
    Object.values(keys).some((key) => !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(key)) ||
    keySetSha256(keys) !== info.keySetSha256
  )
    throw Error('boundary-ssh');
  const config = await readVerifiedFile(pfFile, 0o644, 65536);
  if (hash(config) !== info.pfDigest) throw Error('boundary-pf');
  return { config: new TextDecoder('utf-8', { fatal: true }).decode(config), keys };
}

async function waitForSystemPf() {
  for (const wait of [0, 250, 500, 1000, 2000, 4000, 8000]) {
    if (wait) await delay(wait);
    try {
      await pfSnapshot();
      return;
    } catch (error) {
      if (error.message !== 'boundary-pf' && error.message !== 'boundary-program') throw error;
    }
  }
  throw Error('boundary-pf');
}

async function restoreApprovedBootEvidence(tx, info) {
  const { sha, runtime } = info;
  if (!runtime?.pfHelper) throw Error('boundary-base');
  const owner = await installedOwner(info.ownerUid);
  const agent = await localExecutor(owner);
  if (agent.uid !== info.executorUid || agent.guid !== info.executorGuid)
    throw Error('boundary-account');
  const boot = await bootId();
  const helper = await readPfHelper(pfHelperFile, 0o755);
  if (hash(helper) !== runtime.pfHelper) throw Error('boundary-base');
  const { config } = await checkApprovedBootFiles(info);
  if (info.workerDigest) await checkInstalledRuntime(info);
  await lintProfiles();
  await checkSshContexts();
  await waitForSystemPf();
  const ssh = await sshSnapshot();
  await withPfConfig(
    config,
    (file) =>
      preparePf(
        tx,
        { boot, sha, helperSha: runtime.pfHelper },
        helper,
        file,
        config,
        ssh,
        agent.uid,
      ),
    admin,
  );
  await startSsh(ssh);
  const host = await verifyHostKey(hostFile);
  const live = await checkBootBoundary(host, agent, owner);
  if (live.rules !== info.pfRules) throw Error('boundary-pf');
  await publishBootEvidence(tx, info, boot);
  await requireBootEvidence(info);
  return owner;
}

async function restoreBootBoundary() {
  if (!dirMode(await stat(admin), 0, 0o700, 0)) throw Error('boundary-entry');
  await requireAcl(admin, []);
  await trustedFile(path.join(admin, 'install.lease.sqlite'), 0o600);
  const withSystemLease = (work) => exclusive(path.join(admin, 'install'), work, true);
  await withSystemLease(async () => {
    const journal = installationJournal(admin, authorize, swapDirectories);
    const fence = await readTransitionFence();
    const pending = await readPending();
    if (fence?.handoff || (fence === null && pending?.activation !== undefined)) {
      await recoverApprovedTransition(journal, fence, pending);
      return;
    }
    if (pending?.activation !== undefined || (fence === null && !pending?.initial))
      throw Error('restore-failed');
    if (pending && fence === undefined) throw Error('restore-failed');
    if (fence?.initialReceipt && fence.initialReceipt !== (await authorityDigest()))
      throw Error('restore-failed');
    if (fence?.initialReceipt && pending?.initial && !pending.committed)
      throw Error('restore-failed');
    if (pending) await settleSystem(journal, undefined, true);
    const settledFence = await readTransitionFence();
    if (settledFence === null) throw Error('restore-failed');
    if (!settledFence) {
      // Another holder may have already verified this pair for this boot.
      try {
        const info = await readInstallationRelease();
        if ((await stat(bootEvidence)) && (await requireBootEvidence(info, true))) {
          await verifyTransitionFiles(await installedOwner(info.ownerUid), info);
          return;
        }
      } catch {
        // Establish the fence before handling a missing or inconsistent pair.
      }
      await publishRootFence({ boot: true });
    }
    const info = await readInstallationRelease();
    await verifyTransitionFiles(await installedOwner(info.ownerUid), info);
    await ensureBootEvidence(journal, info);
    await clearRootFence();
  });
}

async function ensureBootEvidence(journal, info) {
  if ((await stat(bootEvidence)) && (await requireBootEvidence(info, true))) return;
  await applyBootBoundary({ journal, settle: () => settleSystem(journal, undefined, true) }, (tx) =>
    restoreApprovedBootEvidence(tx, info),
  );
}

async function ownerPayload(materialized, settings) {
  const files = [];
  for (const { path: relative, sha256: expected, mode } of materialized.inventory) {
    const bytes = await fs.readFile(path.join(materialized.releaseDir, relative));
    if (hash(bytes) !== expected) throw Error('release-stage');
    files.push({ path: relative, mode: mode === '100755' ? 0o700 : 0o600, hash: expected, bytes });
  }
  return { files, settings };
}

async function asUser(person, mode, sha, input) {
  return run(node, ['--disable-sigusr1', path.join(base, 'install-owner.js'), mode, sha], {
    uid: person.uid,
    gid: person.gid,
    input,
    timeout: 120000,
  });
}

async function checkInstalledFile(file) {
  await authorize(file.path);
  if (
    !fileMode(await fs.lstat(file.path), 0, file.mode, 0) ||
    !(await fs.readFile(file.path)).equals(Buffer.from(file.content))
  )
    throw Error('boundary-refused');
  await requireAcl(file.path, file.acl ?? []);
}

async function readSystemWorker(file) {
  if (file !== workerPath) throw Error('boundary-config');
  await authorize(file);
  try {
    return await readVerifiedFile(file, 0o755, 65536, true);
  } catch {
    throw Error('boundary-refused');
  }
}

async function checkInstalledRuntime(info) {
  const runtime = await installedRuntime(info);
  if (info.workerDigest && hash(await readSystemWorker(workerPath)) !== info.workerDigest)
    throw Error('boundary-base');
  return runtime;
}

async function checkInstalledFiles(plan, host) {
  await lintProfiles();
  for (const file of plan.files.filter((item) => item.uid === 0)) await checkInstalledFile(file);
  if ((await verifyHostKey(hostFile)) !== host) throw Error('boundary-refused');
  await checkSshContexts();
}

async function apply(sha, initialInstall, scratch, journal, accounts, recovery) {
  const owner = await localOwner();
  const current = await approvedState();
  if (!current && (await stat(path.join(root, 'installation.json')))) throw Error('boundary-state');
  if (current && current.ownerUid !== owner.uid) throw Error('boundary-account');
  if (
    (!current && !initialInstall) ||
    (initialInstall && current && (current.sha !== sha || current.initialSha !== sha))
  )
    throw Error('boundary-state');
  const initialProof = initialInstall ? await requireInitialApproval(sha) : null;
  async function verifiedExecutor(expected) {
    const agent = await localExecutor(owner);
    if (agent.uid !== expected.uid || agent.guid !== expected.guid) throw Error('boundary-account');
    return agent;
  }
  const existing =
    current && (await verifiedExecutor({ uid: current.executorUid, guid: current.executorGuid }));

  if (initialInstall && current) {
    if (initialProofSha256(sha, current.keySetSha256, current.initialWorkflow) !== initialProof)
      throw Error('boundary-state');
    await checkInstalledRuntime(current);
    const boot = await bootId();
    const port = await pfPort({ boot, sha, helperSha: current.runtime?.pfHelper });
    if (!(await port.reference.observe()) || (await port.loopback()) !== 'filter')
      throw Error('boundary-pf');
    await requireBootEvidence(current);
    await checkApprovedBootFiles(current);
    await checkSshContexts();
    const live = await checkBootBoundary(await verifyHostKey(hostFile), existing, owner);
    if (live.rules !== current.pfRules) throw Error('boundary-pf');
    return;
  }

  const handoff = initialInstall ? null : await readOwnerHandoff(owner);
  if (
    handoff &&
    (handoff.sha !== sha ||
      !handoff.password ||
      !sameSelection(await activationStatus(owner, sha), handoff))
  )
    throw Error('boundary-state');
  const network = recovery && recovery.policy.sourceSha !== recovery.policy.activeSha;
  let currentReceipt;
  const installed = handoff && !network ? await checkInstalledRuntime(current) : null;
  if (handoff && !recovery) {
    if (current.transition?.kind === 'previous' && current.transition.current === sha)
      throw Error('incompatible');
    await requireBootEvidence(current);
  }
  if (recovery) {
    if (
      !handoff ||
      recoveryAuthorityPhase(current, sha, recovery.version, false, recovery.policy.sourceSha) !==
        'prepare'
    )
      throw Error('boundary-state');
    if (recovery.version !== handoff.version) throw Error('boundary-state');
    if (network) requireRecoveryHandoff(handoff, recovery.policy, sha, recovery.version);
    await requireBootEvidence(current);
    await checkApprovedBootFiles(current);
    if (network) {
      const { files } = await verifyNetworkRecoveryReceipt(
        { ...handoff, version: handoff.fromVersion },
        current,
        recovery.policy,
        scratch,
        owner,
      );
      currentReceipt = receiptDigest(files);
    }
  }
  const selected = await observe(
    sha,
    current,
    scratch,
    owner,
    initialInstall,
    handoff,
    initialInstall || recovery !== undefined,
    recovery?.stage,
  );
  const keyDigest = keySetSha256(selected.keys);
  if (
    (initialProof &&
      initialProofSha256(sha, keyDigest, selected.stage.workflow) !== initialProof) ||
    (current && keyDigest !== current.keySetSha256)
  )
    throw Error('release-stage');
  const runtime = {};
  for (const name of ['node', 'codex']) {
    const archive = await fs.readFile(
      path.join(selected.stage.stagingDir, '.release-artifacts', name),
    );
    runtime[name] = await verifiedRuntime(archive, name, selected.manifest[name], scratch);
  }
  if (selected.manifest.pfHelper) {
    const binary = await readPfHelper(
      path.join(selected.stage.stagingDir, '.release-artifacts', 'pfHelper'),
      0o600,
    );
    if (hash(binary) !== selected.manifest.pfHelper.sha256) throw Error('release-stage');
    runtime.pfHelper = binary;
  }
  const runtimeDigests = {
    ...(runtime.pfHelper && { pfHelper: hash(runtime.pfHelper) }),
    node: hash(runtime.node),
    codex: hash(runtime.codex),
    planner: selected.stage.tree.find((entry) => entry.path === plannerPath)?.sha256,
  };
  selected.runtime = runtimeDigests;
  if (current && runtimeDigests.pfHelper !== current.runtime?.pfHelper) throw Error('incompatible');
  if (
    recovery &&
    (runtimeDigests.codex !== current.runtime?.codex ||
      runtimeDigests.node !== current.runtime?.node)
  )
    throw Error('release-stage');
  if (
    handoff &&
    !(await (network
      ? verifyNetworkRecoveryCandidate({ ...selected, runtime: runtimeDigests }, current)
      : needsRoot(
          { ...selected, kind: handoff.kind, selection: handoff, owner, scratch },
          current,
        )))
  )
    throw Error('boundary-base');
  const replaceBase =
    handoff?.kind !== 'previous' &&
    (selected.replacesBase || !(await fs.readFile(node)).equals(runtime.node));
  if (replaceBase && (!current || selected.manifest.baseChange !== true))
    throw Error('boundary-base');
  if (
    replaceBase &&
    runtimeDigests.planner === legacyPlanner &&
    fromOriginalApplication(handoff) &&
    (current.sha !== originalBase || current.version !== '1.0.24')
  )
    throw Error('incompatible');

  const materializedRoot = await fs.mkdtemp(path.join(scratch, 'materialized-'));
  const materialized = await materializeForInstaller({
    stage: selected.stage,
    approval: sha,
    releasesRoot: materializedRoot,
  });
  if (!materialized.ok) throw Error('release-materialization');
  let targetReceipt;
  if (network) {
    const { files } = await verifyObservedRecoveryReceipt(
      selected.stage,
      materialized,
      handoff.current,
      owner,
    );
    targetReceipt = receiptDigest(files);
  }
  const lastPf = await pfSnapshot();
  const lastSsh = network ? undefined : await sshSnapshot();
  const currentBoot = await bootId();
  if (!runtime.pfHelper) throw Error('boundary-base');
  let previousConfig = null;
  if (lastPf.rules) {
    if (!current || current.pfRules !== lastPf.rules) throw Error('boundary-pf');
    const prior = await readVerifiedFile(pfFile, 0o644, 65536);
    if (hash(prior) !== current.pfDigest) throw Error('boundary-pf');
    previousConfig = new TextDecoder('utf-8', { fatal: true, ignoreBOM: network === true }).decode(
      prior,
    );
  }
  if (handoff && !existing) throw Error('boundary-account');
  let initial;
  if (!current && initialInstall) {
    const state = (await asUser(owner, 'initial-state', sha)).toString('utf8');
    if (state !== 'existing' && state !== 'absent') throw Error('boundary-state');
    initial = { sha, ownerUid: owner.uid, preexisting: state === 'existing' };
  }
  const networkPlan = network ? await planFor(selected, owner, existing, scratch, true) : null;
  if (networkPlan) {
    if (previousConfig !== networkPlan.baselinePf) throw Error('boundary-pf');
    assertNetworkRecoveryPfDelta(previousConfig, networkPlan.pf.content);
    const live = await livePfPolicy();
    if (
      !(await withPfConfig(
        previousConfig,
        async (file) => verifyPfRules(await expectedPfPolicy(file), live),
        scratch,
      ))
    )
      throw Error('boundary-pf');
  }
  const updatePlan =
    handoff && !network
      ? await planFor(selected, owner, existing, scratch, false, {
          ...current,
          runtime: installed,
        })
      : null;
  const binding =
    handoff && !recovery
      ? {
          handoff,
          ownerUid: owner.uid,
          nonce: randomBytes(32).toString('hex'),
          sourceReceipt: await authorityDigest(),
          ...(!current.workerDigest && { sourceWorker: hash(await readSystemWorker(workerPath)) }),
        }
      : undefined;
  await publishRootFence(binding);
  const tx = await journal.begin(handoff ?? undefined, initial);
  let activation;
  try {
    const agent = handoff
      ? existing
      : (existing ??
        (await accounts.prepare(sha, owner, await readLegacyExecutor(sha, owner.uid))));
    const { plan, settings, host, newHostKey, pf, task } =
      networkPlan ?? updatePlan ?? (await planFor(selected, owner, agent, scratch));
    const payload = await ownerPayload(materialized, settings);
    const systemFiles = recovery ? plan.files.filter((file) => file.path !== sshMain) : plan.files;
    const executorCommands = ['launch', 'owner-entry', 'channel-client'].map((name) =>
      path.join(root, 'executor/root', name),
    );
    await fs.writeFile(path.join(scratch, 'pf'), pf.content, { flag: 'wx', mode: 0o600 });
    await fs.writeFile(path.join(scratch, 'plist'), task.content, { flag: 'wx', mode: 0o600 });
    await run('/sbin/pfctl', ['-n', '-a', 'com.apple/foliome', '-f', path.join(scratch, 'pf')]);
    await run('/usr/bin/plutil', ['-lint', '--', path.join(scratch, 'plist')]);

    if (handoff) {
      const changesRuntime =
        handoff.kind === 'update' &&
        runtimeDigests.node !== (installed ?? (await installedRuntime(current))).node;
      activation = await ownerCommit(
        owner,
        handoff,
        payload,
        changesRuntime ? runtime.node : undefined,
        runtimeDigests,
        selected.stage.checks,
      );
    }
    for (const item of plan.directories) {
      if (
        item.path === root ||
        item.path === base ||
        item.path.startsWith(directoryFor(owner.home) + '/') ||
        item.path === directoryFor(owner.home) ||
        item.path.startsWith(directoryFor(agent.home) + '/') ||
        item.path === directoryFor(agent.home)
      )
        continue;
      const channel = item.path === path.join(root, 'channel');
      if (
        channel
          ? item.uid !== owner.uid ||
            item.mode !== 0o700 ||
            item.acl.join(',') !== 'user:executor allow search'
          : item.uid !== 0 || item.gid !== 0
      )
        throw Error('boundary-config');
      if (network && item.path !== path.dirname(plan.paths.codex) && !(await stat(item.path)))
        throw Error('boundary-permissions');
      await systemDirectory(tx, { ...item, gid: channel ? owner.gid : 0 });
    }
    if (network && !(await stat(sshDirectory))) throw Error('boundary-permissions');
    await systemDirectory(tx, { path: sshDirectory, uid: 0, gid: 0, mode: 0o755, acl: [] });
    await systemFile(tx, pf);
    if (newHostKey) await systemFile(tx, { path: hostFile, mode: 0o600, content: newHostKey });
    for (const file of systemFiles.filter((item) => item.uid === 0 && item.path !== pfFile)) {
      if (file.gid !== 0 || ![0o600, 0o644, 0o755].includes(file.mode))
        throw Error('boundary-config');
      if (network && !executorCommands.includes(file.path)) await checkInstalledFile(file);
      else await systemFile(tx, file);
    }
    if (runtime.pfHelper && !current) {
      await systemDirectory(tx, {
        path: path.dirname(pfHelperFile),
        uid: 0,
        gid: 0,
        mode: 0o755,
        acl: [],
      });
      await systemFile(tx, { path: pfHelperFile, mode: 0o755, content: runtime.pfHelper });
      await trustedFile(pfHelperFile, 0o755);
    }
    await systemFile(tx, { path: plan.paths.codex, mode: 0o755, content: runtime.codex });
    await trustedFile(plan.paths.codex, 0o755);
    if (!(await fs.readFile(plan.paths.codex)).equals(runtime.codex)) throw Error('boundary-base');
    await preparePf(
      tx,
      { boot: currentBoot, sha, helperSha: runtimeDigests.pfHelper },
      runtime.pfHelper,
      path.join(scratch, 'pf'),
      previousConfig,
      lastSsh,
      agent.uid,
      network === true,
    );
    await checkInstalledFiles({ ...plan, files: systemFiles }, host);
    if (!network) await startSsh(lastSsh);
    const live = await checkBootBoundary(host, agent, owner);
    await requireAcl(path.join(root, 'channel'), ['user:executor allow search']);
    if (!handoff) {
      await asUser(agent, 'prepare-executor', sha);
      await asUser(owner, 'prepare-initial', sha, serialize(payload));
    }
    if ((await localOwner()).uid !== owner.uid) throw Error('boundary-account');
    await verifiedExecutor(agent);
    if (replaceBase) await replaceTrustedBase(tx, selected, runtime.node, runtime.pfHelper);
    const effectiveRuntime =
      handoff?.kind === 'previous'
        ? { ...runtimeDigests, node: installed.node, planner: installed.planner }
        : runtimeDigests;
    if (
      (await protectedDigest(installedPlannerPath, 0o644, 8 * 1024 * 1024)) !==
      effectiveRuntime.planner
    )
      throw Error('boundary-base');
    const accepted = {
      sha,
      initialSha: current?.initialSha ?? sha,
      initialWorkflow: current?.initialWorkflow ?? selected.stage.workflow,
      pinnedCheckBlobs: current?.pinnedCheckBlobs ?? selected.stage.pinnedCheckBlobs,
      keySetSha256: keyDigest,
      version: selected.manifest.version,
      ownerUid: owner.uid,
      executorUid: agent.uid,
      executorGuid: agent.guid,
      pfRules: live.rules,
      pfDigest: hash(pf.content),
      runtime: effectiveRuntime,
      ...(!recovery && {
        workerDigest: hash(plannedWorker(plan).content),
        ...(handoff && { transition: handoff }),
      }),
    };
    await verifyInstalledWorkerAndCommit(plan, {
      readSystemFile: readSystemWorker,
      async commit() {
        const receipt = {
          path: authority,
          mode: 0o644,
          content: encodeInstallationRelease(accepted),
        };
        await systemFile(tx, receipt);
        await checkInstalledFile(receipt);
        await publishBootEvidence(tx, accepted, currentBoot);
        await requireBootEvidence(accepted);
        if (activation) {
          const state = await activation.select('commit');
          if (!state || !activationCommitted(state, handoff)) throw Error('boundary-state');
        } else {
          if (!current) await asUser(owner, 'activate', sha);
          await tx.commit();
        }
      },
    });
  } finally {
    try {
      if (binding) {
        await recoverApprovedTransition(
          journal,
          binding,
          await readPending(),
          undefined,
          activation,
        );
      } else {
        await settleSystem(journal, async (selection) => {
          if (!sameRecoveryHandoff(parseHandoff(selection), handoff)) throw Error('restore-failed');
          const state = await activation?.select('status');
          if (!state) await activation?.close();
          const committed = state
            ? activationDecision(state, selection)
            : await recoverActivation(selection);
          if (network)
            await verifyRecoveryInventory(
              owner,
              committed ? selection.sha : selection.current,
              committed ? targetReceipt : currentReceipt,
            );
          return committed;
        });
      }
    } finally {
      await activation?.close();
    }
  }
}

async function publishRootFence(binding, replaceEmpty = false) {
  const existing = await stat(rootFence);
  if (replaceEmpty ? !existing || existing.size !== 0 : existing) throw Error('restore-failed');
  if (replaceEmpty) await trustedFile(rootFence, 0o644);
  const temporary = path.join(admin, '.update-pending');
  const pending = await stat(temporary);
  if (pending) {
    if (pending.size > 8192 || ![0o600, 0o644].some((mode) => fileMode(pending, 0, mode, 0)))
      throw Error('boundary-base');
    await requireAcl(temporary, []);
    await fs.unlink(temporary);
  }
  const fence = await fs.open(temporary, 'wx', 0o600);
  try {
    if (binding) await fence.writeFile(JSON.stringify(binding));
    await fence.chmod(0o644);
    await trustedFile(temporary, 0o644);
    await fence.sync();
  } finally {
    await fence.close();
  }
  await fs.rename(temporary, rootFence);
  await syncDirectory(root);
  await syncDirectory(admin);
}

async function requireRecoveryJournal(sha, recovery, required, pending) {
  const file = path.join(admin, 'pending.json');
  if (!(await stat(file))) {
    if (required) throw Error('boundary-state');
    return null;
  }
  const record = JSON.parse((await readVerifiedFile(file, 0o600, 1024 * 1024)).toString('utf8'));
  const handoff = parseHandoff(record.activation);
  requireRecoveryHandoff(handoff, recovery.policy, sha, recovery.version);
  if (pending && !sameRecoveryHandoff(handoff, pending)) throw Error('boundary-state');
  return record;
}

async function requireRecoveryBaseline(record, owner, recovery) {
  const operations = record.operations.filter(({ target }) => target === authority);
  if (operations.length !== 1) throw Error('restore-failed');
  const [{ token, before }] = operations;
  if (!/^[a-f0-9]{32}$/.test(token) || !Array.isArray(before) || before.length !== 2)
    throw Error('restore-failed');
  const backup = path.join(root, '.foliome-install-' + token + '.old');
  const entry = await fs.lstat(backup);
  if (entry.dev !== before[0] || entry.ino !== before[1]) throw Error('restore-failed');
  const prior = parseInstallationRelease(JSON.parse(await readVerifiedFile(backup, 0o644, 131072)));
  if (
    prior.ownerUid !== owner.uid ||
    recoveryAuthorityPhase(
      prior,
      recovery.stage.sha,
      recovery.version,
      false,
      recovery.policy.sourceSha,
    ) !== 'prepare'
  )
    throw Error('restore-failed');
}

async function installApprovedSystem(sha, initialInstall, recovery, confirmation) {
  if (
    process.platform !== 'darwin' ||
    process.arch !== 'arm64' ||
    process.getuid() !== 0 ||
    process.geteuid() !== 0 ||
    process.getgid() !== 0 ||
    process.getegid() !== 0 ||
    process.cwd() !== '/' ||
    process.execPath !== node ||
    !shaPattern.test(sha) ||
    (confirmation !== undefined && (initialInstall || recovery || !isDigest(confirmation)))
  )
    throw Error('boundary-entry');
  await rootParents(base);
  await requireAcl(root, []);
  await etcAlias();
  if (initialInstall) {
    try {
      await fs.mkdir(admin, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  if (!dirMode(await fs.lstat(admin), 0, 0o700, 0)) throw Error('boundary-entry');
  await requireAcl(admin, []);
  if (!initialInstall) await trustedFile(path.join(admin, 'install.lease.sqlite'), 0o600);
  const withSystemLease = (work) =>
    exclusive(path.join(admin, 'install'), work, confirmation !== undefined);
  await withSystemLease(async () => {
    const journal = installationJournal(admin, authorize, swapDirectories);
    const recovering = !!(await stat(rootFence));
    if (confirmation !== undefined) {
      const request = { sha, confirmation, ownerUid: (await localOwner()).uid };
      const fence = await readTransitionFence();
      if (fence === undefined) await verifyCompletedRecovery(request);
      else if (fence?.boot) throw Error('restore-failed');
      else await recoverApprovedTransition(journal, fence, await readPending(), request);
      return;
    }
    if (
      initialInstall &&
      recovering &&
      (await readTransitionFence()) === null &&
      !(await readPending())?.initial &&
      (await approvedState())
    )
      throw Error('restore-failed');
    if (!initialInstall && !recovery) {
      if (recovering || (await stat(pendingFile))) throw Error('restore-failed');
      const owner = await localOwner();
      const handoff = await readOwnerHandoff(owner);
      if (handoff.sha !== sha || !handoff.password) throw Error('boundary-state');
      const state = await activationStatus(owner, sha);
      if (activationCommitted(state, handoff)) {
        const { info } = await verifySettledTransition(owner, handoff, true);
        await requireBootEvidence(info);
        return;
      }
      if (!sameSelection(state, handoff)) throw Error('boundary-state');
    }
    if (recovery) {
      const authorized = await approvedState();
      const { from, version, stage } = recovery;
      if (
        initialInstall ||
        !stage?.ok ||
        stage.sha !== sha ||
        stage.version !== version ||
        (!authorized && !recovering) ||
        (authorized &&
          recoveryAuthorityPhase(authorized, sha, version, recovering, from) === 'complete')
      )
        throw Error('boundary-state');
      recovery = {
        ...recovery,
        policy: recoveryPolicy(authorized?.sha === from ? authorized.sha : from),
      };
      if (recovering && recovery.policy.sourceSha !== recovery.policy.activeSha) {
        await trustedFile(rootFence, 0o644);
        const owner = await localOwner();
        if (authorized && authorized.ownerUid !== owner.uid) throw Error('boundary-state');
        const pending = await readOwnerHandoff(owner);
        requireRecoveryHandoff(pending, recovery.policy, sha, version);
        if (!sameWorkflow(stage.workflow, pending.workflow)) throw Error('release-verification');
        const record = await requireRecoveryJournal(sha, recovery, !authorized, pending);
        if (!record) {
          const committed = activationDecision(await activationStatus(owner, sha), pending);
          if (committed !== (authorized.sha === sha)) throw Error('restore-failed');
        }
        await settleSystem(
          journal,
          async (selection) => {
            if (!sameRecoveryHandoff(selection, pending)) throw Error('restore-failed');
            const committed = await recoverActivation(selection);
            if (committed && authorized?.sha !== sha) throw Error('restore-failed');
            if (!committed && authorized?.sha !== from)
              await requireRecoveryBaseline(record, owner, recovery);
            return committed;
          },
          true,
        );
        const installed = await readInstallationRelease();
        const committed = activationDecision(await activationStatus(owner, sha), pending);
        const phase = recoveryAuthorityPhase(installed, sha, version, false, from);
        if (installed.ownerUid !== owner.uid || committed !== (phase === 'complete'))
          throw Error('restore-failed');
        const scratch = await fs.mkdtemp(path.join(admin, 'work-'));
        try {
          if (committed) {
            await verifyNetworkRecoveryRuntime(stage, await installedRuntime(installed));
            await materializeRecoveryReceipt(stage, pending.current, scratch, owner);
          } else {
            await verifyNetworkRecoveryReceipt(
              { ...pending, version: pending.fromVersion },
              installed,
              recovery.policy,
              scratch,
              owner,
            );
          }
        } finally {
          await fs.rm(scratch, { recursive: true, force: true });
        }
        await settleSystem(journal);
        return;
      }
      if (
        !recovering &&
        recovery.policy.sourceSha !== recovery.policy.activeSha &&
        (await stat(path.join(admin, 'pending.json')))
      )
        throw Error('restore-failed');
      if (recovering) await requireRecoveryJournal(sha, recovery, !authorized);
    }
    await settleSystem(journal);
    if (recovering && !initialInstall) return;
    for (const entry of await fs.readdir(admin, { withFileTypes: true })) {
      if (entry.isDirectory() && /^work-[A-Za-z0-9]{6}$/.test(entry.name)) {
        const file = path.join(admin, entry.name);
        if (!dirMode(await fs.lstat(file), 0, 0o700, 0)) throw Error('boundary-entry');
        await fs.rm(file, { recursive: true });
      }
    }
    const scratch = await fs.mkdtemp(path.join(admin, 'work-'));
    try {
      await apply(sha, initialInstall, scratch, journal, executorInstaller(admin), recovery);
    } finally {
      try {
        // A failed network settlement must retain the fence for explicit recovery.
        if (initialInstall || (recovery && recovery.policy.sourceSha === recovery.policy.activeSha))
          await settleSystem(journal);
      } finally {
        await fs.rm(scratch, { recursive: true, force: true });
      }
    }
  });
}

module.exports = {
  installApprovedSystem,
  restoreBootBoundary,
  recoveryConfirmation,
  readRecoveryDisplayConfirmation,
  createRecoveryDisplayReceipt,
  matchRecoveryDisplayReceipt,
  readRecoveryDisplayReceipt,
  needsRoot,
  installedRuntime,
  transitionWorkerPlan,
  verifyInstalledWorkerAndCommit,
  ownerPayload,
  rootFence,
  parseHandoff,
  readOwnerHandoff,
  sameRecoveryHandoff,
  activationCommitted,
  verifyNetworkRecoveryCandidate,
  verifyNetworkRecoveryReceipt,
};
