const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const test = require('node:test') as typeof import('node:test');
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
const { createPreparationRuntime } =
  require('../../../core/main.ts') as typeof import('../../../core/main.ts');
const { createActionProtocol } =
  require('../../../core/adapters/store/action-protocol.ts') as typeof import('../../../core/adapters/store/action-protocol.ts');
const { createTextSnapshotStore } =
  require('../../../core/adapters/store/text-snapshot-store.ts') as typeof import('../../../core/adapters/store/text-snapshot-store.ts');

type Browser = Parameters<typeof createPreparationRuntime>[0]['browser'];
type LoginObservation = 'finished' | 'login-pending';

const scope = {
  sessionId: 'synthetic-session',
  sourceId: 'synthetic-source',
  accessId: 'synthetic-access',
  instruction: 'synthetic preparation',
};

async function fixture(
  t: import('node:test').TestContext,
  observeLogin: () => Promise<LoginObservation>,
) {
  const finishLoginObservation = t.mock.fn(observeLogin);
  const closeSource = t.mock.fn(async () => {});
  const unexpectedCall = async (): Promise<never> => {
    throw new Error('unexpected port call in the login readiness test');
  };
  const collectFrame = t.mock.fn(unexpectedCall);
  const browser: Browser = {
    openSource: async () => {},
    closeSource,
    collectFrame,
    observeTargets: unexpectedCall,
    readObservedTarget: unexpectedCall,
    capturePng: unexpectedCall,
    loginObservations: () => ({ manualInputSeen: false, hasKnownSecret: false }),
    // The baseline types this port as returning void.
    finishLoginObservation: finishLoginObservation as unknown as Browser['finishLoginObservation'],
  };
  const database = new DatabaseSync(':memory:');
  const now = () => 1;
  const runtime = createPreparationRuntime(
    {
      browser,
      protocol: createActionProtocol(database, now),
      store: createTextSnapshotStore(database, now),
      now,
      sleep: unexpectedCall,
      executorRunning: () => true,
    },
    scope,
  );
  t.after(async () => {
    try {
      await runtime.shutdown();
    } finally {
      database.close();
    }
  });

  const sessionId = await runtime.open();
  const handle = runtime.createHandler();
  await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'synthetic-client', version: '1' },
    },
  });
  await handle({ jsonrpc: '2.0', method: 'notifications/initialized' });

  return {
    runtime,
    sessionId,
    finishLoginObservation,
    closeSource,
    collectFrame,
    call: (name: 'current_task' | 'snapshot') =>
      handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name } }),
  };
}

const unavailable = {
  jsonrpc: '2.0',
  id: 2,
  result: { content: [{ type: 'text', text: 'session-unavailable' }], isError: true },
};

test('возвращает login-pending и подтверждает ту же подготовку после finished', async (t) => {
  let observation: LoginObservation = 'login-pending';
  const f = await fixture(t, async () => observation);

  const pending = await f.runtime.confirmLogin(f.sessionId);
  assert.equal(f.closeSource.mock.callCount(), 0);

  observation = 'finished';
  const finished = await f.runtime.confirmLogin(f.sessionId);

  assert.deepEqual({ pending, finished }, { pending: 'login-pending', finished: 'confirmed' });
  assert.equal(f.finishLoginObservation.mock.callCount(), 2);
  assert.deepEqual(await f.call('current_task'), {
    jsonrpc: '2.0',
    id: 2,
    result: {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            type: 'preparation',
            sourceId: scope.sourceId,
            instruction: scope.instruction,
          }),
        },
      ],
    },
  });
});

test('сохраняет закрытой выдачу задачи и снимка при login-pending', async (t) => {
  const f = await fixture(t, async () => 'login-pending');
  assert.deepEqual(await f.call('current_task'), unavailable);

  await f.runtime.confirmLogin(f.sessionId);

  assert.deepEqual(
    {
      task: await f.call('current_task'),
      snapshot: await f.call('snapshot'),
      collections: f.collectFrame.mock.callCount(),
    },
    { task: unavailable, snapshot: unavailable, collections: 0 },
  );
});

test('отказывает в подтверждении и закрывает доступ при ошибке наблюдения', async (t) => {
  const f = await fixture(t, async () => {
    throw new Error('synthetic observation failure');
  });

  const result = await f.runtime.confirmLogin(f.sessionId);

  assert.equal(f.finishLoginObservation.mock.callCount(), 1);
  assert.deepEqual(await f.call('current_task'), unavailable);
  assert.deepEqual(await f.call('snapshot'), unavailable);
  assert.equal(f.collectFrame.mock.callCount(), 0);
  assert.equal(result, 'refused');
});
