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
  await t.test('required suite omissions need exact independent evidence', suiteContract);
  await t.test(
    'documents metadata grants no official execution and missing source stays blocked',
    async () => {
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
      const report = await runFirstReadGate(argv);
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
      assert.equal(find('5.13').reason, 'release-pair-unverified');
      assert.equal(find('native-pre-tag').reason, 'external-evidence-missing');
      assert.equal(find('target-publication').reason, 'future-phase');
      assert.ok(report.rows.every(({ id }) => !id.endsWith('-local')));
    },
  );
});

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

  type Branch = { name: string; state: string; reason: string };
  type Observed = {
    actual?: string;
    reason?: string;
    metadata: { subcases: Branch[] };
  };
  const entrypoint = join(__dirname, '../first-read-gate.cjs');
  const { testCase } = require(entrypoint) as {
    testCase(
      cwd: string,
      row: string[],
      env: NodeJS.ProcessEnv,
      signal: AbortSignal,
    ): Promise<Observed>;
  };
  const { environment } = require('../first-read-process.cjs') as {
    environment(home: string): NodeJS.ProcessEnv;
  };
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
    ): Promise<{ actual?: string; reason?: string; metadata: { resolved: unknown[] } }>;
  };
  const { environment } = require('../first-read-process.cjs') as {
    environment(home: string): NodeJS.ProcessEnv;
  };
  const omitted = "await t.test('native branch', { skip: true }, () => {});";
  const todo = "await t.test('native branch', { todo: true }, () => {});";
  for (const [body, key, expected, resolved] of [
    ['', 'native branch', 'completed', 0],
    [omitted, 'other branch', 'required-test-skipped', 0],
    [omitted, 'native branch', 'completed', 1],
    [omitted + omitted, 'native branch', 'required-test-skipped', 1],
    [todo, 'native branch', 'required-test-todo', 0],
  ] as const) {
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
    assert.equal(result.metadata.resolved.length, resolved);
  }
}
