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

function recoveryPhase(state, target, targetVersion, pending) {
  if (
    !state ||
    !matches(sha, target) ||
    target === recoverySource ||
    !matches(version, targetVersion) ||
    !isReleaseNewer(targetVersion, recoveryVersion) ||
    state.initialSha !== recoverySource
  )
    throw Error('boundary-state');
  if (state.sha === recoverySource && state.version === recoveryVersion)
    return pending ? 'resume' : 'prepare';
  if (state.sha === target && state.version === targetVersion)
    return pending ? 'resume' : 'complete';
  throw Error('boundary-state');
}

module.exports = {
  releasePolicy,
  isReleaseNewer,
  parseInstallationRelease,
  readInstallationRelease,
  recoveryPhase,
  recoverySource,
  recoveryVersion,
  encodeInstallationRelease,
  keySetSha256,
  initialProofSha256,
};
