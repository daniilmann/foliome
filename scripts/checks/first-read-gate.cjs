'use strict';

const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const cases = require('./first-read-cases.cjs');
const { readArguments, readInputs, roles, chromePath } = require('./first-read-input.cjs');
const { execute, environment } = require('./first-read-process.cjs');
const {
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
} = require('./first-read-release.cjs');
const { comparePreparation, comparePlans, readBack } = require('./first-read-plan.cjs');
const { officialIds, runOfficialChecks } = require('./first-read-documents.cjs');
const { exactTransitionCases, expectedEvents } = require('./first-read-expectations.ts');

const repository = resolve(__dirname, '../..');
const runner = join(__dirname, 'first-read-events.cjs');
const phase = 'pre-tag';
const groups = ['static', 'installation-rollback', 'browser-policy', 'cli-mcp', 'read-revocation'];
const baselinePair = ['baselineBase', 'baselineApp'];
const candidates = ['prepare', 'target'];
const nativeTest = cases.find(([id]) => id === '5.5');
const nativeArtifacts = { 6.3: 'candidate', 6.4: 'baselineApp', 6.7: 'candidate' };
// These cases include a seeded baselineBase, while the stand loads the verifier's installer.
const historicInstallerCases = new Set(['5.7', '5.15', '5.16']);
const twoInstallerSteps = new Set(['5.9', '5.10', '5.11', '5.12']);

function check(id, group, expected, timeoutMs, run, metadata) {
  return { id, group, phase, required: true, timeoutMs, expected, run, ...metadata };
}

async function runCheck({ run, ...row }) {
  const controller = new AbortController();
  let deadline;
  const timed = new Promise((resolve) => {
    deadline = setTimeout(() => {
      controller.abort();
      resolve(blocked('timeout'));
    }, row.timeoutMs);
  });
  let observed;
  try {
    observed = await Promise.race([Promise.resolve().then(() => run(controller.signal)), timed]);
  } catch {
    observed = blocked('check-unavailable');
  } finally {
    clearTimeout(deadline);
  }
  if (observed?.actual === undefined)
    return {
      ...row,
      state: 'BLOCKED',
      reason: observed?.reason ?? 'observation-missing',
      ...(observed?.metadata && { observation: observed.metadata }),
    };
  const result = {
    ...row,
    actual: observed.actual,
    ...(observed.metadata && { observation: observed.metadata }),
  };
  return observed.actual === row.expected
    ? { ...result, state: 'PASS', reason: 'expected-outcome-observed' }
    : { ...result, state: 'FAIL', reason: observed.reason ?? 'unexpected-outcome' };
}

function outcome(rows) {
  if (rows.some(({ state }) => state === 'FAIL')) return 'FAIL';
  if (rows.some(({ state }) => state === 'BLOCKED')) return 'BLOCKED';
  if (rows.length === 0 || rows.every(({ state }) => state === 'WAITING')) return 'WAITING';
  return 'PASS';
}

function summary(rows, commits) {
  const phases = ['pre-tag', 'publication', 'installation', 'technical-go', 'live-acceptance'];
  const required = rows.filter((row) => row.required);
  const technical = required.filter((row) => row.phase === phase && !row.condition);
  return {
    exitCode: required.some((row) => row.phase === phase && row.state !== 'PASS') ? 1 : 0,
    commits,
    technical: outcome(technical),
    groups: Object.fromEntries(
      groups.map((group) => [group, outcome(technical.filter((row) => row.group === group))]),
    ),
    phases: Object.fromEntries(
      phases.map((name) => [name, outcome(required.filter((row) => row.phase === name))]),
    ),
    rows,
  };
}

async function findNpm() {
  for (const dir of [
    dirname(process.execPath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ]) {
    const file = join(dir, 'npm');
    if (
      await fs.stat(file).then(
        (st) => st.isFile(),
        () => false,
      )
    )
      return file;
  }
}

async function fileExists(file) {
  return fs.lstat(file).then(
    (stat) => stat.isFile(),
    () => false,
  );
}

function classifyProcess(result) {
  if (result.reason) return blocked(result.reason);
  return result.code === 0
    ? pass('completed')
    : result.code === null
      ? blocked('process-interrupted')
      : fail('command-failed');
}

function omissionKey({ file, root, name, nesting }) {
  return JSON.stringify([file, root, name, nesting]);
}

function nativeSuiteEvidence(role, commits, archives, rows) {
  const evidence = new Map();
  for (const [id, kind] of [['5.5', 'candidate'], ...Object.entries(nativeArtifacts)]) {
    const artifactRole =
      id === '6.4' && role === 'prepare' ? 'prepare' : kind === 'candidate' ? role : kind;
    const artifactSha = commits[artifactRole];
    const verifierSha = commits[role];
    const rowId =
      id === '5.5'
        ? 'publisher-' + role
        : id === '6.4' && role === 'prepare'
          ? 'prepare-worker-legacy'
          : id;
    const [, , file, root] = cases.find(([caseId]) => caseId === id);
    const matches = rows.filter(
      (row) =>
        row.id === rowId &&
        row.state === 'PASS' &&
        row.file === file &&
        row.test === root &&
        row.verifierSha === verifierSha &&
        (id === '5.5' ? row.sha : row.artifactSha) === artifactSha,
    );
    const staged = archives[artifactRole]?.observation;
    const archiveSha256 =
      staged?.actual === 'artifact-bytes-verified'
        ? staged.metadata.codexArchive.sha256
        : undefined;
    for (const { name, events } of expectedEvents(id).subcases) {
      if (
        !events.some(
          (event) => event.kind === 'runtime' || event.value === 'arm64-codex-executable',
        )
      )
        continue;
      const key = omissionKey({ file, root, name, nesting: 1 });
      const branch =
        matches.length === 1 &&
        matches[0].observation?.subcases.find(
          (branch) => branch.name === name && branch.state === 'PASS' && branch.count === 1,
        );
      const runtime = branch?.runtime?.[0];
      const binarySha256 =
        branch?.binaries?.codex?.sha256 ??
        (runtime?.sha === artifactSha ? runtime.binarySha256 : undefined);
      evidence.set(key, {
        verifierSha,
        artifactSha,
        ...(archiveSha256 && binarySha256
          ? { row: rowId, archiveSha256, binarySha256 }
          : { reason: 'native-test-evidence-missing' }),
      });
    }
  }
  return evidence;
}

function nativePreparationApplicability(commits, archives, rows, trees, pairVerified) {
  const result = new Map();
  if (
    pairVerified !== true ||
    !commits.prepare ||
    !commits.target ||
    commits.prepare === commits.target
  )
    return result;
  const roots = ['6.3', '6.4', '6.7'].map((id) => cases.find(([key]) => key === id)[2]);
  const wrappers = [
    'scripts/checks/first-read-events.cjs',
    'scripts/checks/first-read-expectations.ts',
    'scripts/checks/check-set.cjs',
  ];
  const relevant = (path) =>
    roots.includes(path) ||
    wrappers.includes(path) ||
    ['test/support/', 'test/stand/support/', 'test/attacks/support/'].some((prefix) =>
      path.startsWith(prefix),
    );
  const prepareFiles = trees.prepare?.files;
  const targetFiles = trees.target?.files;
  if (!(prepareFiles instanceof Map) || !(targetFiles instanceof Map)) return result;
  const paths = new Set([...prepareFiles.keys(), ...targetFiles.keys()].filter(relevant));
  if ([...roots, ...wrappers].some((path) => !paths.has(path))) return result;
  for (const path of paths) {
    const left = prepareFiles.get(path);
    const right = targetFiles.get(path);
    if (
      !/^[a-f0-9]{40}$/.test(left?.blob ?? '') ||
      !['100644', '100755'].includes(left?.mode) ||
      left.blob !== right?.blob ||
      left.mode !== right.mode
    )
      return result;
  }
  const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  for (const [rowId, id, verifier, artifact] of [
    ['prepare-worker-legacy', '6.4', 'prepare', 'prepare'],
    ['6.3', '6.3', 'target', 'target'],
    ['6.4', '6.4', 'target', 'baselineApp'],
    ['6.7', '6.7', 'target', 'target'],
  ]) {
    const [, , file, root] = cases.find(([key]) => key === id);
    const matches = rows.filter((row) => row.id === rowId);
    const row = matches[0];
    const archive = archives[artifact]?.observation;
    if (
      matches.length !== 1 ||
      row.state !== 'PASS' ||
      row.actual !== 'test-observed' ||
      row.file !== file ||
      row.test !== root ||
      !commits[verifier] ||
      !commits[artifact] ||
      row.verifierSha !== commits[verifier] ||
      row.artifactSha !== commits[artifact] ||
      archive?.actual !== 'artifact-bytes-verified' ||
      !hash(archive.metadata?.codexArchive?.sha256)
    )
      return new Map();
    const expected = expectedEvents(id);
    const observation = row.observation;
    if (
      !observation?.root ||
      !Array.isArray(observation.subcases) ||
      observation.root.name !== root ||
      observation.subcases.length !== expected.subcases.length
    )
      return new Map();
    const valid = (branch, events) => {
      if (
        !branch ||
        !['checkpoints', 'runtime', 'exits', 'catalogs', 'outputs'].every((key) =>
          Array.isArray(branch[key]),
        )
      )
        return false;
      if (
        branch.reason === 'archived-cli-output-wrapper-mismatch' ||
        (events.some((event) => event.kind === 'catalog') &&
          (typeof branch.catalogs[0]?.version !== 'string' || !branch.catalogs[0].version))
      )
        return false;
      const extra = {
        FOLIOME_GATE_ARTIFACT_SHA: commits[artifact],
        FOLIOME_GATE_CODEX_VERSION: branch.catalogs[0]?.version,
      };
      const checked = observedBranch(branch, events, extra);
      return (
        checked.state === 'PASS' &&
        checked.count === 1 &&
        (!events.some((event) => event.kind === 'runtime') || hash(branch.runtime[0]?.binarySha256))
      );
    };
    if (!valid(observation.root, expected.root)) return new Map();
    for (const { name, events } of expected.subcases) {
      const branches = observation.subcases.filter((branch) => branch.name === name);
      if (branches.length !== 1 || !valid(branches[0], events)) return new Map();
      if (['6.3', '6.7'].includes(rowId) && events.some((event) => event.kind === 'runtime'))
        result.set(omissionKey({ file, root, name, nesting: 1 }), {
          reason: 'native-test-outside-prepare-scope',
          prepareVerifierSha: commits.prepare,
          legacyRow: 'prepare-worker-legacy',
          separatelyObservedRow: rowId,
          verifierSha: commits[verifier],
          artifactSha: commits[artifact],
        });
    }
  }
  return result;
}

async function runSuite(
  cwd,
  script,
  env,
  signal,
  nativeEvidence = new Map(),
  applicability = new Map(),
) {
  const pkg = JSON.parse(await fs.readFile(join(cwd, 'package.json'), 'utf8'));
  const match =
    /^node --require \.\/scripts\/checks\/check-set\.cjs --test --test-concurrency=1 ([a-z/.*-]+\.test\.ts)$/.exec(
      pkg.scripts?.[script] ?? '',
    );
  if (!match) return blocked('test-command-unavailable');
  const files = [];
  for await (const file of fs.glob(match[1], { cwd })) files.push(file);
  if (!files.length) return blocked('test-files-missing');
  const result = await execute(process.execPath, [runner], {
    cwd,
    signal,
    capture: true,
    env: { ...env, FOLIOME_GATE_FULL_SUITE: '1', FOLIOME_GATE_FILES: JSON.stringify(files.sort()) },
  });
  if (result.reason) return blocked(result.reason);
  if (result.code === null) return blocked('test-process-interrupted');
  let metadata;
  try {
    metadata = JSON.parse(result.output);
  } catch {
    return blocked('runner-report-missing');
  }
  if (metadata.failed) return { actual: 'test-failed', reason: metadata.failures[0], metadata };
  const resolved = [];
  const inapplicable = [];
  const remaining = [];
  const duplicates = new Set(metadata.duplicates);
  for (const omission of metadata.omitted) {
    const key = omissionKey(omission);
    if (duplicates.has(key)) {
      remaining.push(omission);
      continue;
    }
    const exact = omission.kind === 'skip' && nativeEvidence.get(key);
    if (exact?.row) {
      resolved.push({ ...omission, ...exact });
      nativeEvidence.delete(key);
      applicability.delete(key);
    } else if (omission.kind === 'skip' && applicability.has(key)) {
      inapplicable.push({ ...omission, ...applicability.get(key) });
      applicability.delete(key);
      nativeEvidence.delete(key);
    } else remaining.push(exact ? { ...omission, ...exact } : omission);
  }
  metadata.resolved = resolved;
  metadata.inapplicable = inapplicable;
  if (remaining.length) {
    metadata.unresolved = remaining;
    let reason = 'required-test-skipped';
    if (remaining.some(({ kind }) => kind === 'todo')) reason = 'required-test-todo';
    else if (remaining.some(({ reason }) => reason === 'native-test-evidence-missing'))
      reason = 'native-test-evidence-missing';
    else if (
      process.platform !== 'darwin' &&
      remaining.every(({ file }) =>
        /^test\/stand\/system-(entrypoint|socket)\.test\.ts$/.test(file),
      )
    )
      reason = 'darwin-test-unavailable';
    return {
      reason,
      metadata,
    };
  }
  if (metadata.blocked || !metadata.passed || result.code !== 0)
    return { reason: metadata.reasons?.[0] ?? 'test-process-unavailable', metadata };
  return pass('completed', metadata);
}

function observedBranch(branch, events, extra) {
  if (branch.reason === 'archived-cli-output-wrapper-mismatch') return branch;
  if (branch.count > 1) return { ...branch, state: 'BLOCKED', reason: 'duplicate-test-event' };
  if (branch.count !== 1 || branch.state !== 'PASS') return branch;
  for (const event of events) {
    if (event.kind === 'checkpoint' && !branch.checkpoints.includes(event.value))
      return { ...branch, state: 'BLOCKED', reason: event.missingReason ?? 'checkpoint-missing' };
    if (
      event.kind === 'exit' &&
      (branch.exits.length !== 1 ||
        !branch.exits.some(({ shape, code }) => shape === event.shape && code === event.code))
    )
      return { ...branch, state: 'BLOCKED', reason: 'runtime-exit-missing' };
    if (
      event.kind === 'runtime' &&
      (branch.runtime.length !== 1 ||
        !branch.runtime.some(
          ({ shape, sha, argvCount }) =>
            shape === event.shape &&
            sha === extra.FOLIOME_GATE_ARTIFACT_SHA &&
            argvCount === (shape === 'tools' ? 29 : 27),
        ))
    )
      return { ...branch, state: 'BLOCKED', reason: 'runtime-invocation-unverified' };
    if (
      event.kind === 'catalog' &&
      (branch.catalogs.length !== 1 ||
        branch.catalogs[0].version !== extra.FOLIOME_GATE_CODEX_VERSION)
    )
      return { ...branch, state: 'BLOCKED', reason: 'model-catalog-unverified' };
    if (
      event.kind === 'output' &&
      (branch.outputs.length !== 1 || branch.outputs[0].shape !== event.shape)
    )
      return { ...branch, state: 'BLOCKED', reason: 'typed-responses-receipt-missing' };
  }
  return branch;
}

function installerSource(commits, trees, verifier, source) {
  const path = 'base/install-production.js';
  const requiredBlob = trees[source]?.files?.get(path)?.blob;
  const verifierBlob = trees[verifier]?.files?.get(path)?.blob;
  return {
    reason:
      requiredBlob && verifierBlob && requiredBlob !== verifierBlob
        ? 'installer-source-blob-mismatch'
        : 'installer-source-evidence-missing',
    metadata: {
      requiredBaseSha: commits[source],
      verifierSha: commits[verifier],
      requiredBlob,
      verifierBlob,
    },
  };
}

async function observeInstallerSteps(id, commits, trees, verifier, runFinal) {
  const historic = installerSource(commits, trees, verifier, 'baselineBase');
  const current = installerSource(commits, trees, verifier, 'prepare');
  const sourceMatches =
    current.metadata.requiredBlob &&
    current.metadata.requiredBlob === current.metadata.verifierBlob;
  const final = sourceMatches ? await runFinal() : current;
  const { subcases } = expectedEvents(id);
  const observations = [
    ...subcases
      .filter(({ name }) => name.startsWith('preparation'))
      .map(({ name }) => ({
        name,
        state: 'BLOCKED',
        count: 0,
        reason: historic.reason,
      })),
    ...(final.metadata?.subcases ??
      subcases
        .filter(({ name }) => name.startsWith('final'))
        .map(({ name }) => ({ name, state: 'BLOCKED', count: 0, reason: final.reason }))),
  ];
  const metadata = {
    root: final.metadata?.root,
    subcases: observations,
    installerSources: { preparation: historic.metadata, final: current.metadata },
  };
  if (final.actual === 'test-failed')
    return { actual: final.actual, reason: final.reason, metadata };
  return { reason: historic.reason, metadata };
}

async function testCase(
  cwd,
  [id, , file, name],
  env,
  signal,
  extra = {},
  timeoutMs = 180_000,
  selected,
) {
  const absolute = join(cwd, file);
  if (!(await fileExists(absolute))) return blocked('test-file-missing');
  if (!(await fileExists(join(cwd, 'scripts/checks/check-set.cjs'))))
    return blocked('check-set-missing');
  const expected = expectedEvents(id);
  const excluded = twoInstallerSteps.has(id)
    ? expected.subcases.filter(({ name }) => name.startsWith('preparation')).map(({ name }) => name)
    : [];
  if (selected)
    expected.subcases = expected.subcases.filter(({ name }) => name.startsWith(selected));
  const result = await execute(process.execPath, [runner], {
    cwd,
    signal,
    capture: true,
    env: {
      ...env,
      ...extra,
      FOLIOME_GATE_FILE: absolute,
      FOLIOME_GATE_TEST: name,
      FOLIOME_GATE_EXPECTATIONS: JSON.stringify(expected),
      FOLIOME_GATE_EXCLUDED_SUBCASES: JSON.stringify(excluded),
      FOLIOME_GATE_TEST_TIMEOUT: String(timeoutMs - 10_000),
    },
  });
  if (result.reason) return blocked(result.reason);
  let observations;
  try {
    observations = JSON.parse(result.output);
  } catch {
    return blocked(result.code === null ? 'test-process-interrupted' : 'runner-report-missing');
  }
  const root = observedBranch(observations.root, expected.root, extra);
  const subcases = observations.subcases.map((branch, index) =>
    observedBranch(branch, expected.subcases[index].events, extra),
  );
  const metadata = { root, subcases };
  const failed = [root, ...subcases, observations.auxiliaryFailure]
    .filter(Boolean)
    .find(({ state }) => state === 'FAIL');
  if (failed) return { actual: 'test-failed', reason: failed.reason, metadata };
  if (result.code === null) return { reason: 'test-process-interrupted', metadata };
  const unobserved = [...subcases, observations.auxiliaryFailure, root]
    .filter(Boolean)
    .find(({ count, state }) => (count !== undefined && count !== 1) || state !== 'PASS');
  if (unobserved) return { reason: unobserved.reason, metadata };
  if (result.code !== 0) return { reason: 'test-process-unavailable', metadata };
  return pass('test-observed', metadata);
}

async function writeFixture(directory, name, value) {
  const file = join(directory, name);
  await fs.writeFile(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  return file;
}

function externalRows(commits, evidence) {
  const external = [
    ['initial-installation', 'installation-rollback', phase, 'prepare', baselinePair],
    ['native-pre-tag', 'installation-rollback', phase, 'prepare', baselinePair],
    ['prepare-publication', 'static', 'publication', 'prepare', baselinePair],
    ['prepare-installation', 'installation-rollback', 'installation', 'prepare', baselinePair],
    ['prepare-owner-acceptance', 'installation-rollback', 'installation', 'prepare', baselinePair],
    [
      'target-predecessor-native',
      'installation-rollback',
      'installation',
      'target',
      ['prepare', 'prepare'],
    ],
    ['target-publication', 'static', 'publication', 'target', ['prepare', 'prepare']],
    [
      'target-installation',
      'installation-rollback',
      'installation',
      'target',
      ['prepare', 'prepare'],
    ],
    [
      'native-reboot-boundary',
      'installation-rollback',
      'technical-go',
      'target',
      ['target', 'target'],
    ],
    ['native-route', 'cli-mcp', 'technical-go', 'target', ['target', 'target']],
    ['native-worker', 'cli-mcp', 'technical-go', 'target', ['target', 'target']],
    ['native-receipt', 'read-revocation', 'technical-go', 'target', ['target', 'target']],
    ['live-acceptance', 'read-revocation', 'live-acceptance', 'target', ['target', 'target']],
    [
      'target-owner-acceptance',
      'read-revocation',
      'live-acceptance',
      'target',
      ['target', 'target'],
    ],
  ];
  return external.map(([id, group, stage, role, [base, app]]) => {
    const sha = commits[role];
    const entry = evidence[id];
    const bound =
      entry && entry.sha === sha && entry.base === commits[base] && entry.app === commits[app];
    return {
      id,
      group,
      phase: stage,
      required: true,
      condition: 'external',
      timeoutMs: 0,
      expected: 'external-observation',
      sha,
      base: commits[base],
      app: commits[app],
      state: stage === phase ? 'BLOCKED' : 'WAITING',
      reason:
        entry && !bound
          ? 'evidence-sha-mismatch'
          : stage !== phase
            ? 'future-phase'
            : bound
              ? 'external-confirmation-required'
              : 'external-evidence-missing',
      ...(bound && { evidence: entry.ref }),
    };
  });
}

async function productionChecks(commits, inputs, directory, official) {
  const rows = [];
  const env = environment(directory);
  const npm = await findNpm();
  const trees = {};
  const packages = {};
  const archives = {};
  const directories = {};
  const dependencies = {};
  const states = {};
  const publisherFixtures = {};
  const verifiedStages = {};
  const publisherFixtureFailures = {};
  const defer = (items) => Promise.all(items.map(runCheck));
  const spec = (id, group, expected, timeout, fn, role) =>
    check(id, group, expected, timeout, fn, role && { sha: commits[role] });

  let officialResults;
  const officialChecks = defer(
    officialIds.map((id) => {
      const role = id === 'public-prepare' ? 'prepare' : 'target';
      return spec(
        id,
        'static',
        'canonical-check-completed',
        300_000,
        async (signal) => {
          officialResults ??= runOfficialChecks(official, commits, directory, signal);
          const observation = (await officialResults)[id];
          return observation.actual === 'canonical-check-refused'
            ? { ...observation, reason: 'canonical-check-refused' }
            : observation;
        },
        role,
      );
    }),
  );

  rows.push(
    ...(await defer(
      roles.flatMap((role) => [
        spec(
          'git-' + role,
          'static',
          'exact-commit',
          15_000,
          async (signal) => {
            trees[role] = await commitTree(repository, env, signal, commits[role]);
            return trees[role].observation;
          },
          role,
        ),
        spec(
          'packages-' + role,
          'static',
          'package-tree-verified',
          15_000,
          async (signal) => {
            packages[role] = await packageTree(repository, env, signal, commits[role]);
            return packages[role].observation;
          },
          role,
        ),
      ]),
    )),
  );
  let pairVerified = false;
  rows.push(
    ...(await defer([
      spec('release-pair', 'static', 'release-pair-verified', 10_000, async () => {
        const observed = relationships(commits, trees, packages);
        pairVerified = observed.actual === 'release-pair-verified';
        return observed;
      }),
      spec(
        'gate-source',
        'static',
        'gate-source-verified',
        10_000,
        () => verifyHarness(repository, trees.target),
        'target',
      ),
      ...roles.flatMap((role) => [
        spec(
          'provenance-' + role,
          'static',
          'synthetic-origin-bound',
          10_000,
          async () => {
            const observation = provenance(
              inputs.states[role],
              commits[role],
              trees[role],
              packages[role],
            );
            if (observation.actual === 'synthetic-origin-bound') states[role] = inputs.states[role];
            return observation;
          },
          role,
        ),
        spec(
          'archives-' + role,
          'static',
          'artifact-bytes-verified',
          120_000,
          async (signal) => {
            archives[role] = await stageArchives(
              join(directory, 'archives-' + role),
              inputs.archives[role],
              packages[role]?.release,
              signal,
            );
            return archives[role].observation;
          },
          role,
        ),
      ]),
      ...roles.map((role) =>
        spec(
          'checkout-' + role,
          'static',
          'checkout-verified',
          30_000,
          async (signal) => {
            const cwd = join(directory, role);
            const observation = await checkout(
              repository,
              env,
              signal,
              cwd,
              commits[role],
              trees[role],
            );
            if (observation.actual === 'checkout-verified') directories[role] = cwd;
            return observation;
          },
          role,
        ),
      ),
      spec('chrome', 'browser-policy', 'chrome-version-verified', 15_000, async (signal) => {
        if (!inputs.chrome) return blocked('chrome-metadata-missing');
        if (!(await fileExists(chromePath))) return blocked('chrome-unavailable');
        const result = await execute(chromePath, ['--version'], {
          cwd: directory,
          env,
          signal,
          capture: true,
        });
        if (result.reason || result.code !== 0)
          return blocked(result.reason ?? 'chrome-unavailable');
        return result.output.trim() === 'Google Chrome ' + inputs.chrome.version
          ? pass('chrome-version-verified', { version: inputs.chrome.version })
          : fail('chrome-version-mismatch');
      }),
    ])),
  );

  for (const role of roles) {
    if (states[role] && archives[role]?.paths) {
      try {
        const verified = join(directory, 'verified-' + role);
        await fs.mkdir(verified, { mode: 0o700 });
        publisherFixtures[role] = {
          FOLIOME_RELEASE_GATE_EXPORT: verified,
          FOLIOME_REQUIRE_NATIVE_RELEASE: '1',
          FOLIOME_RELEASE_FIXTURES: await writeFixture(
            directory,
            'archives-' + role + '.json',
            archives[role].paths,
          ),
          FOLIOME_RELEASE_GATE_STATE: await writeFixture(
            directory,
            'state-' + role + '.json',
            states[role],
          ),
        };
        verifiedStages[role] = verified;
      } catch {
        publisherFixtureFailures[role] = 'publisher-fixture-setup-unavailable';
      }
    }
  }
  rows.push(
    ...(await defer(
      candidates.map((role) =>
        spec(
          'dependencies-' + role,
          'static',
          'completed',
          90_000,
          async (signal) => {
            const cwd = directories[role];
            if (!cwd || !npm) return blocked('checkout-or-npm-unavailable');
            if ('v' + packages[role]?.release?.node.version !== process.version)
              return blocked('node-version-mismatch');
            const cache = inputs.npmCache ?? join(process.env.HOME ?? directory, '.npm');
            const result = await execute(
              npm,
              ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', cache],
              {
                cwd,
                env,
                signal,
              },
            );
            if (result.code !== 0)
              return blocked(result.reason ?? 'locked-dependencies-unavailable');
            dependencies[role] = true;
            return pass('completed', { node: process.version.slice(1) });
          },
          role,
        ),
      ),
    )),
  );

  let planned;
  let preparation;
  const planCheck = spec(
    'worker-plans',
    'installation-rollback',
    'worker-plans-verified',
    30_000,
    async (signal) => {
      planned = await comparePlans(directories, commits, packages.target?.release, env, signal);
      return planned.observation;
    },
    'target',
  );
  rows.push(
    ...(await defer([
      spec(
        'preparation-worker-plans',
        'installation-rollback',
        'preparation-plans-verified',
        30_000,
        async (signal) => {
          preparation = await comparePreparation(directories, commits, packages, env, signal);
          return preparation.observation;
        },
        'prepare',
      ),
      planCheck,
    ])),
  );

  const batch = [
    spec(
      'preparation-worker-readback',
      'installation-rollback',
      'readback-and-refusal-observed',
      30_000,
      (signal) => readBack(directories.prepare, preparation?.plan, env, signal),
      'prepare',
    ),
    spec(
      'preparation-rollback-readback',
      'installation-rollback',
      'readback-and-refusal-observed',
      30_000,
      (signal) => readBack(directories.prepare, preparation?.rollback, env, signal),
      'prepare',
    ),
    spec(
      'worker-readback',
      'installation-rollback',
      'readback-and-refusal-observed',
      30_000,
      (signal) => readBack(directories.prepare, planned?.plan, env, signal),
      'prepare',
    ),
    spec(
      'worker-rollback-readback',
      'installation-rollback',
      'readback-and-refusal-observed',
      30_000,
      (signal) => readBack(directories.target, planned?.rollback, env, signal),
      'target',
    ),
  ];
  const suites = [];
  for (const role of candidates) {
    for (const [script, group, limit] of [
      ['typecheck', 'static', 60_000],
      ['lint', 'static', 90_000],
      ['format:check', 'static', 60_000],
    ]) {
      batch.push(
        spec(
          script + '-' + role,
          group,
          'completed',
          limit,
          async (signal) => {
            if (!dependencies[role]) return blocked('candidate-dependencies-unavailable');
            return classifyProcess(
              await execute(npm, ['run', script], {
                cwd: directories[role],
                env,
                signal,
              }),
            );
          },
          role,
        ),
      );
    }
    for (const [script, group, timeout] of [
      ['test', 'static', 300_000],
      ['test:stand', 'browser-policy', 720_000],
      ['test:attacks', 'browser-policy', 300_000],
      ['test:migration', 'installation-rollback', 120_000],
    ])
      suites.push({ role, script, group, timeout });
    batch.push(
      spec(
        'diff-' + role,
        'static',
        'completed',
        15_000,
        async (signal) => {
          if (!directories[role]) return blocked('checkout-unavailable');
          return classifyProcess(
            await git(directories[role], env, signal, 'diff', '--check', 'HEAD^', 'HEAD'),
          );
        },
        role,
      ),
    );
  }

  const workerFixture = {};
  const workerFixtureFailures = {};
  for (const role of ['baselineApp', 'prepare', 'target']) {
    const paths = archives[role]?.paths;
    const current = role === 'prepare' ? 'prepare' : 'target';
    if (!paths || !directories[current] || !directories.baselineApp) continue;
    try {
      const leases = join(directory, 'worker-groups');
      await fs.mkdir(leases, { mode: 0o700, recursive: true });
      workerFixture[role] = {
        FOLIOME_GATE_WORKER_LEASES: leases,
        FOLIOME_REQUIRE_NATIVE_WORKER: '1',
        FOLIOME_GATE_ARTIFACT_SHA: commits[role],
        FOLIOME_GATE_CODEX_VERSION: packages[role]?.release?.codex.version,
        FOLIOME_WORKER_FIXTURES: await writeFixture(directory, 'worker-' + role + '.json', {
          current: { tree: directories[current], sha: commits[current] },
          previous: { tree: directories.baselineApp, sha: commits.baselineApp },
          ...(role === 'prepare' && { legacySource: 'current' }),
          nodeArchive: paths.nodeArchive,
          codexArchive: paths.codexArchive,
        }),
      };
    } catch {
      workerFixtureFailures[role] = 'worker-fixture-setup-unavailable';
    }
  }

  const publisherChecks = (async () => {
    const results = [];
    for (const role of roles) {
      const verifier = candidates.includes(role) ? role : 'target';
      results.push(
        await runCheck(
          check(
            role === 'baselineApp' ? '5.5' : 'publisher-' + role,
            role === 'baselineApp' ? 'installation-rollback' : 'static',
            'test-observed',
            210_000,
            async (signal) => {
              if (!directories[verifier] || !dependencies[verifier])
                return blocked('candidate-dependencies-unavailable');
              if (!publisherFixtures[role])
                return blocked(publisherFixtureFailures[role] ?? 'publisher-fixtures-unavailable');
              return testCase(
                directories[verifier],
                nativeTest,
                env,
                signal,
                publisherFixtures[role],
                210_000,
              );
            },
            {
              sha: commits[role],
              verifierSha: commits[verifier],
              file: nativeTest[2],
              test: nativeTest[3],
            },
          ),
        ),
      );
    }
    return results;
  })();
  const transitionFixture = (async () => {
    if (!pairVerified) return blocked('release-pair-unverified');
    if (roles.some((role) => !directories[role] || !verifiedStages[role]))
      return blocked('transition-checkout-or-stage-unavailable');
    if ((await publisherChecks).some(({ state }) => state !== 'PASS'))
      return blocked('transition-publisher-unverified');
    const staged = await Promise.all(
      roles.map((role) => fileExists(join(verifiedStages[role], 'stage.json'))),
    );
    if (!staged.every(Boolean)) return blocked('transition-stage-receipt-missing');
    const file = await writeFixture(
      directory,
      'transition-fixture.json',
      Object.fromEntries(
        roles.map((role) => [
          role,
          {
            sha: commits[role],
            tree: trees[role].tree,
            checkout: directories[role],
            verified: verifiedStages[role],
          },
        ]),
      ),
    );
    return { file };
  })().catch(() => blocked('transition-fixture-setup-unavailable'));

  for (const row of cases) {
    const [id, group, file, name] = row;
    if (id === '5.5') continue;
    const nativeRole = nativeArtifacts[id] === 'candidate' ? 'target' : nativeArtifacts[id];
    const byInstalledStep = id === '5.6' || id === '5.13';
    const exact = exactTransitionCases.has(id);
    const verifier = exact && id !== '5.16' ? 'prepare' : 'target';
    const timeoutMs =
      group === 'cli-mcp' || file.includes('worker-tool-boundary') ? 225_000 : 180_000;
    const run = async (role, signal, extra, selected) => {
      const cwd = directories[role];
      if (!cwd) return blocked('checkout-unavailable');
      if (!trees[role].files.has(file) || !(await fileExists(join(cwd, file))))
        return blocked('test-file-missing');
      if (!dependencies[role]) return blocked('candidate-dependencies-unavailable');
      return testCase(cwd, row, env, signal, extra, timeoutMs, selected);
    };
    if (id === '6.4')
      batch.push(
        check(
          'prepare-worker-legacy',
          group,
          'test-observed',
          timeoutMs,
          (signal) => {
            if (!workerFixture.prepare)
              return blocked(workerFixtureFailures.prepare ?? 'native-worker-fixture-unavailable');
            return run('prepare', signal, workerFixture.prepare);
          },
          {
            file,
            test: name,
            sha: commits.prepare,
            verifierSha: commits.prepare,
            artifactSha: commits.prepare,
          },
        ),
      );
    batch.push(
      check(
        id,
        group,
        'test-observed',
        timeoutMs,
        async (signal) => {
          if (!exact) {
            if (nativeRole && !workerFixture[nativeRole] && id !== '6.7')
              return blocked(
                workerFixtureFailures[nativeRole] ?? 'native-worker-fixture-unavailable',
              );
            return run(verifier, signal, nativeRole ? (workerFixture[nativeRole] ?? {}) : {});
          }
          if (historicInstallerCases.has(id))
            return installerSource(commits, trees, verifier, 'baselineBase');
          if (twoInstallerSteps.has(id))
            return observeInstallerSteps(id, commits, trees, verifier, async () => {
              const { file: fixture, reason } = await transitionFixture;
              if (!fixture) return blocked(reason);
              return run(
                verifier,
                signal,
                {
                  FOLIOME_GATE_TRANSITION_FIXTURE: fixture,
                  FOLIOME_REQUIRE_EXACT_TRANSITION: '1',
                },
                'final',
              );
            });
          const { file: fixture, reason } = await transitionFixture;
          if (!fixture) return blocked(reason);
          const extra = {
            FOLIOME_GATE_TRANSITION_FIXTURE: fixture,
            FOLIOME_REQUIRE_EXACT_TRANSITION: '1',
          };
          if (!byInstalledStep) return run(verifier, signal, extra);

          const observed = await Promise.all(
            candidates.map(async (role) => {
              const selected =
                id === '5.6'
                  ? role === 'prepare'
                    ? 'prepared'
                    : 'final'
                  : role === 'prepare'
                    ? 'preparation '
                    : 'final ';
              const result = await run(
                role,
                signal,
                { ...extra, FOLIOME_GATE_INSTALL_STEP: role },
                selected,
              );
              return { sha: commits[role], ...result };
            }),
          );
          const metadata = { executions: observed };
          const failed = observed.find(({ actual }) => actual === 'test-failed');
          if (failed) return { actual: failed.actual, reason: failed.reason, metadata };
          const missing = observed.find(({ actual }) => !actual);
          return missing ? { reason: missing.reason, metadata } : pass('test-observed', metadata);
        },
        {
          file,
          test: name,
          sha: commits.target,
          ...(byInstalledStep
            ? { verifierShas: candidates.map((role) => commits[role]) }
            : { verifierSha: commits[verifier] }),
          ...(nativeRole && { artifactSha: commits[nativeRole] }),
        },
      ),
    );
  }
  // Keep the five branches independent without starting every Chrome fixture at once.
  const completed = await Promise.all(
    groups.map(async (group) => {
      const results = [];
      for (const [index, item] of batch.entries()) {
        if (item.group !== group) continue;
        results.push([index, await runCheck(item)]);
      }
      return results;
    }),
  );
  rows.push(
    ...completed
      .flat()
      .sort(([left], [right]) => left - right)
      .map(([, row]) => row),
  );
  rows.push(...(await officialChecks), ...(await publisherChecks));
  const suiteEvidence = Object.fromEntries(
    candidates.map((role) => [role, nativeSuiteEvidence(role, commits, archives, rows)]),
  );
  const preparationApplicability = nativePreparationApplicability(
    commits,
    archives,
    rows,
    trees,
    pairVerified,
  );
  const suiteRows = await Promise.all(
    groups.map(async (group) => {
      const results = [];
      for (const { role, script, group: suiteGroup, timeout } of suites) {
        if (group !== suiteGroup) continue;
        results.push(
          await runCheck(
            spec(
              script + '-' + role,
              group,
              'completed',
              timeout,
              (signal) => {
                if (!dependencies[role]) return blocked('candidate-dependencies-unavailable');
                return runSuite(
                  directories[role],
                  script,
                  env,
                  signal,
                  suiteEvidence[role],
                  role === 'prepare' ? preparationApplicability : new Map(),
                );
              },
              role,
            ),
          ),
        );
      }
      return results;
    }),
  );
  rows.push(...suiteRows.flat());
  rows.push(...externalRows(commits, inputs.evidence));
  return rows;
}

async function runFirstReadGate(argv, ports) {
  let commits;
  let inputs;
  let official;
  try {
    const parsed = readArguments(argv);
    commits = parsed.commits;
    official = parsed.official;
    inputs = await readInputs(parsed.file);
  } catch {
    return { exitCode: 2, rows: [], reason: 'invalid-input' };
  }

  if (ports) return summary(await Promise.all(ports.checks().map(runCheck)), commits);
  // The installation and socket stands nest paths under TMPDIR. Keep their
  // Darwin Unix socket paths under the platform's 103 byte limit.
  const scratch = process.platform === 'darwin' ? '/private/tmp' : tmpdir();
  const directory = await fs.realpath(await fs.mkdtemp(join(scratch, 'foliome-g-')));
  const cleanup = async () => {
    let released;
    try {
      released = (await fs.readdir(join(directory, 'worker-groups'))).length === 0;
    } catch (error) {
      released = error.code === 'ENOENT';
    }
    if (!released)
      return {
        id: 'worker-fixture-cleanup',
        expected: 'test-owned-process-groups-released',
        reason: 'process-group-not-confirmed-released',
      };
    try {
      await fs.rm(directory, { recursive: true, force: true });
    } catch {
      return {
        id: 'report-scratch-cleanup',
        expected: 'report-scratch-removed',
        reason: 'report-scratch-cleanup-failed',
      };
    }
  };
  let incompleteCleanup;
  const rows = await productionChecks(commits, inputs, directory, official).finally(async () => {
    incompleteCleanup = await cleanup();
  });
  if (incompleteCleanup)
    rows.push({
      group: incompleteCleanup.id === 'worker-fixture-cleanup' ? 'cli-mcp' : 'static',
      phase,
      required: true,
      timeoutMs: 0,
      state: 'BLOCKED',
      ...incompleteCleanup,
    });
  return summary(rows, commits);
}

module.exports = {
  runFirstReadGate,
  testCase,
  runSuite,
  observeInstallerSteps,
  nativeSuiteEvidence,
  nativePreparationApplicability,
};

if (require.main === module) {
  runFirstReadGate(process.argv.slice(2)).then(
    (report) => {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      process.exitCode = report.exitCode;
    },
    () => {
      process.stdout.write('{"exitCode":2,"rows":[],"reason":"gate-unavailable"}\n');
      process.exitCode = 2;
    },
  );
}
