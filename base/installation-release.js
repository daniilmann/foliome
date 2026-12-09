'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');
const { productionRepository } = require('./release-origin.js');
const { openProtectedFile, requireAcl, rootParents } = require('./install-platform.js');
const systemRoot = '/Library/Application Support/Foliome';
const { readReleaseCheckPins, isReleaseNewer } = require(
  __dirname === path.join(systemRoot, 'base') ? './release-policy.ts' : '../core/domain/release.ts',
);

const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const version = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const guid = /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/;
const limit = 131072;
const recoverySource = 'd9a712c05abf8f92f5824b61ef84b1764ef8b812';
const recoveryVersion = '1.0.16';
const legacyRecovery = Object.freeze({
  initialSha: recoverySource,
  sourceSha: recoverySource,
  sourceVersion: recoveryVersion,
  activeSha: recoverySource,
  activeVersion: recoveryVersion,
});
const networkRecovery = Object.freeze({
  initialSha: recoverySource,
  sourceSha: '2899de2966a9f245eeebbbddab6171aea3c4cff6',
  sourceVersion: '1.0.17',
  activeSha: 'c2563d379dc802c0fb3d0ec6bc34b6ba6659f36c',
  activeVersion: '1.0.23',
});
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const matches = (re, value) => typeof value === 'string' && re.test(value);
const exact = (value, keys) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const allowedRootFiles = [
  '.claudeignore',
  '.env.template',
  '.gitignore',
  '.node-version',
  '.npmrc',
  '.nvmrc',
  '.prettierignore',
  '.prettierrc.json',
  'AGENTS.md',
  'LICENSE',
  'README.md',
  'eslint.config.mjs',
  'package-lock.json',
  'package.json',
  'setup',
  'tsconfig.json',
];
const allowedDirectories = [
  '.claude',
  '.github',
  'agents',
  'assets',
  'base',
  'config-templates',
  'connectors',
  'core',
  'dashboard',
  'docs',
  'readers',
  'release',
  'scripts',
  'sync-engine',
  'test',
];

function releasePolicy(installedVersion, baseline) {
  return {
    installedVersion,
    repository: productionRepository,
    codexArchiveUrlPrefix: 'https://github.com/openai/codex/releases/download/',
    allowedRootFiles: [...allowedRootFiles],
    allowedDirectories: [...allowedDirectories],
    ...(baseline && {
      workflowId: baseline.initialWorkflow.id,
      pinnedCheckBlobs: { ...baseline.pinnedCheckBlobs },
    }),
  };
}

function parseHandoff(value) {
  const fields = [
    'kind',
    'sha',
    'current',
    'previous',
    'version',
    'fromVersion',
    'workflow',
    'password',
  ];
  if (
    !value ||
    Object.keys(value).length !== fields.length ||
    fields.some((key) => !Object.hasOwn(value, key)) ||
    !['update', 'previous'].includes(value.kind) ||
    typeof value.password !== 'boolean' ||
    typeof value.sha !== 'string' ||
    !sha.test(value.sha) ||
    typeof value.current !== 'string' ||
    !sha.test(value.current) ||
    value.current === value.sha ||
    (value.previous !== null &&
      (typeof value.previous !== 'string' ||
        !sha.test(value.previous) ||
        value.previous === value.current)) ||
    (value.kind === 'previous' && value.sha !== value.previous) ||
    ![value.version, value.fromVersion].every(
      (item) => typeof item === 'string' && item.length <= 64 && version.test(item),
    ) ||
    !value.workflow ||
    Object.keys(value.workflow).length !== 3 ||
    !['id', 'runId', 'attempt'].every(
      (key) => Number.isSafeInteger(value.workflow[key]) && value.workflow[key] > 0,
    )
  )
    throw Error('boundary-state');
  return value;
}

function parseInstallationRelease(value) {
  if (
    !exact(value, [
      'sha',
      'initialSha',
      'version',
      'ownerUid',
      'executorUid',
      'executorGuid',
      'pfRules',
      'pfDigest',
      'initialWorkflow',
      'pinnedCheckBlobs',
      'keySetSha256',
      ...(value?.runtime === undefined ? [] : ['runtime']),
      ...(value?.workerDigest === undefined ? [] : ['workerDigest']),
      ...(value?.transition === undefined ? [] : ['transition']),
    ]) ||
    !matches(sha, value.sha) ||
    !matches(sha, value.initialSha) ||
    !matches(version, value.version) ||
    !positive(value.ownerUid) ||
    !positive(value.executorUid) ||
    value.executorUid === value.ownerUid ||
    !matches(guid, value.executorGuid) ||
    !matches(digest, value.pfDigest) ||
    typeof value.pfRules !== 'string' ||
    value.pfRules.length > 65536 ||
    !exact(value.initialWorkflow, ['id', 'runId', 'attempt']) ||
    !Object.values(value.initialWorkflow).every(positive) ||
    !matches(digest, value.keySetSha256) ||
    (value.workerDigest !== undefined &&
      (!matches(digest, value.workerDigest) || value.runtime === undefined)) ||
    (value.runtime !== undefined &&
      (!exact(value.runtime, [
        'node',
        'codex',
        'planner',
        ...(value.runtime?.pfHelper === undefined ? [] : ['pfHelper']),
      ]) ||
        !Object.values(value.runtime).every((value) => matches(digest, value))))
  )
    throw Error('boundary-state');
  if (value.transition !== undefined) {
    const transition = parseHandoff(value.transition);
    if (
      !value.workerDigest ||
      !transition.password ||
      transition.sha !== value.sha ||
      transition.version !== value.version ||
      transition.workflow.id !== value.initialWorkflow.id
    )
      throw Error('boundary-state');
  }
  const pinnedCheckBlobs = readReleaseCheckPins(
    value.pinnedCheckBlobs,
    allowedRootFiles,
    allowedDirectories,
  );
  if (!pinnedCheckBlobs) throw Error('boundary-state');
  return { ...value, pinnedCheckBlobs };
}

async function readInstallationRelease() {
  const file = path.join(systemRoot, 'installation-release.json');
  await rootParents(systemRoot);
  await requireAcl(systemRoot, []);
  const handle = await openProtectedFile(file, 0o644, limit);
  try {
    const s = await handle.stat();
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== s.size) throw Error('boundary-state');
    return parseInstallationRelease(JSON.parse(bytes.subarray(0, length).toString('utf8')));
  } finally {
    await handle.close();
  }
}

function encodeInstallationRelease(value) {
  const encoded = JSON.stringify(parseInstallationRelease(value));
  if (Buffer.byteLength(encoded) > limit) throw Error('boundary-state');
  return encoded;
}

function keySetSha256(keys) {
  return createHash('sha256')
    .update(JSON.stringify([keys.owner, keys.launch, keys.dev]))
    .digest('hex');
}

function initialProofSha256(sha, keySet, { id, runId, attempt }) {
  return createHash('sha256')
    .update(JSON.stringify([sha, keySet, id, runId, attempt]))
    .digest('hex');
}

function receiptDigest(files) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        Object.keys(files)
          .sort()
          .map((name) => [name, files[name]]),
      ),
    )
    .digest('hex');
}

function recoveryPolicy(from) {
  if (from === networkRecovery.sourceSha) return networkRecovery;
  if (from === legacyRecovery.sourceSha) return legacyRecovery;
  throw Error('boundary-state');
}

function assertRecoveryTarget(policy, target, targetVersion) {
  if (
    !matches(sha, target) ||
    [policy.initialSha, policy.sourceSha, policy.activeSha].includes(target) ||
    !matches(version, targetVersion) ||
    (policy === networkRecovery
      ? targetVersion !== '1.0.24'
      : !isReleaseNewer(targetVersion, policy.sourceVersion))
  )
    throw Error('boundary-state');
}

function transitionPhase(state, target, targetVersion, pending, policy, sourceSha, sourceVersion) {
  assertRecoveryTarget(policy, target, targetVersion);
  if (state?.initialSha !== policy.initialSha) throw Error('boundary-state');
  if (state.sha === sourceSha && state.version === sourceVersion)
    return pending ? 'resume' : 'prepare';
  if (state.sha === target && state.version === targetVersion)
    return pending ? 'resume' : 'complete';
  throw Error('boundary-state');
}

function recoveryPhase(state, target, targetVersion, pending, from = recoverySource) {
  const policy = recoveryPolicy(from);
  return transitionPhase(
    state,
    target,
    targetVersion,
    pending,
    policy,
    policy.activeSha,
    policy.activeVersion,
  );
}

function recoveryAuthorityPhase(state, target, targetVersion, pending, from) {
  const policy = recoveryPolicy(from);
  return transitionPhase(
    state,
    target,
    targetVersion,
    pending,
    policy,
    policy.sourceSha,
    policy.sourceVersion,
  );
}

function requireRecoveryHandoff(handoff, policy, target, targetVersion) {
  assertRecoveryTarget(policy, target, targetVersion);
  if (
    handoff.kind !== 'update' ||
    handoff.password !== true ||
    handoff.current !== policy.activeSha ||
    handoff.fromVersion !== policy.activeVersion ||
    handoff.sha !== target ||
    handoff.version !== targetVersion
  )
    throw Error('boundary-state');
}

function assertNetworkRecoveryPfDelta(previous, next) {
  const table =
    /^table <foliome_cloudflare4> const \{ (\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}(?:, \d{1,3}(?:\.\d{1,3}){3}\/\d{1,2})*) \}\n/.exec(
      previous,
    );
  const additions = ['8.47.69.0/24', '8.6.112.0/24'];
  if (
    !table ||
    additions.some((cidr) => table[1].split(', ').includes(cidr)) ||
    next !==
      table[0].slice(0, -3) + ', ' + additions.join(', ') + previous.slice(table[0].length - 3)
  )
    throw Error('boundary-pf');
}

module.exports = {
  releasePolicy,
  isReleaseNewer,
  parseHandoff,
  parseInstallationRelease,
  readInstallationRelease,
  recoveryPhase,
  recoveryAuthorityPhase,
  recoveryPolicy,
  assertRecoveryTarget,
  requireRecoveryHandoff,
  assertNetworkRecoveryPfDelta,
  receiptDigest,
  recoverySource,
  recoveryVersion,
  encodeInstallationRelease,
  keySetSha256,
  initialProofSha256,
};
