'use strict';

const { constants } = require('node:fs');
const { open, realpath } = require('node:fs/promises');
const { dirname, normalize, resolve } = require('node:path');

const sha = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const roles = ['baselineBase', 'baselineApp', 'prepare', 'target'];
const artifactLimits = {
  nodeArchive: 128 * 1024 ** 2,
  codexArchive: 256 * 1024 ** 2,
  playwrightArchive: 32 * 1024 ** 2,
  playwrightRegistry: 32 * 1024 ** 2,
  pfHelper: 1024 ** 2,
};
const evidenceIds = [
  'change',
  'public',
  'initial-installation',
  'native-pre-tag',
  'prepare-publication',
  'prepare-installation',
  'prepare-owner-acceptance',
  'target-publication',
  'target-installation',
  'target-predecessor-native',
  'native-reboot-boundary',
  'native-route',
  'native-worker',
  'native-receipt',
  'live-acceptance',
  'target-owner-acceptance',
];

function verify(condition) {
  if (!condition) throw new Error('invalid-input');
}

function object(value, keys) {
  verify(value && typeof value === 'object' && !Array.isArray(value));
  verify(Object.keys(value).every((key) => keys.includes(key)));
  return value;
}

function readArguments(argv) {
  const keys = ['baseline-base', 'baseline-app', 'prepare', 'target', 'inputs'];
  const officialKeys = ['official-runner', 'official-change', 'official-branch'];
  verify([keys.length * 2, (keys.length + officialKeys.length) * 2].includes(argv.length));
  const flags = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i].slice(2);
    verify(
      argv[i] === '--' + flag && [...keys, ...officialKeys].includes(flag) && !flags.has(flag),
    );
    flags.set(flag, argv[i + 1]);
  }
  const commits = Object.fromEntries(roles.map((role, i) => [role, flags.get(keys[i])]));
  verify(Object.values(commits).every((value) => sha.test(value)));
  verify(new Set(Object.values(commits)).size === roles.length);
  verify(flags.has('inputs'));
  let official;
  if (officialKeys.some((key) => flags.has(key))) {
    const [runner, change, branch] = officialKeys.map((key) => flags.get(key));
    verify(typeof runner === 'string' && runner.startsWith('/') && normalize(runner) === runner);
    verify(typeof change === 'string' && /^[a-z0-9][a-z0-9-]{0,127}$/.test(change));
    verify(typeof branch === 'string' && /^codex\/[a-z0-9][a-z0-9/_-]{0,100}$/.test(branch));
    official = { runner, change, branch };
  }
  return { commits, file: flags.get('inputs'), official };
}

function parseInput(source) {
  const value = JSON.parse(source);
  const containers = [];
  for (const token of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gs)) {
    const text = token[0];
    if (text === '{' || text === '[') containers.push(new Set());
    else if (text === '}' || text === ']') containers.pop();
    else if (/^\s*:/.test(source.slice(token.index + text.length))) {
      const field = JSON.parse(text);
      const fields = containers.at(-1);
      verify(!fields.has(field));
      fields.add(field);
    }
  }
  return value;
}

const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

async function readInputs(file) {
  verify(typeof file === 'string' && file.length > 0 && file.length <= 2048);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let input;
  try {
    const stat = await handle.stat();
    const limit = 64 * 1024;
    verify(stat.isFile() && stat.size <= limit);
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    verify(offset === stat.size && offset <= limit);
    input = object(
      parseInput(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset))),
      ['archives', 'states', 'evidence', 'chrome', 'npmCache', 'documents'],
    );
  } finally {
    await handle.close();
  }
  const directory = dirname(await realpath(file));
  function path(value) {
    verify(typeof value === 'string' && value.length > 0 && value.length <= 2048);
    verify(
      !/[\u0000-\u001f\u007f]/.test(value) &&
        normalize(value) === value &&
        !value.split('/').includes('..'),
    );
    return resolve(directory, value);
  }

  const archives = object(input.archives ?? {}, roles);
  for (const release of Object.values(archives)) {
    object(release, Object.keys(artifactLimits));
    for (const artifact of Object.values(release)) {
      object(artifact, ['path', 'sha256']);
      verify(sha256.test(artifact.sha256));
      artifact.path = path(artifact.path);
    }
  }
  const states = object(input.states ?? {}, roles);
  for (const state of Object.values(states)) {
    object(state, ['sha', 'tree', 'manifestSha256', 'origin']);
    verify(sha.test(state.sha) && sha.test(state.tree) && sha256.test(state.manifestSha256));
    object(state.origin, ['kind', 'workflowId', 'runId', 'attempt']);
    verify(state.origin.kind === 'synthetic');
    for (const key of ['workflowId', 'runId', 'attempt'])
      verify(Number.isSafeInteger(state.origin[key]) && state.origin[key] > 0);
  }
  const evidence = object(input.evidence ?? {}, evidenceIds);
  for (const entry of Object.values(evidence)) {
    object(entry, ['ref', 'sha', 'base', 'app']);
    verify(/^journal:sha256:[a-f0-9]{64}$/.test(entry.ref));
    verify(sha.test(entry.sha) && sha.test(entry.base) && sha.test(entry.app));
  }
  if (input.chrome !== undefined) {
    object(input.chrome, ['path', 'version']);
    verify(
      input.chrome.path === chromePath && /^\d{1,4}(?:\.\d{1,5}){3}$/.test(input.chrome.version),
    );
  }
  if (input.documents !== undefined) {
    const docs = object(input.documents, [
      'directory',
      'change',
      'repository',
      'organization',
      'branch',
    ]);
    for (const key of ['change', 'repository', 'organization'])
      verify(typeof docs[key] === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(docs[key]));
    verify(
      typeof docs.branch === 'string' &&
        /^[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_-]*)*$/.test(docs.branch) &&
        docs.branch.length <= 160,
    );
    docs.directory = path(docs.directory);
  }
  return {
    archives,
    states,
    evidence,
    chrome: input.chrome,
    documents: input.documents,
    npmCache: input.npmCache === undefined ? undefined : path(input.npmCache),
  };
}

module.exports = { readArguments, readInputs, roles, artifactLimits, chromePath };
