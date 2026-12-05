const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { EventEmitter }: typeof import('node:events') = require('node:events');
const { test }: typeof import('node:test') = require('node:test');
const {
  setImmediate: nextTurn,
}: typeof import('node:timers/promises') = require('node:timers/promises');
const {
  protectSourceNetwork,
}: typeof import('../../../core/adapters/browser/source-network.ts') = require('../../../core/adapters/browser/source-network.ts');

const sourceOrigin = 'https://source.example';
const authOrigin = 'https://login.example';
const continued = 'Fetch.continueRequest';
const blocked = 'Fetch.failRequest';

type Session = Parameters<typeof protectSourceNetwork>[0];
type LoginPolicy = { authOrigin: string; manualLoginActive: () => boolean };
const protect: (
  session: Session,
  origin: string,
  active: () => boolean,
  revoke: (reason?: string) => void,
  loginPolicy?: LoginPolicy,
) => Promise<void> = protectSourceNetwork;

async function guard(...policy: [loginPolicy?: LoginPolicy]) {
  const events = new EventEmitter();
  const decisions: { method: string; requestId: string | undefined }[] = [];
  let active = true;
  const reasons: (string | undefined)[] = [];
  let serial = 0;
  const session = {
    on: events.on.bind(events),
    async send(method: string, params?: { requestId?: string }) {
      if (method === 'Target.sendMessageToTarget') throw new Error('synthetic-message-marker');
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main-frame', url: 'about:blank' } } };
      }
      if (method === continued || method === blocked) {
        decisions.push({ method, requestId: params?.requestId });
      }
      return {};
    },
  } as unknown as Session;

  await protect(
    session,
    sourceOrigin,
    () => active,
    (reason?: string) => {
      reasons.push(reason);
      active = false;
    },
    ...policy,
  );

  return {
    reasons,
    emit(event: string, value: unknown) {
      events.emit(event, value);
    },
    close() {
      events.emit('close', session);
    },
    async request(url: string, { method = 'GET', frameId = 'main-frame' } = {}) {
      const requestId = `request-${++serial}`;
      events.emit('Fetch.requestPaused', {
        requestId,
        request: { url, method },
        frameId,
        resourceType: 'Document',
      });
      await nextTurn();
      return decisions.filter((decision) => decision.requestId === requestId).map((d) => d.method);
    },
  };
}

test('разрешает исходный origin без политики ручного входа и отказывает другому origin', async () => {
  const { request } = await guard();

  assert.deepEqual(await request(`${sourceOrigin}/sign-in`), [continued]);
  assert.deepEqual(await request(`${authOrigin}/sign-in`), [blocked]);
});

test('разрешает согласованный HTTPS-origin только на ручной фазе навигации главного фрейма', async () => {
  let manual = true;
  const { request } = await guard({ authOrigin, manualLoginActive: () => manual });

  const initial = await request(`${sourceOrigin}/sign-in`);
  const redirected = await request(`${authOrigin}/sign-in`);
  const submitted = await request(`${authOrigin}/submit`, { method: 'POST' });
  const returned = await request(`${sourceOrigin}/cabinet`);
  manual = false;
  const authAfterLogin = await request(`${authOrigin}/sign-in`);
  const sourceAfterLogin = await request(`${sourceOrigin}/cabinet`);

  assert.deepEqual(
    { initial, redirected, submitted, returned, authAfterLogin, sourceAfterLogin },
    {
      initial: [continued],
      redirected: [continued],
      submitted: [continued],
      returned: [continued],
      authAfterLogin: [blocked],
      sourceAfterLogin: [continued],
    },
  );
});

test('отказывает неточному origin, неизвестному фрейму и закрытой сессии даже на ручной фазе', async () => {
  const { request, close } = await guard({ authOrigin, manualLoginActive: () => true });

  for (const url of [
    'https://unrelated.example/sign-in',
    'https://login.example.unrelated.example/sign-in',
    'http://login.example/sign-in',
    'https://login.example:8443/sign-in',
    'https://synthetic@login.example/sign-in',
  ]) {
    assert.deepEqual(await request(url), [blocked], url);
  }
  assert.deepEqual(await request(`${authOrigin}/sign-in`, { frameId: 'unknown-frame' }), [blocked]);

  close();
  assert.deepEqual(await request(`${sourceOrigin}/cabinet`), [blocked]);
  assert.deepEqual(await request(`${authOrigin}/sign-in`), [blocked]);
});

test('closed session reports its fixed phase and keeps requests blocked', async () => {
  const network = await guard();
  network.close();
  network.close();
  assert.deepEqual(network.reasons, ['source-session-closed']);
  assert.deepEqual(await network.request(`${sourceOrigin}/cabinet`), [blocked]);
});

test('replaced main document reports its fixed phase and keeps requests blocked', async () => {
  const network = await guard();
  network.emit('Page.frameNavigated', {
    frame: { id: 'replacement', url: 'https://synthetic-marker.example' },
  });
  assert.deepEqual(network.reasons, ['source-frame-changed']);
  assert.deepEqual(await network.request(`${sourceOrigin}/cabinet`), [blocked]);
});

test('unsupported target reports its fixed phase and keeps requests blocked', async () => {
  const network = await guard();
  network.emit('Target.attachedToTarget', {
    sessionId: 'synthetic-id-marker',
    targetInfo: { targetId: 'synthetic-target-marker', type: 'synthetic-type-marker' },
    waitingForDebugger: false,
  });
  assert.deepEqual(network.reasons, ['source-target-unsupported']);
  assert.deepEqual(await network.request(`${sourceOrigin}/cabinet`), [blocked]);
});

test('child guard setup failure reports its fixed phase and keeps requests blocked', async () => {
  const network = await guard();
  network.emit('Target.attachedToTarget', {
    sessionId: 'synthetic-child',
    targetInfo: { targetId: 'synthetic-frame', type: 'iframe' },
    waitingForDebugger: true,
  });
  await nextTurn();
  assert.deepEqual(network.reasons, ['source-target-setup']);
  assert.deepEqual(await network.request(`${sourceOrigin}/cabinet`), [blocked]);
});

test('invalid child message reports its fixed phase and keeps requests blocked', async () => {
  const network = await guard();
  network.emit('Target.attachedToTarget', {
    sessionId: 'synthetic-child',
    targetInfo: { targetId: 'synthetic-frame', type: 'iframe' },
    waitingForDebugger: true,
  });
  network.emit('Target.receivedMessageFromTarget', {
    sessionId: 'synthetic-child',
    message: 'synthetic-invalid-message',
  });
  await nextTurn();
  assert.deepEqual(network.reasons, ['source-target-message']);
  assert.deepEqual(await network.request(`${sourceOrigin}/cabinet`), [blocked]);
});

test('ordinary blocked requests do not revoke the active session', async () => {
  const network = await guard();
  assert.deepEqual(await network.request('https://synthetic-other.example/path'), [blocked]);
  assert.deepEqual(network.reasons, []);
  assert.deepEqual(await network.request(`${sourceOrigin}/cabinet`), [continued]);
});

for (const [type, reason] of [
  ['shared_worker', 'target-shared-worker'],
  ['synthetic-private-marker', 'target-other'],
]) {
  test(`unsupported child ${reason} traces before the existing revoke`, async () => {
    type Trace = {
      level: 'debug';
      code: 'preparation-trace';
      operation: 'source-child';
      outcome: 'refused';
      reason: string;
    };
    const protectWithTrace = protect as unknown as (
      session: Session,
      origin: string,
      active: () => boolean,
      revoke: (reason?: string) => void,
      loginPolicy: LoginPolicy | undefined,
      trace: (event: Trace) => void,
    ) => Promise<void>;

    const events = new EventEmitter();
    const observed: unknown[] = [];
    let active = true;
    const session = {
      on: events.on.bind(events),
      async send(method: string) {
        if (method === 'Page.getFrameTree')
          return { frameTree: { frame: { id: 'main-frame', url: 'about:blank' } } };
        return {};
      },
    } as unknown as Session;
    await protectWithTrace(
      session,
      sourceOrigin,
      () => active,
      (failure) => {
        observed.push({ revoke: failure });
        active = false;
      },
      undefined,
      (event) => observed.push(event),
    );
    events.emit('Target.attachedToTarget', {
      sessionId: 'synthetic-id',
      targetInfo: { targetId: 'synthetic-target', type },
      waitingForDebugger: false,
    });
    assert.deepEqual(observed, [
      {
        level: 'debug',
        code: 'preparation-trace',
        operation: 'source-child',
        outcome: 'refused',
        reason,
      },
      { revoke: 'source-target-unsupported' },
    ]);
    assert.ok(!JSON.stringify(observed).includes('synthetic-private-marker'));
  });
}
