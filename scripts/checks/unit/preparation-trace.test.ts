const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');
const { createTechnicalLog } =
  require('../../../core/adapters/technical-log.ts') as typeof import('../../../core/adapters/technical-log.ts');

type Context = import('node:test').TestContext;
type Event = Parameters<ReturnType<typeof createTechnicalLog>['write']>[0];
const time = new Date('2026-01-02T12:00:00.000Z');
const sessionId = 'synthetic-trace';
const marker = 'synthetic-raw-🧪';

async function fixture(t: Context) {
  const parent = await fs.mkdtemp(join(tmpdir(), 'foliome-preparation-trace-'));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const directory = join(parent, 'log');
  const log = createTechnicalLog({
    directory,
    now: () => time,
    onUnavailable: (code) => assert.fail(code),
  });
  log.beginSession(sessionId);
  log.setLevel('debug');
  return {
    write: (event: unknown) => log.write(event as Event),
    async read() {
      await log.drain();
      const names = await fs.readdir(directory);
      assert.equal(names.length, 1);
      const bytes = await fs.readFile(join(directory, names[0]), 'utf8');
      assert.ok(!bytes.includes(marker));
      return bytes
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as unknown);
    },
  };
}

const stage = (operation: string, outcome: string, reason?: string) => ({
  level: 'debug',
  code: 'preparation-trace',
  operation,
  outcome,
  ...(reason === undefined ? {} : { reason }),
});
const unfinished = (reason: string, attempted: number, denied: number) => ({
  ...stage('worker-exit', 'failed', reason),
  level: 'error',
  exitCode: 0,
  attempted,
  denied,
  delivered: 0,
});

test('reports only fixed stages codes and counters for unfinished reads', async (t) => {
  await t.test('rejects raw fields and unknown stage or reason', async (t) => {
    const log = await fixture(t);
    const safe = stage('readText', 'refused', 'stale');
    log.write(safe);
    const withGetter = Object.defineProperty({ ...safe }, 'request', {
      get: () => assert.fail('diagnostics must not read raw fields'),
    });
    for (const invalid of [
      null,
      { ...safe, operation: marker },
      { ...safe, reason: marker },
      { ...safe, request: { body: marker } },
      { ...safe, stdout: marker, stderr: marker },
      { ...safe, content: marker },
      { ...safe, [Symbol('raw')]: marker },
      withGetter,
    ]) {
      assert.throws(() => log.write(invalid), { message: 'invalid technical log record' });
    }
    assert.deepEqual(await log.read(), [{ at: time.toISOString(), sessionId, ...safe }]);
  });

  await t.test('distinguishes observed read stages from an unsuccessful send', async (t) => {
    const log = await fixture(t);
    const stages = [
      stage('boundary-observation', 'ok'),
      stage('worker-launch', 'ok'),
      stage('channel-open', 'ok'),
      stage('channel-discovery', 'ok'),
      stage('readText', 'start'),
      stage('read-verdict', 'ok'),
      stage('read-effect', 'ok'),
      stage('read-outcome', 'ok'),
      stage('read-snapshot', 'ok'),
      stage('read-send', 'failed', 'unavailable'),
      stage('session-revoke', 'closed'),
    ];
    for (const row of stages) log.write(row);
    assert.deepEqual(
      await log.read(),
      stages.map((row) => ({ at: time.toISOString(), sessionId, ...row })),
    );
  });

  for (const [label, row] of [
    ['no attempted calls', unfinished('exit-before-call', 0, 0)],
    ['only denied calls', unfinished('exit-only-denied', 2, 2)],
    ['requested but not delivered', unfinished('exit-before-read', 3, 0)],
  ] as const) {
    await t.test(label, async (t) => {
      const log = await fixture(t);
      log.write(row);
      assert.deepEqual(await log.read(), [{ at: time.toISOString(), sessionId, ...row }]);
    });
  }

  await t.test('rejects invalid counts or an inconsistent exit reason', async (t) => {
    const log = await fixture(t);
    const row = unfinished('exit-before-read', 3, 0);
    for (const invalid of [
      { ...row, attempted: -1 },
      { ...row, attempted: 1.5 },
      { ...row, attempted: Number.MAX_SAFE_INTEGER + 1 },
      { ...row, attempted: marker },
      { ...row, denied: 4 },
      { ...row, delivered: 1 },
      { ...row, reason: 'exit-before-call' },
      { ...row, reason: 'exit-only-denied' },
    ]) {
      assert.throws(() => log.write(invalid), { message: 'invalid technical log record' });
    }
  });
});
