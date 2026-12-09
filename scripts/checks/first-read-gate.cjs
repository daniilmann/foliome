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
  checkout,
  pass,
  fail,
  blocked,
} = require('./first-read-release.cjs');
const { comparePreparation, comparePlans, readBack } = require('./first-read-plan.cjs');
const { runDocumentsCheck } = require('./first-read-documents.cjs');

const repository = resolve(__dirname, '../..');
const runner = join(__dirname, 'first-read-events.cjs');
const phase = 'pre-tag';
const groups = ['static', 'installation-rollback', 'browser-policy', 'cli-mcp', 'read-revocation'];
const baselinePair = ['baselineBase', 'baselineApp'];
const candidates = ['prepare', 'target'];
const nativeTest = cases.find(([id]) => id === '5.5');
const exactTransitionCases = new Set([
  '5.6',
  '5.7',
  '5.8',
  '5.9',
  '5.10',
  '5.11',
  '5.12',
  '5.13',
  '5.14',
  '5.15',
  '5.16',
]);
const checkpointsRequired = {
  6.3: {
    'archive-mcp-receipt-projection-revocation shape=tools': 1,
    'archive-mcp-receipt-projection-revocation shape=additional_tools': 1,
  },
  6.4: { 'legacy-host-refusal': 1 },
  6.6: { 'selected-mcp-reply-received': 5 },
  6.7: { 'archive-built-in-receipt-and-separate-mcp-inventory': 1 },
  6.11: { 'specified-browser-navigation-failure': 3 },
  7.2: { 'correlated-receipt-and-revocation': 1 },
  5.5: { 'arm64-node-executable': 1, 'arm64-codex-executable': 1 },
};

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
    ? { ...result, state: 'PASS' }
    : { ...result, state: 'FAIL', reason: 'unexpected-outcome' };
}

function outcome(rows) {
  if (rows.some(({ state }) => state === 'FAIL')) return 'FAIL';
  if (rows.some(({ state }) => state === 'BLOCKED')) return 'BLOCKED';
  if (rows.length === 0 || rows.every(({ state }) => state === 'WAITING')) return 'WAITING';
  return 'PASS';
}

function summary(rows, commits) {
  const phases = ['pre-tag', 'publication', 'installation', 'technical-go', 'live-acceptance'];
  return {
    exitCode: rows.some((row) => row.phase === phase && row.required && row.state !== 'PASS')
      ? 1
      : 0,
    commits,
    groups: Object.fromEntries(
      groups.map((group) => [
        group,
        outcome(rows.filter((row) => row.group === group && row.phase === phase)),
      ]),
    ),
    phases: Object.fromEntries(
      phases.map((name) => [name, outcome(rows.filter((row) => row.phase === name))]),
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

async function testCase(cwd, [id, , file, name], env, signal, extra = {}, timeoutMs = 180_000) {
  const absolute = join(cwd, file);
  if (!(await fileExists(absolute))) return blocked('test-file-missing');
  if (!(await fileExists(join(cwd, 'scripts/checks/check-set.cjs'))))
    return blocked('check-set-missing');
  const result = await execute(process.execPath, [runner], {
    cwd,
    signal,
    capture: true,
    env: {
      ...env,
      ...extra,
      FOLIOME_GATE_FILE: absolute,
      FOLIOME_GATE_TEST: name,
      FOLIOME_GATE_TEST_TIMEOUT: String(timeoutMs - 10_000),
    },
  });
  if (result.reason) return blocked(result.reason);
  let observations;
  try {
    observations = JSON.parse(result.output);
  } catch {
    return blocked('runner-report-missing');
  }
  if (observations.roots !== 1) return blocked('exact-test-not-executed');
  // A leaf assertion indicating a real mismatch takes precedence over unavailable siblings.
  if (observations.failed > 0) return { actual: 'test-failed', metadata: observations };
  const missingCheckpoint = Object.entries(checkpointsRequired[id] ?? {}).some(
    ([checkpoint, count]) => (observations.checkpoints[checkpoint] ?? 0) < count,
  );
  const expectedArgv = { 6.3: 2, 6.4: 1, 6.7: 1 }[id];
  const missingArgv =
    expectedArgv &&
    (observations.runtime?.length !== expectedArgv ||
      observations.runtime.some(({ sha }) => sha !== extra.FOLIOME_GATE_ARTIFACT_SHA));
  if (
    observations.blocked > 0 ||
    observations.skipped > 0 ||
    missingCheckpoint ||
    missingArgv ||
    !observations.passed ||
    result.code !== 0
  )
    return { reason: 'oracle-not-reached', metadata: observations };
  return pass('test-observed', observations);
}

async function writeFixture(directory, name, value) {
  const file = join(directory, name);
  await fs.writeFile(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  return file;
}

function externalRows(commits, evidence) {
  const external = [
    ['change', 'static', phase, 'target', baselinePair],
    ['public', 'static', phase, 'target', baselinePair],
    ['initial-installation', 'installation-rollback', phase, 'prepare', baselinePair],
    ['native-pre-tag', 'installation-rollback', phase, 'prepare', baselinePair],
    ['prepare-publication', 'static', 'publication', 'prepare', baselinePair],
    ['prepare-installation', 'installation-rollback', 'installation', 'prepare', baselinePair],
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

async function productionChecks(commits, inputs, directory) {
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
  const defer = (items) => Promise.all(items.map(runCheck));
  const spec = (id, group, expected, timeout, fn, role) =>
    check(id, group, expected, timeout, fn, role && { sha: commits[role] });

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
  rows.push(
    ...(await defer([
      spec('release-pair', 'static', 'release-pair-verified', 10_000, async () =>
        relationships(commits, trees, packages),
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
      ...['baselineBase', ...candidates].map((role) =>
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
    if (states[role] && archives[role]?.paths)
      publisherFixtures[role] = {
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
  for (const mode of ['change', 'public']) {
    batch.push(
      spec(
        mode + '-local',
        'static',
        'documents-check-verified',
        120_000,
        (signal) =>
          runDocumentsCheck(
            mode,
            inputs.documents,
            directories.target,
            commits.target,
            directory,
            signal,
          ),
        'target',
      ),
    );
  }

  for (const role of candidates) {
    for (const [script, group, limit] of [
      ['typecheck', 'static', 60_000],
      ['lint', 'static', 90_000],
      ['format:check', 'static', 60_000],
      ['test', 'static', 300_000],
      ['test:stand', 'browser-policy', 720_000],
      ['test:attacks', 'browser-policy', 300_000],
      ['test:migration', 'installation-rollback', 120_000],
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
  if (directories.target) {
    for (const role of ['baselineApp', 'target']) {
      const paths = archives[role]?.paths;
      if (!paths) continue;
      workerFixture[role] = {
        FOLIOME_REQUIRE_NATIVE_WORKER: '1',
        FOLIOME_GATE_ARTIFACT_SHA: commits[role],
        FOLIOME_WORKER_FIXTURES: await writeFixture(directory, 'worker-' + role + '.json', {
          current: { tree: directories.target, sha: commits.target },
          previous: { tree: directories.target, sha: commits.baselineApp },
          nodeArchive: paths.nodeArchive,
          codexArchive: paths.codexArchive,
        }),
      };
    }
  }

  for (const role of roles.filter((name) => name !== 'baselineApp')) {
    batch.push(
      spec(
        'publisher-' + role,
        'static',
        'test-observed',
        210_000,
        async (signal) => {
          if (!dependencies.target || !publisherFixtures[role])
            return blocked('publisher-fixtures-unavailable');
          return testCase(
            directories.target,
            nativeTest,
            env,
            signal,
            publisherFixtures[role],
            210_000,
          );
        },
        role,
      ),
    );
  }

  for (const row of cases) {
    const [id, group, file, name] = row;
    const nativeRole = { 5.5: 'baselineApp', 6.3: 'target', 6.4: 'baselineApp', 6.7: 'target' }[id];
    const timeoutMs =
      id === '5.5' || group === 'cli-mcp' || file.includes('worker-tool-boundary')
        ? 225_000
        : 180_000;
    batch.push(
      check(
        id,
        group,
        'test-observed',
        timeoutMs,
        async (signal) => {
          const cwd = directories.target;
          if (!cwd) return blocked('checkout-unavailable');
          // Check the tracked path before checking dependencies or invoking Node.
          if (!trees.target.files.has(file) || !(await fileExists(join(cwd, file))))
            return blocked('test-file-missing');
          if (!dependencies.target) return blocked('candidate-dependencies-unavailable');
          const extra =
            id === '5.5'
              ? publisherFixtures.baselineApp
              : nativeRole
                ? workerFixture[nativeRole]
                : {};
          if (!extra) {
            // The strict launcher still reports the missing branch while any independent subtests run.
            const options =
              id === '5.5'
                ? { FOLIOME_REQUIRE_NATIVE_RELEASE: '1' }
                : { FOLIOME_REQUIRE_NATIVE_WORKER: '1' };
            return testCase(cwd, row, env, signal, options, timeoutMs);
          }
          const observed = await testCase(cwd, row, env, signal, extra, timeoutMs);
          // Existing B1 fixtures may use synthetic SHAs; preserve their failures without
          // applying a standalone success to the exact predecessor pair.
          if (exactTransitionCases.has(id) && observed.actual === 'test-observed') {
            return { reason: 'exact-transition-observation-missing', metadata: observed.metadata };
          }
          return observed;
        },
        {
          file,
          test: name,
          sha: commits.target,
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
        if (item.group === group) results.push([index, await runCheck(item)]);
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
  rows.push(...externalRows(commits, inputs.evidence));
  return rows;
}

async function runFirstReadGate(argv, ports) {
  let commits;
  let inputs;
  try {
    const parsed = readArguments(argv);
    commits = parsed.commits;
    inputs = await readInputs(parsed.file);
  } catch {
    return { exitCode: 2, rows: [], reason: 'invalid-input' };
  }

  if (ports) return summary(await Promise.all(ports.checks().map(runCheck)), commits);
  const directory = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'foliome-g-')));
  try {
    return summary(await productionChecks(commits, inputs, directory), commits);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

module.exports = { runFirstReadGate };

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
