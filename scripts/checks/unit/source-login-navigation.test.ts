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
  revoke: () => void,
  loginPolicy?: LoginPolicy,
) => Promise<void> = protectSourceNetwork;

async function guard(...policy: [loginPolicy?: LoginPolicy]) {
  const events = new EventEmitter();
  const decisions: { method: string; requestId: string | undefined }[] = [];
  let active = true;
  let serial = 0;
  const session = {
    on: events.on.bind(events),
    async send(method: string, params?: { requestId?: string }) {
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
    () => {
      active = false;
    },
    ...policy,
  );

  return {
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
