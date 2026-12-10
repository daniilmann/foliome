const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');

type Check = {
  id: string;
  group: string;
  phase: 'pre-tag';
  required: true;
  timeoutMs: number;
  expected: string;
  run(): Promise<{ actual: string } | undefined>;
};
type Row = Omit<Check, 'run'> & {
  state: 'PASS' | 'FAIL' | 'BLOCKED';
  actual?: string;
  reason?: string;
  observation?: { subcases?: { name: string; state: string; reason: string }[] };
};
type Gate = (
  argv: string[],
  ports?: { checks: () => Check[] },
) => Promise<{ exitCode: number; rows: Row[] }>;

const groups = [
  'static',
  'installation-rollback',
  'browser-policy',
  'cli-mcp',
  'read-revocation',
] as const;

test('reports all independent rows and blocks a missing required observation', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'foliome-first-read-gate-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const inputs = join(dir, 'inputs.json');
  const fixture = { archives: {}, states: {}, evidence: {} };
  await fs.writeFile(inputs, JSON.stringify(fixture), { mode: 0o600 });
  assert.deepEqual(JSON.parse(await fs.readFile(inputs, 'utf8')), fixture);
  const argv = [
    '--baseline-base',
    '1'.repeat(40),
    '--baseline-app',
    '2'.repeat(40),
    '--prepare',
    '3'.repeat(40),
    '--target',
    '4'.repeat(40),
    '--inputs',
    inputs,
  ];

  const entrypoint = join(__dirname, '../first-read-gate.cjs');
  try {
    await fs.access(entrypoint);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    assert.fail('the aggregate pre-tag entrypoint scripts/checks/first-read-gate.cjs is missing');
  }
  const { runFirstReadGate } = require(entrypoint) as { runFirstReadGate?: Gate };
  assert.ok(
    typeof runFirstReadGate === 'function',
    'the aggregate entrypoint must export runFirstReadGate',
  );

  for (const [label, fail, missed] of [
    ['failed and unreached observations', true, true],
    ['an unreached required check alone gates the release', false, true],
    ['all required observations reached', false, false],
  ] as const) {
    await t.test(label, async () => {
      const ran: string[] = [];
      const checks = groups.map((group, index): Check => ({
        id: 'synthetic-' + group,
        group,
        phase: 'pre-tag',
        required: true,
        timeoutMs: 2000,
        expected: 'observed',
        async run() {
          ran.push(group);
          if (fail && index === 0) return { actual: 'unexpected' };
          if (fail && group === 'installation-rollback') throw Error('private fixture error');
          if (missed && group === 'cli-mcp') return;
          return { actual: 'observed' };
        },
      }));
      const { exitCode, rows } = await runFirstReadGate(argv, { checks: () => checks });
      assert.deepEqual(ran.sort(), [...groups].sort());
      assert.equal(rows.length, checks.length);
      for (const [index, check] of checks.entries()) {
        const row = rows.find(({ id }) => id === check.id);
        assert.ok(row, check.id);
        for (const field of ['group', 'phase', 'required', 'timeoutMs', 'expected'] as const)
          assert.equal(row[field], check[field], check.id + ' ' + field);
        const { state, actual, reason } = row;
        if (fail && index === 0) {
          assert.equal(state, 'FAIL');
          assert.equal(actual, 'unexpected');
          assert.ok(reason);
        } else if (missed && check.group === 'cli-mcp') {
          assert.equal(state, 'BLOCKED');
          assert.equal(reason, 'observation-missing');
        } else if (fail && check.group === 'installation-rollback') {
          assert.equal(state, 'BLOCKED');
          assert.equal(reason, 'check-unavailable');
        } else {
          assert.equal(state, 'PASS');
          assert.equal(actual, 'observed');
        }
      }
      if (fail || missed) assert.ok(Number.isInteger(exitCode) && exitCode > 0);
      else assert.equal(exitCode, 0);
    });
  }
  await t.test('production reporter binds evidence to its branch', reporterContract);
  await t.test(
    'verified final installer observations remain independent of missing historical source',
    installerContract,
  );
  await t.test('required suite omissions need exact independent evidence', suiteContract);
  await t.test(
    'native preparation applicability requires complete separate observations',
    applicabilityContract,
  );
  await t.test(
    'suite preserves inapplicable omissions without resolving them',
    applicabilitySuiteContract,
  );
  await t.test(
    'documents metadata grants no official execution and missing source stays blocked',
    async (t) => {
      const tools = join(dir, 'tools');
      await fs.mkdir(tools);
      await fs.writeFile(join(tools, 'check.py'), 'raise AssertionError("metadata executed")\n');
      await fs.writeFile(
        inputs,
        JSON.stringify({
          ...fixture,
          documents: {
            directory: dir,
            change: 'fixture',
            repository: 'fixture',
            organization: 'fixture',
            branch: 'codex/fixture',
          },
        }),
      );
      const rm = fs.rm;
      let scratch: string | undefined;
      const cleanup = t.mock.method(
        fs,
        'rm',
        async (path: string, options: import('node:fs').RmOptions) => {
          if (!/\/foliome-g-[^/]+$/.test(path)) return rm(path, options);
          scratch = path;
          throw Object.assign(Error('private scratch location: ' + path), { code: 'EACCES' });
        },
      );
      t.after(async () => {
        if (scratch) await rm(scratch, { recursive: true, force: true });
      });
      const report = await runFirstReadGate(argv);
      assert.equal(cleanup.mock.callCount(), 1);
      const find = (id: string) => {
        const row = report.rows.find((row) => row.id === id);
        assert.ok(row, id);
        return row;
      };
      assert.equal(report.exitCode, 1);
      assert.deepEqual(new Set(report.rows.map(({ group }) => group)), new Set(groups));
      for (const id of ['change-target', 'public-prepare', 'public-target']) {
        assert.equal(find(id).state, 'BLOCKED');
        assert.equal(find(id).reason, 'official-runner-missing');
      }
      for (const id of ['5.7', '5.9', '5.10', '5.11', '5.12', '5.15', '5.16']) {
        assert.equal(find(id).state, 'BLOCKED');
        assert.equal(find(id).reason, 'installer-source-evidence-missing');
      }
      assert.deepEqual(
        find('5.9').observation?.subcases?.map(({ name, state, reason }) => [name, state, reason]),
        [
          ['preparation', 'BLOCKED', 'installer-source-evidence-missing'],
          ['final', 'BLOCKED', 'installer-source-evidence-missing'],
        ],
      );
      const cleanupRow = find('report-scratch-cleanup');
      assert.equal(cleanupRow.state, 'BLOCKED');
      assert.equal(cleanupRow.reason, 'report-scratch-cleanup-failed');
      assert.equal(cleanupRow.actual, undefined);
      assert.ok(scratch);
      assert.ok(!JSON.stringify(report).includes(scratch));
      assert.ok(report.rows.every(({ state }) => state !== 'FAIL'));
      assert.equal(find('5.13').reason, 'release-pair-unverified');
      assert.equal(find('native-pre-tag').reason, 'external-evidence-missing');
      assert.equal(find('target-publication').reason, 'future-phase');
      assert.ok(report.rows.every(({ id }) => !id.endsWith('-local')));
    },
  );
});

type Branch = { name: string; state: string; reason: string };
type Observed = { actual?: string; reason?: string; metadata: { subcases: Branch[] } };

const { observeInstallerSteps, nativeSuiteEvidence, testCase } =
  require('../first-read-gate.cjs') as {
    testCase(
      cwd: string,
      row: string[],
      env: NodeJS.ProcessEnv,
      signal: AbortSignal,
      extra?: NodeJS.ProcessEnv,
      timeout?: number,
      selected?: string,
    ): Promise<Observed>;
    observeInstallerSteps(
      id: string,
      commits: Record<string, string>,
      trees: Record<string, { files: Map<string, { blob: string }> }>,
      verifier: string,
      runFinal: () => Promise<Observed>,
    ): Promise<Observed>;
    nativeSuiteEvidence(
      role: string,
      commits: Record<string, string>,
      archives: Record<string, object>,
      rows: object[],
    ): Map<string, { row?: string; reason?: string; verifierSha: string; artifactSha: string }>;
  };
const { environment } = require('../first-read-process.cjs') as {
  environment(home: string): NodeJS.ProcessEnv;
};

async function installerContract(t: import('node:test').TestContext) {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'first-read-steps-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const checkSet = 'scripts/checks/check-set.cjs';
  await fs.mkdir(join(dir, 'test/stand'), { recursive: true });
  await fs.mkdir(join(dir, 'scripts/checks'), { recursive: true });
  for (const path of [checkSet, 'package-lock.json'])
    await fs.copyFile(join(__dirname, '../../..', path), join(dir, path));
  const file = 'test/stand/steps.test.ts';
  await fs.writeFile(
    join(dir, file),
    `
    const { test } = require('node:test');
    test('selected', async (t) => {
      await t.test('preparation', () => { throw Error('unverified step ran'); });
      await t.test('final', (t) => t.diagnostic('checkpoint=verified-installation-fixture'));
    });
  `,
  );
  const commits = { baselineBase: '1'.repeat(40), prepare: '2'.repeat(40), target: '3'.repeat(40) };
  const tree = (blob: string) => ({ files: new Map([['base/install-production.js', { blob }]]) });
  const trees = { baselineBase: tree('a'), prepare: tree('b'), target: tree('c') };
  const result = await observeInstallerSteps('5.9', commits, trees, 'prepare', () =>
    testCase(
      dir,
      ['5.9', 'installation-rollback', file, 'selected'],
      environment(dir),
      t.signal,
      {},
      30_000,
      'final',
    ),
  );
  assert.equal(result.actual, undefined);
  assert.equal(result.reason, 'installer-source-blob-mismatch');
  assert.deepEqual(
    result.metadata.subcases.map(({ name, state, reason }) => [name, state, reason]),
    [
      ['preparation', 'BLOCKED', 'installer-source-blob-mismatch'],
      ['final', 'PASS', 'test-completed'],
    ],
  );
  const unavailable = await observeInstallerSteps('5.9', commits, trees, 'target', async () =>
    assert.fail('mismatched second step must not run'),
  );
  assert.deepEqual(
    unavailable.metadata.subcases.map(({ state }) => state),
    ['BLOCKED', 'BLOCKED'],
  );
}

async function reporterContract(t: import('node:test').TestContext) {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'first-read-events-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = 'test/stand/observation.test.ts';
  const checkSet = 'scripts/checks/check-set.cjs';
  const fixtureRoot = join(__dirname, '../../..');
  for (const directory of ['test/stand', 'scripts/checks'])
    await fs.mkdir(join(dir, directory), { recursive: true });
  for (const path of [checkSet, 'package-lock.json'])
    await fs.copyFile(join(fixtureRoot, path), join(dir, path));

  const row = ['6.11', 'browser-policy', file, 'selected'];
  const event = "t.diagnostic('checkpoint=specified-browser-navigation-failure');";
  const complete = `await t.test('navigation deadline', (t) => { ${event} ${event} });`;
  const absent = "await t.test('HTTP 503', () => {});";
  const fixtureError =
    "await t.test('TLS handshake error', () => { throw Error('private fixture detail'); });";
  const productFailure =
    "await t.test('TLS handshake error', () => assert.strictEqual('private actual', 'expected'));";
  const unavailableVersion =
    "await t.test('TLS handshake error', () => assert.fail('BLOCKED: archived codex version unavailable'));";
  const mismatchVersion =
    "await t.test('TLS handshake error', () => assert.fail('archived codex version mismatch'));";
  const tls = `await t.test('TLS handshake error', (t) => { ${event} });`;
  const http = `await t.test('HTTP 503', (t) => { ${event} });`;
  for (const [body, branch, expectedState, reason] of [
    [complete + absent + tls, 'HTTP 503', 'BLOCKED', 'checkpoint-missing'],
    [complete + tls, 'HTTP 503', 'BLOCKED', 'subcase-not-executed'],
    [complete + http + fixtureError, 'TLS handshake error', 'BLOCKED', 'fixture-execution-error'],
    [
      complete + http + unavailableVersion,
      'TLS handshake error',
      'BLOCKED',
      'archived-codex-version-unavailable',
    ],
    [
      complete + http + mismatchVersion,
      'TLS handshake error',
      'FAIL',
      'archived-codex-version-mismatch',
    ],
    [complete + http + productFailure, 'TLS handshake error', 'FAIL', 'assertion-mismatch'],
    [complete + http + tls, 'TLS handshake error', 'PASS', 'test-completed'],
  ] as const) {
    await fs.writeFile(
      join(dir, file),
      `
      const { test } = require('node:test');
      const assert = require('node:assert/strict');
      test('unrelated', () => { throw Error('unrelated test ran'); });
      test('selected', async (t) => { ${body} });
    `,
    );
    const result = await testCase(dir, row, environment(dir), t.signal);
    assert.deepEqual(
      result.metadata.subcases.find(({ name }) => name === branch),
      {
        ...result.metadata.subcases.find(({ name }) => name === branch),
        state: expectedState,
        reason,
      },
    );
    assert.equal(
      result.actual,
      expectedState === 'FAIL'
        ? 'test-failed'
        : expectedState === 'PASS'
          ? 'test-observed'
          : undefined,
    );
    assert.ok(!JSON.stringify(result).includes('private'));
  }
  const findings = ['output-wrapper-mismatch', 'response-mismatch'] as const;
  for (const [label, error, fixtureReason] of [
    ['interruption', 'BLOCKED: archived CLI was interrupted', 'fixture-unavailable'],
    ['cleanup', 'private cleanup detail', 'fixture-execution-error'],
  ] as const) {
    for (const finding of [...findings, undefined]) {
      await t.test(label + ' with ' + (finding ?? 'fixture failure only'), async () => {
        await fs.writeFile(
          join(dir, file),
          `
          const { test } = require('node:test');
          test('selected', async (t) => {
            await t.test('declarations in tools', (t) => {
              ${finding ? `t.diagnostic('checkpoint=archive-cli-${finding}');` : ''}
              t.diagnostic('checkpoint=archive-cli-response-mismatch private request detail');
              throw Error(${JSON.stringify(error)});
            });
            await t.test('fixture cleanup', () => { throw Error('private cleanup report'); });
          });
        `,
        );
        const result = await testCase(
          dir,
          ['6.3', 'cli-mcp', file, 'selected'],
          environment(dir),
          t.signal,
        );
        const branch = result.metadata.subcases.find(
          ({ name }) => name === 'declarations in tools',
        );
        const reason = finding ? 'archived-cli-' + finding : fixtureReason;
        assert.equal(branch?.state, finding ? 'FAIL' : 'BLOCKED');
        assert.equal(branch.reason, reason);
        assert.equal(result.actual, finding ? 'test-failed' : undefined);
        assert.equal(result.reason, reason);
        assert.ok(!JSON.stringify(result).includes('private'));
      });
    }
  }

  await fs.writeFile(
    join(dir, file),
    `
    const { test } = require('node:test');
    test('selected', async (t) => {
      await t.test('navigation deadline', (t) => {
        ${findings.map((finding) => `t.diagnostic('checkpoint=archive-cli-${finding}');`).join('\n')}
        throw Error('private browser fixture detail');
      });
    });
  `,
  );
  const unrelated = await testCase(dir, row, environment(dir), t.signal);
  const navigation = unrelated.metadata.subcases.find(({ name }) => name === 'navigation deadline');
  assert.equal(navigation?.state, 'BLOCKED');
  assert.equal(navigation.reason, 'fixture-execution-error');
  assert.ok(!JSON.stringify(unrelated).includes('private'));

  await fs.writeFile(
    join(dir, file),
    `
    const { test } = require('node:test');
    test('selected', async (t) => {
      await t.test('final normal', (t) => {
        t.diagnostic('checkpoint=verified-installation-fixture');
        t.diagnostic('checkpoint=rollback-exact-repeat-preserved-base-and-data');
      });
    });
  `,
  );
  const rollback = await testCase(
    dir,
    ['5.13', 'installation-rollback', file, 'selected'],
    environment(dir),
    t.signal,
  );
  const repeat = rollback.metadata.subcases.find(({ name }) => name === 'final normal');
  assert.equal(repeat?.state, 'BLOCKED');
  assert.equal(repeat?.reason, 'rollback-migration-observation-missing');
}

async function suiteContract(t: import('node:test').TestContext) {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'first-read-suite-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = 'test/stand/observation.test.ts';
  const checkSet = 'scripts/checks/check-set.cjs';
  for (const directory of ['test/stand', 'scripts/checks'])
    await fs.mkdir(join(dir, directory), { recursive: true });
  for (const path of [checkSet, 'package-lock.json'])
    await fs.copyFile(join(__dirname, '../../..', path), join(dir, path));
  await fs.writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      scripts: { 'test:stand': `node --require ./${checkSet} --test --test-concurrency=1 ${file}` },
    }),
  );
  const { runSuite } = require('../first-read-gate.cjs') as {
    runSuite(
      cwd: string,
      script: string,
      env: NodeJS.ProcessEnv,
      signal: AbortSignal,
      evidence?: Map<string, { row: string }>,
    ): Promise<{
      actual?: string;
      reason?: string;
      metadata: { resolved: unknown[]; omitted: unknown[] };
    }>;
  };
  const omitted = "await t.test('native branch', { skip: true }, () => {});";
  const todo = "await t.test('native branch', { todo: true }, () => {});";
  for (const [body, key, expected, resolved] of [
    ['', 'native branch', 'completed', 0],
    [omitted, 'other branch', 'required-test-skipped', 0],
    [omitted, 'native branch', 'completed', 1],
    [omitted + omitted, 'native branch', 'required-test-skipped', 0],
    [
      "await t.test('native branch', () => {});" + omitted,
      'native branch',
      'required-test-skipped',
      0,
    ],
    [todo, 'native branch', 'required-test-todo', 0],
  ] as const)
    await t.test(`${body} / ${key}`, async () => {
      await fs.writeFile(
        join(dir, file),
        `
      const { test } = require('node:test');
      test('root', async (t) => {
        await t.test('independent branch', () => {});
        ${body}
      });
    `,
      );
      const exact = new Map([[JSON.stringify([file, 'root', key, 1]), { row: 'native' }]]);
      const result = await runSuite(dir, 'test:stand', environment(dir), t.signal, exact);
      assert.equal(result.actual ?? result.reason, expected);
      assert.equal(result.metadata.omitted.length, body === omitted + omitted ? 2 : body ? 1 : 0);
      assert.equal(result.metadata.resolved.length, resolved);
    });

  const commits = { prepare: '1'.repeat(40), target: '2'.repeat(40), baselineApp: '3'.repeat(40) };
  const name = 'stock legacy Code Mode without host';
  const legacyFile = 'test/stand/worker-controlled-read.test.ts';
  const root = 'reproduces the original hostless code mode failure';
  const legacyKey = JSON.stringify([legacyFile, root, name, 1]);
  const archiveSha256 = 'a'.repeat(64);
  const archives = {
    prepare: {
      observation: {
        actual: 'artifact-bytes-verified',
        metadata: { codexArchive: { sha256: 'c'.repeat(64) } },
      },
    },
    baselineApp: {
      observation: {
        actual: 'artifact-bytes-verified',
        metadata: { codexArchive: { sha256: archiveSha256 } },
      },
    },
  };
  const binarySha256 = 'b'.repeat(64);
  const nativePass = {
    id: '6.4',
    state: 'PASS',
    file: legacyFile,
    test: root,
    verifierSha: commits.target,
    artifactSha: commits.baselineApp,
    observation: {
      subcases: [
        {
          name,
          state: 'PASS',
          count: 1,
          runtime: [{ sha: commits.baselineApp, binarySha256 }],
        },
      ],
    },
  };
  const prepareExpected = { verifierSha: commits.prepare, artifactSha: commits.prepare };
  const preparePass = {
    ...nativePass,
    id: 'prepare-worker-legacy',
    verifierSha: commits.prepare,
    artifactSha: commits.prepare,
    observation: {
      subcases: [
        { name, state: 'PASS', count: 1, runtime: [{ sha: commits.prepare, binarySha256 }] },
      ],
    },
  };
  await t.test('prepare exact legacy evidence', () => {
    assert.deepEqual(
      nativeSuiteEvidence('prepare', commits, archives, [preparePass]).get(legacyKey),
      {
        ...prepareExpected,
        row: 'prepare-worker-legacy',
        archiveSha256: 'c'.repeat(64),
        binarySha256,
      },
    );
  });
  for (const [label, row] of [
    ['target row', nativePass],
    ['foreign verifier', { ...preparePass, verifierSha: commits.target }],
    ['foreign artifact', { ...preparePass, artifactSha: commits.baselineApp }],
    ['foreign runtime', { ...preparePass, observation: nativePass.observation }],
  ] as const)
    await t.test(label, () => {
      assert.deepEqual(nativeSuiteEvidence('prepare', commits, archives, [row]).get(legacyKey), {
        ...prepareExpected,
        reason: 'native-test-evidence-missing',
      });
    });
  await t.test('unverified prepare archive', () => {
    const wrongArchive = { ...archives, prepare: { observation: { actual: 'unverified' } } };
    assert.deepEqual(
      nativeSuiteEvidence('prepare', commits, wrongArchive, [preparePass]).get(legacyKey),
      {
        ...prepareExpected,
        reason: 'native-test-evidence-missing',
      },
    );
  });
  await t.test('historical target evidence', () => {
    assert.deepEqual(
      nativeSuiteEvidence('target', commits, archives, [nativePass]).get(legacyKey),
      {
        verifierSha: commits.target,
        artifactSha: commits.baselineApp,
        row: '6.4',
        archiveSha256,
        binarySha256,
      },
    );
  });
}

type Applicability = {
  reason: string;
  prepareVerifierSha: string;
  legacyRow: string;
  separatelyObservedRow: string;
  verifierSha: string;
  artifactSha: string;
};

function applicabilityFixture() {
  const cases = require('../first-read-cases.cjs') as string[][];
  const { expectedEvents } = require('../first-read-expectations.ts') as {
    expectedEvents(id: string): {
      subcases: {
        name: string;
        events: { kind: string; value?: string; shape?: string; code?: number }[];
      }[];
    };
  };
  const commits = { prepare: '1'.repeat(40), target: '2'.repeat(40), baselineApp: '3'.repeat(40) };
  const archives = Object.fromEntries(
    Object.entries(commits).map(([role, sha], i) => [
      role,
      {
        observation: {
          actual: 'artifact-bytes-verified',
          metadata: { codexArchive: { sha256: String(i + 4).repeat(64) } },
        },
        sha,
      },
    ]),
  );
  const files = [
    'test/stand/worker-controlled-read.test.ts',
    'test/attacks/worker-tool-boundary.test.ts',
    'test/support/fixture.ts',
    'scripts/checks/first-read-events.cjs',
    'scripts/checks/first-read-expectations.ts',
    'scripts/checks/check-set.cjs',
  ];
  const tree = () => ({
    files: new Map(
      files.map((file, i) => [file, { mode: '100644', blob: String(i + 1).repeat(40) }]),
    ),
  });
  const trees = { prepare: tree(), target: tree() };
  const row = (id: string, verifierSha: string, artifactSha: string) => {
    const [, , file, test] = cases.find(([caseId]) => caseId === id)!;
    const branch = (
      name: string,
      events: ReturnType<typeof expectedEvents>['subcases'][number]['events'],
    ) => {
      const runtime = events
        .filter(({ kind }) => kind === 'runtime')
        .map(({ shape }) => ({
          shape,
          sha: artifactSha,
          workerSha256: 'a'.repeat(64),
          binarySha256: 'b'.repeat(64),
          argvSha256: 'c'.repeat(64),
          cwdMode: '700',
          argvCount: shape === 'tools' ? 29 : 27,
        }));
      return {
        name,
        count: 1,
        state: 'PASS',
        reason: 'test-completed',
        checkpoints: events.filter(({ kind }) => kind === 'checkpoint').map(({ value }) => value),
        runtime,
        exits: events
          .filter(({ kind }) => kind === 'exit')
          .map(({ shape, code }) => ({ shape, code })),
        catalogs: events.some(({ kind }) => kind === 'catalog')
          ? [{ version: '1.2.3', mode: 'tools', useResponsesLite: false, sha256: 'd'.repeat(64) }]
          : [],
        outputs: events
          .filter(({ kind }) => kind === 'output')
          .map(({ shape }) => ({
            shape,
            type: 'function_call_output',
            count: 3,
            searchReceipts: 1,
          })),
        binaries: {},
      };
    };
    return {
      id,
      state: 'PASS',
      actual: 'test-observed',
      file,
      test,
      verifierSha,
      artifactSha,
      observation: {
        root: branch(test, []),
        subcases: expectedEvents(id).subcases.map(({ name, events }) => branch(name, events)),
      },
    };
  };
  const rows = [
    { ...row('6.4', commits.prepare, commits.prepare), id: 'prepare-worker-legacy' },
    row('6.3', commits.target, commits.target),
    row('6.4', commits.target, commits.baselineApp),
    row('6.7', commits.target, commits.target),
  ];
  return { commits, archives, trees, rows, cases, expectedEvents };
}

async function applicabilityContract(t: import('node:test').TestContext) {
  const { nativePreparationApplicability } = require('../first-read-gate.cjs') as {
    nativePreparationApplicability: (
      commits: object,
      archives: object,
      rows: object[],
      trees: object,
      pairVerified: boolean,
    ) => Map<string, Applicability>;
  };
  assert.equal(
    typeof nativePreparationApplicability,
    'function',
    'missing nativePreparationApplicability export',
  );
  const f = applicabilityFixture();
  const classify = () =>
    nativePreparationApplicability(f.commits, f.archives, f.rows, f.trees, true);
  const expected = new Map<string, Applicability>();
  for (const id of ['6.3', '6.7']) {
    const [, , file, root] = f.cases.find(([caseId]) => caseId === id)!;
    for (const { name } of f
      .expectedEvents(id)
      .subcases.filter(({ events }) => events.some(({ kind }) => kind === 'runtime'))) {
      expected.set(JSON.stringify([file, root, name, 1]), {
        reason: 'native-test-outside-prepare-scope',
        prepareVerifierSha: f.commits.prepare,
        legacyRow: 'prepare-worker-legacy',
        separatelyObservedRow: id,
        verifierSha: f.commits.target,
        artifactSha: f.commits.target,
      });
    }
  }
  assert.deepEqual(classify(), expected);
  const ordinary = f
    .expectedEvents('6.7')
    .subcases.find(({ events }) => !events.some(({ kind }) => kind === 'runtime'))!;
  const [, , file, root] = f.cases.find(([id]) => id === '6.7')!;
  assert.equal(classify().has(JSON.stringify([file, root, ordinary.name, 1])), false);

  const mutations: [string, (fixture: ReturnType<typeof applicabilityFixture>) => void][] = [
    [
      'same candidate SHA',
      (x) => {
        x.commits.target = x.commits.prepare;
      },
    ],
    [
      'duplicate legacy row',
      (x) => {
        x.rows.push(structuredClone(x.rows[0]));
      },
    ],
    [
      'legacy wrong artifact',
      (x) => {
        x.rows[0].artifactSha = x.commits.target;
      },
    ],
    [
      'legacy missing checkpoint',
      (x) => {
        x.rows[0].observation.subcases[0].checkpoints.pop();
      },
    ],
    [
      'duplicate separate row',
      (x) => {
        x.rows.push(structuredClone(x.rows[1]));
      },
    ],
    [
      'separate wrong verifier',
      (x) => {
        x.rows[1].verifierSha = x.commits.prepare;
      },
    ],
    [
      'separate wrong artifact',
      (x) => {
        x.rows[2].artifactSha = x.commits.target;
      },
    ],
    [
      'separate missing row',
      (x) => {
        x.rows.splice(3, 1);
      },
    ],
    [
      'separate BLOCKED',
      (x) => {
        x.rows[1].state = 'BLOCKED';
      },
    ],
    [
      'separate wrong file',
      (x) => {
        x.rows[1].file = 'test/stand/other.test.ts';
      },
    ],
    [
      'separate wrong root',
      (x) => {
        x.rows[1].test = 'other root';
      },
    ],
    [
      'separate wrong subcase',
      (x) => {
        x.rows[1].observation.subcases[0].name = 'other subcase';
      },
    ],
    [
      'separate missing event',
      (x) => {
        x.rows[1].observation.subcases[0].checkpoints.pop();
      },
    ],
    [
      'separate duplicate subcase',
      (x) => {
        x.rows[1].observation.subcases[0].count = 2;
      },
    ],
    [
      'runtime wrong SHA',
      (x) => {
        x.rows[1].observation.subcases[0].runtime[0].sha = x.commits.prepare;
      },
    ],
    [
      'runtime missing binary hash',
      (x) => {
        x.rows[1].observation.subcases[0].runtime[0].binarySha256 = '';
      },
    ],
    [
      'wrong runtime exit',
      (x) => {
        x.rows[1].observation.subcases[0].exits[0].code = 1;
      },
    ],
    [
      'archive not verified',
      (x) => {
        x.archives.target.observation.actual = 'unverified';
      },
    ],
    [
      'archive missing hash',
      (x) => {
        x.archives.target.observation.metadata.codexArchive.sha256 = '';
      },
    ],
    [
      'changed test root',
      (x) => {
        x.trees.target.files.get('test/stand/worker-controlled-read.test.ts')!.blob = 'f'.repeat(
          40,
        );
      },
    ],
    [
      'changed support file mode',
      (x) => {
        x.trees.target.files.get('test/support/fixture.ts')!.mode = '100755';
      },
    ],
    [
      'missing expectations wrapper',
      (x) => {
        x.trees.target.files.delete('scripts/checks/first-read-expectations.ts');
      },
    ],
  ];
  for (const [label, mutate] of mutations)
    await t.test(label, () => {
      const x = applicabilityFixture();
      mutate(x);
      assert.equal(
        nativePreparationApplicability(x.commits, x.archives, x.rows, x.trees, true).size,
        0,
      );
    });
  assert.equal(
    nativePreparationApplicability(f.commits, f.archives, f.rows, f.trees, false).size,
    0,
  );
}

async function applicabilitySuiteContract(t: import('node:test').TestContext) {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'first-read-applicability-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = 'test/stand/observation.test.ts';
  const checkSet = 'scripts/checks/check-set.cjs';
  for (const directory of ['test/stand', 'scripts/checks'])
    await fs.mkdir(join(dir, directory), { recursive: true });
  for (const path of [checkSet, 'package-lock.json'])
    await fs.copyFile(join(__dirname, '../../..', path), join(dir, path));
  await fs.writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      scripts: { 'test:stand': `node --require ./${checkSet} --test --test-concurrency=1 ${file}` },
    }),
  );
  const { runSuite } = require('../first-read-gate.cjs') as {
    runSuite(
      cwd: string,
      script: string,
      env: NodeJS.ProcessEnv,
      signal: AbortSignal,
      evidence?: Map<string, unknown>,
      applicability?: Map<string, Applicability>,
    ): Promise<{
      actual?: string;
      reason?: string;
      metadata: { omitted: object[]; resolved: object[]; inapplicable: object[]; passed: number };
    }>;
  };
  const record = {
    reason: 'native-test-outside-prepare-scope',
    prepareVerifierSha: '1'.repeat(40),
    legacyRow: 'prepare-worker-legacy',
    separatelyObservedRow: '6.3',
    verifierSha: '2'.repeat(40),
    artifactSha: '2'.repeat(40),
  };
  const key = (f: string, root: string, name: string, nesting: number) =>
    JSON.stringify([f, root, name, nesting]);
  for (const [label, body, mapKey, expected, count] of [
    [
      'exact skip',
      "await t.test('native branch', { skip: true }, () => {});",
      key(file, 'root', 'native branch', 1),
      'completed',
      1,
    ],
    [
      'wrong file',
      "await t.test('native branch', { skip: true }, () => {});",
      key('test/stand/other.test.ts', 'root', 'native branch', 1),
      'required-test-skipped',
      0,
    ],
    [
      'wrong root',
      "await t.test('native branch', { skip: true }, () => {});",
      key(file, 'other', 'native branch', 1),
      'required-test-skipped',
      0,
    ],
    [
      'wrong name',
      "await t.test('native branch', { skip: true }, () => {});",
      key(file, 'root', 'other', 1),
      'required-test-skipped',
      0,
    ],
    [
      'wrong nesting',
      "await t.test('native branch', { skip: true }, () => {});",
      key(file, 'root', 'native branch', 2),
      'required-test-skipped',
      0,
    ],
    [
      'todo',
      "await t.test('native branch', { todo: true }, () => {});",
      key(file, 'root', 'native branch', 1),
      'required-test-todo',
      0,
    ],
    [
      'duplicate skip',
      "await t.test('native branch', { skip: true }, () => {}); await t.test('native branch', { skip: true }, () => {});",
      key(file, 'root', 'native branch', 1),
      'required-test-skipped',
      0,
    ],
    [
      'pass and skip',
      "await t.test('native branch', () => {}); await t.test('native branch', { skip: true }, () => {});",
      key(file, 'root', 'native branch', 1),
      'required-test-skipped',
      0,
    ],
    [
      'another skip',
      "await t.test('native branch', { skip: true }, () => {}); await t.test('ordinary', { skip: true }, () => {});",
      key(file, 'root', 'native branch', 1),
      'required-test-skipped',
      1,
    ],
  ] as const)
    await t.test(label, async () => {
      await fs.writeFile(
        join(dir, file),
        `const { test } = require('node:test'); test('root', async (t) => { await t.test('ordinary pass', () => {}); ${body} });`,
      );
      const result = await runSuite(
        dir,
        'test:stand',
        environment(dir),
        t.signal,
        new Map(),
        new Map([[mapKey, record]]),
      );
      assert.equal(
        result.metadata.omitted.length,
        label === 'duplicate skip' || label === 'another skip' ? 2 : 1,
      );
      assert.equal(result.actual ?? result.reason, expected);
      assert.equal(result.metadata.inapplicable?.length ?? 0, count);
      assert.equal(result.metadata.resolved.length, 0);
      assert.equal(result.metadata.passed, label === 'pass and skip' ? 3 : 2);
      if (count)
        assert.deepEqual(result.metadata.inapplicable[0], {
          ...result.metadata.omitted[0],
          ...record,
        });
    });
}
