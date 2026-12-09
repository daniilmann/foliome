import type { ResponseControl } from '../../../core/adapters/channel/admission.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const { DatabaseSync }: typeof import('node:sqlite') = require('node:sqlite');
const { createPreparationRuntime } =
  require('../../../core/main.ts') as typeof import('../../../core/main.ts');
const { createActionProtocol } =
  require('../../../core/adapters/store/action-protocol.ts') as typeof import('../../../core/adapters/store/action-protocol.ts');
const { createTextSnapshotStore } =
  require('../../../core/adapters/store/text-snapshot-store.ts') as typeof import('../../../core/adapters/store/text-snapshot-store.ts');

const candidate = {
  nodeNumber: 1,
  identity: 'node',
  descriptor: 'heading',
  visible: true,
  enabled: true,
  sourceFrame: true,
  secretField: false,
  prohibited: null,
  text: 'Overview heading',
};
type Reply = {
  result: { content: { text: string }[]; isError?: boolean };
  error?: { code: number };
};

async function fixture(t: import('node:test').TestContext) {
  type Ports = Parameters<typeof createPreparationRuntime>[0];
  const db = new DatabaseSync(':memory:');
  const now = () => 1;
  let generation = 1;
  let running = true;
  let failFilter = false;
  const observeRead = t.mock.fn<NonNullable<Ports['observeRead']>>();
  const protocolUnavailable = t.mock.fn();
  const readObservedTarget = t.mock.fn(async () => ({ ok: true as const, text: candidate.text }));
  const protocol = createActionProtocol(db, now);
  const runtime = createPreparationRuntime(
    {
      protocol,
      store: createTextSnapshotStore(db, now),
      now,
      sleep: async () => {},
      executorRunning: () => running,
      channelGeneration: () => generation,
      protocolUnavailable,
      observeRead,
      browser: {
        openSource: async () => {},
        closeSource: async () => {},
        loginObservations: () => ({ manualInputSeen: true, hasKnownSecret: false }),
        finishLoginObservation: async () => 'finished',
        observeTargets: async (snapshotNumber) => ({ snapshotNumber, candidates: [candidate] }),
        readObservedTarget,
        async collectFrame(number, report, filterFailed) {
          if (failFilter) {
            filterFailed?.();
            throw new Error('synthetic internal details');
          }
          const frame = {
            facts: {
              snapshot: number,
              page: { url: 'https://cabinet.invalid/', title: 'Overview' },
              frames: [{ index: 0, host: 'cabinet.invalid', foreign: false, unavailable: false }],
              nodes: [{ n: 1, frame: 0, role: 'heading', text: candidate.text, visible: true }],
              secrets: [],
            },
            binding: { snapshotNumber: number, candidates: [candidate] },
            plan: null,
            revision: 1,
            animationIds: [],
            viewportStable: true,
            maskAnimationActive: false,
            viewport: { x: 0, y: 0, width: 10, height: 10 },
            participatingWorlds: [],
          };
          report?.(frame);
          return frame;
        },
        capturePng: async () => assert.fail('null plan must prevent a screenshot'),
      },
    },
    { sessionId: 'session', sourceId: 'source', accessId: 'access', instruction: 'fixture' },
  );
  t.after(async () => {
    await runtime.shutdown();
    db.close();
  });
  async function connect() {
    const handle = runtime.createHandler();
    await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'fixture', version: '1' },
      },
    });
    await handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return async (name: string, args = {}, control?: ResponseControl) =>
      (await handle(
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
        control,
      )) as Reply;
  }
  async function open() {
    assert.equal(await runtime.confirmLogin(await runtime.open()), 'confirmed');
  }
  function nextGeneration() {
    generation++;
  }
  return {
    runtime,
    db,
    protocol,
    open,
    connect,
    observeRead,
    protocolUnavailable,
    readObservedTarget,
    nextGeneration,
    failFilter: () => (failFilter = true),
    pauseAdmission: () => (running = false),
  };
}
function reference(reply: Reply, index = 0) {
  return { snapshotNumber: JSON.parse(reply.result.content[index].text).snapshot, nodeNumber: 1 };
}
function refusal(reply: Reply, reason: string) {
  assert.deepEqual(reply.result, { isError: true, content: [{ type: 'text', text: reason }] });
}

test('activates only a current locally written snapshot and preserves the direct port', async (t) => {
  const f = await fixture(t);
  await f.open();
  const call = await f.connect();
  const peer = await f.connect();
  const abandoned: ResponseControl = {};
  const lost = reference(await call('snapshot', {}, abandoned));
  refusal(await peer('readText', lost), 'stale');
  abandoned.onWrite!('unobserved');
  const delayed: ResponseControl = {};
  const superseded = reference(await call('snapshot', {}, delayed));
  const delivered: ResponseControl = {};
  const current = reference(await call('snapshot', {}, delivered));
  delivered.onWrite!('sent');
  delayed.onWrite!('sent');
  refusal(await peer('readText', lost), 'stale');
  refusal(await peer('readText', superseded), 'stale');
  assert.equal((await peer('readText', current)).result.content[0].text, candidate.text);
  const previousGeneration: ResponseControl = {};
  const old = reference(await call('snapshot', {}, previousGeneration));
  await f.runtime.closeSource();
  f.nextGeneration();
  await f.open();
  const next = await f.connect();
  const nextReference = reference(await next('snapshot'));
  previousGeneration.onWrite!('sent');
  refusal(await next('readText', old), 'stale');
  assert.equal((await next('readText', nextReference)).result.content[0].text, candidate.text);
  assert.equal(f.readObservedTarget.mock.callCount(), 2);
});

test('refuses a first-pass filter failure after preserving the successful outcome', async (t) => {
  const f = await fixture(t);
  await f.open();
  const call = await f.connect();
  const args = reference(await call('snapshot'));
  f.failFilter();
  refusal(await call('readText', args), 'internal');
  assert.deepEqual(
    { ...f.db.prepare('SELECT decision, reason FROM action_verdicts').get() },
    { decision: 'allowed', reason: 'allowed' },
  );
  assert.equal(f.db.prepare('SELECT status FROM action_outcomes').get()?.status, 'ok');
  assert.ok(
    f.observeRead.mock.calls.some(
      ({ arguments: [event] }) =>
        event.operation === 'read-snapshot' &&
        event.outcome === 'failed' &&
        event.reason === 'snapshot-filter',
    ),
  );
  refusal(await call('readText', args), 'internal');
  assert.equal(f.readObservedTarget.mock.callCount(), 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM action_outcomes').get()?.n, 1);
});

test('revokes the original session when mandatory outcome fails during a pause', async (t) => {
  const f = await fixture(t);
  await f.open();
  const call = await f.connect();
  const args = reference(await call('snapshot'));
  t.mock.method(f.protocol, 'appendOutcome', () => {
    f.pauseAdmission();
    throw new Error('fixture write refusal');
  });
  refusal(await call('readText', args), 'protocol-unavailable');
  assert.equal(f.protocolUnavailable.mock.callCount(), 1);
  refusal(await call('readText', args), 'session-unavailable');
  assert.equal(f.readObservedTarget.mock.callCount(), 1);
});

test('a late mandatory write rejection leaves the next generation available', async (t) => {
  const f = await fixture(t);
  await f.open();
  const call = await f.connect();
  const args = reference(await call('snapshot'));
  const write = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const original = f.protocol.appendOutcome;
  const append = t.mock.method(f.protocol, 'appendOutcome', () => {
    started.resolve();
    return write.promise;
  });
  const pending = call('readText', args);
  await started.promise;
  await f.runtime.closeSource();
  f.nextGeneration();
  await f.open();
  const next = await f.connect();
  const nextReference = reference(await next('snapshot'));
  write.reject(new Error('fixture write refusal'));
  refusal(await pending, 'protocol-unavailable');
  assert.equal(f.protocolUnavailable.mock.callCount(), 0);
  assert.equal(f.protocol.appendOutcome, append);
  append.mock.restore();
  assert.equal(f.protocol.appendOutcome, original);
  assert.equal((await next('readText', nextReference)).result.content[0].text, candidate.text);
  assert.equal(f.readObservedTarget.mock.callCount(), 2);
});

test('records valid unsupported node methods and options without a browser effect', async (t) => {
  const f = await fixture(t);
  await f.open();
  const call = await f.connect();
  const args = reference(await call('snapshot'));
  assert.equal((await call('check', { ...args, options: { force: true } })).error?.code, -32602);
  const denied = await call('check', { ...args, options: { timeout: 0 } });
  assert.equal(denied.result.content[0].text, 'unsupported');
  const next = reference(denied, 1);
  const option = await call('readText', { ...next, options: { timeout: 1 } });
  assert.equal(option.result.content[0].text, 'unsupported');
  assert.notEqual(reference(option, 1).snapshotNumber, next.snapshotNumber);
  assert.deepEqual(
    f.runtime.rows().map(({ reason }) => reason),
    ['unsupported', 'unsupported'],
  );
  assert.equal(f.readObservedTarget.mock.callCount(), 0);
});
