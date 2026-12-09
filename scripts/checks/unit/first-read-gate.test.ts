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
  ports: { checks: () => Check[] },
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
          assert.ok(reason);
        } else {
          assert.equal(state, 'PASS');
          assert.equal(actual, 'observed');
        }
      }
      if (fail || missed) assert.ok(Number.isInteger(exitCode) && exitCode > 0);
      else assert.equal(exitCode, 0);
    });
  }
});
