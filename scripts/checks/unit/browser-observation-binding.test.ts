const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createContext, runInContext }: typeof import('node:vm') = require('node:vm');

class Deferred<T> {
  promise: Promise<T>;
  resolve!: (value: T) => void;
  constructor() {
    this.promise = new Promise<T>((resolve) => {
      this.resolve = resolve;
    });
  }
}

const url = 'https://source.example/home';
const rect = (x: number) => ({ x, y: 20, width: 10, height: 10 });
const samples = [
  {
    context: 101,
    data: {
      url,
      title: 'First',
      nodes: [{ visible: true, role: 'textbox', text: '', field: 'sealed' }],
      parents: [null],
      identities: [11],
      classes: [null],
      semantics: ['textbox'],
      secrets: [],
      embeds: [],
      observation: {
        geometry: [{ rect: rect(10), runs: [], mask: true }],
        width: 200,
        height: 100,
        revision: 11,
        animationIds: ['first'],
        viewportStable: true,
        maskAnimationActive: false,
        unsupported: false,
      },
    },
  },
  {
    context: 202,
    data: {
      url,
      title: 'Second',
      nodes: [
        { visible: true, role: 'text', text: 'Second' },
        { visible: true, role: 'textbox', text: '', field: 'sealed' },
      ],
      parents: [null, 0],
      identities: [21, 22],
      classes: [null, null],
      semantics: ['text', 'textbox'],
      secrets: [],
      embeds: [],
      observation: {
        geometry: [
          { rect: rect(50), runs: [], mask: false },
          { rect: rect(70), runs: [], mask: true },
        ],
        width: 200,
        height: 100,
        revision: 22,
        animationIds: ['second'],
        viewportStable: false,
        maskAnimationActive: true,
        unsupported: false,
      },
    },
  },
];

function port() {
  const entered = new Deferred<void>();
  const document = new Deferred<unknown>();
  let worlds = 0;
  let documents = 0;
  const events = new EventEmitter();
  return {
    events,
    entered,
    document,
    on: events.on.bind(events),
    off: events.off.bind(events),
    async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
      switch (method) {
        case 'Page.enable':
        case 'Runtime.enable':
        case 'Runtime.addBinding':
          return {};
        case 'Page.addScriptToEvaluateOnNewDocument':
          return { identifier: 'script' };
        case 'Page.removeScriptToEvaluateOnNewDocument':
          return {};
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id: 'root', url } } };
        case 'Page.createIsolatedWorld':
          return { executionContextId: samples[worlds++].context };
        case 'Runtime.evaluate': {
          const sample = samples.find((item) => item.context === params?.contextId);
          assert.ok(sample);
          return { result: { value: sample.data } };
        }
        case 'DOM.getDocument':
          if (documents++ === 0) {
            entered.resolve();
            return document.promise;
          }
          return { root: {} };
        default:
          throw new Error(`unexpected CDP method: ${method}`);
      }
    },
    async detach() {},
  };
}

function checkFrame(
  frame: Awaited<
    ReturnType<
      Awaited<
        ReturnType<
          typeof import('../../../core/adapters/browser/collect-dom.ts').prepareDomCollector
        >
      >['collectFrame']
    >
  >,
  index: number,
) {
  const sample = samples[index];
  assert.deepEqual(
    {
      title: frame.facts.page.title,
      count: frame.facts.nodes.length,
      masks: frame.plan?.masks,
      revision: frame.revision,
      animationIds: frame.animationIds,
      viewportStable: frame.viewportStable,
      maskAnimationActive: frame.maskAnimationActive,
    },
    {
      title: sample.data.title,
      count: sample.data.nodes.length,
      masks: [{ x: index === 0 ? 6 : 66, y: 16, width: 18, height: 18 }],
      revision: sample.data.observation.revision,
      animationIds: [`document:${sample.context}`, ...sample.data.observation.animationIds],
      viewportStable: sample.data.observation.viewportStable,
      maskAnimationActive: sample.data.observation.maskAnimationActive,
    },
  );
}

for (const secondKind of ['frame', 'text'] as const) {
  test(`параллельный сбор ${secondKind} не подменяет наблюдение первого кадра`, async () => {
    const { prepareDomCollector } = await import('../../../core/adapters/browser/collect-dom.ts');
    const cdp = port();
    const collector = await prepareDomCollector(cdp, { sourceHost: 'source.example' });
    const first = collector.collectFrame(1);
    await cdp.entered.promise;
    try {
      if (secondKind === 'frame') {
        const second = await collector.collectFrame(2);
        checkFrame(second, 1);
      } else {
        const second = await collector.collectText(2);
        assert.ok(second && typeof second === 'object' && 'page' in second && 'nodes' in second);
        assert.ok(second.page && typeof second.page === 'object' && 'title' in second.page);
        assert.ok(Array.isArray(second.nodes));
        assert.equal(second.page.title, samples[1].data.title);
        assert.equal(second.nodes.length, samples[1].data.nodes.length);
      }
      cdp.document.resolve({ root: {} });
      checkFrame(await first, 0);
    } finally {
      cdp.document.resolve({ root: {} });
      await first.catch(() => {});
      await collector.close();
    }
  });
}

test('закрытие во время подтверждения DOM не возвращает кадр или текст', async () => {
  const { prepareDomCollector } = await import('../../../core/adapters/browser/collect-dom.ts');
  const cdp = port();
  const collector = await prepareDomCollector(cdp, { sourceHost: 'source.example' });
  const pending = collector.collectFrame(1);
  await cdp.entered.promise;
  try {
    await collector.close();
    cdp.document.resolve({ root: {} });
    await assert.rejects(collector.collectText(2));
    await assert.rejects(pending);
  } finally {
    cdp.document.resolve({ root: {} });
    await pending.catch(() => {});
    await collector.close();
  }
});

for (const change of ['none', 'active-login', 'context-lost', 'frame-changed'] as const) {
  test(`финальная передача управления учитывает состояние браузера: ${change}`, async () => {
    const { prepareDomCollector } = await import('../../../core/adapters/browser/collect-dom.ts');
    const cdp = port();
    cdp.document.resolve({ root: {} });
    const contextId = samples[0].context;
    const report = (type: string) =>
      cdp.events.emit('Runtime.bindingCalled', {
        name: '__foliomeLoginObservation',
        executionContextId: contextId,
        payload: JSON.stringify({ type }),
      });
    let bindingRemoved = false;
    let activeLogin = false;
    const collector = await prepareDomCollector(
      {
        ...cdp,
        async send(method, params) {
          if (method === 'Runtime.removeBinding') {
            bindingRemoved = true;
            return {};
          }
          if (method === 'Page.getFrameTree' && bindingRemoved && change === 'active-login')
            activeLogin = true;
          if (method === 'Runtime.evaluate') {
            assert.equal(params?.contextId, contextId);
            const expression = String(params?.expression);
            if (expression.endsWith('?.loginActive() : null')) {
              report('checkpoint');
              return { result: { value: false } };
            }
            if (expression.endsWith(`?.prepareFinish(${contextId}) : null`)) {
              report('checkpoint');
              return { result: { value: true } };
            }
            assert.ok(
              expression.endsWith(
                `?.finishedAndClear(${JSON.stringify([[contextId, url]])}) : null`,
              ),
            );
            if (change === 'context-lost')
              cdp.events.emit('Runtime.executionContextDestroyed', {
                executionContextId: contextId,
              });
            if (change === 'frame-changed')
              cdp.events.emit('Page.navigatedWithinDocument', { frameId: 'root', url });
            return { result: { value: !activeLogin } };
          }
          return cdp.send(method, params);
        },
      },
      { sourceHost: 'source.example' },
    );
    try {
      cdp.events.emit('Runtime.executionContextCreated', {
        context: {
          id: contextId,
          name: 'foliome-dom-collector',
          origin: new URL(url).origin,
          auxData: { frameId: 'root' },
        },
      });
      report('started');
      report('manual');
      if (change === 'none') assert.equal(await collector.finishLoginObservation(), 'finished');
      else await assert.rejects(collector.finishLoginObservation(), { message: 'internal' });
      assert.equal(bindingRemoved, true);
    } finally {
      await collector.close();
    }
  });
}

class LoginField {
  readonly autocomplete = '';
  readonly type: string;
  readonly value: string;
  constructor(type: string, value = '') {
    this.type = type;
    this.value = value;
  }
  checkVisibility() {
    return true;
  }
  getClientRects() {
    return [{ width: 10, height: 10 }];
  }
}

for (const state of ['clear', 'no-action', 'first-login-active', 'first-field-changed'] as const) {
  test(`единая проверка двух документов перед передачей управления: ${state}`, async () => {
    const { prepareDomCollector } = await import('../../../core/adapters/browser/collect-dom.ts');
    const cdp = port();
    cdp.document.resolve({ root: {} });
    const ids = samples.map(({ context }) => context);
    let bindingRemoved = false;
    const report = (executionContextId: number, payload: string) => {
      if (bindingRemoved) return;
      cdp.events.emit('Runtime.bindingCalled', {
        name: '__foliomeLoginObservation',
        executionContextId,
        payload,
      });
    };
    const fields: LoginField[][] = [[], []];
    const scan: Array<() => void> = [];
    let disconnected = 0;
    let finalReads = 0;
    const worlds = ids.map((id, index) =>
      createContext({
        location: new URL(url),
        document: {
          documentElement: {},
          createTreeWalker() {
            const remaining = [...fields[index]];
            return { nextNode: () => remaining.shift() };
          },
        },
        HTMLInputElement: LoginField,
        HTMLTextAreaElement: class {},
        NodeFilter: { SHOW_ELEMENT: 1 },
        MutationObserver: class {
          constructor(callback: () => void) {
            scan[index] = callback;
          }
          observe() {}
          disconnect() {
            disconnected++;
          }
        },
        setInterval() {},
        clearInterval() {},
        addEventListener() {},
        removeEventListener() {},
        __foliomeLoginObservation: (payload: string) => report(id, payload),
      }),
    );
    const [root, child] = worlds;
    Object.assign(root, { window: root, top: root, length: 1, 0: child });
    Object.assign(child, {
      window: child,
      top: root,
      parent: root,
      length: 0,
      frameElement: new LoginField('frame'),
    });
    const collector = await prepareDomCollector(
      {
        ...cdp,
        async send(method, params) {
          if (method === 'Page.getFrameTree')
            return {
              frameTree: {
                frame: { id: 'root', url },
                childFrames: [{ frame: { id: 'child', url } }],
              },
            };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            for (const [index, frameId] of ['root', 'child'].entries()) {
              cdp.events.emit('Runtime.executionContextCreated', {
                context: {
                  id: ids[index],
                  name: params?.worldName,
                  origin: new URL(url).origin,
                  auxData: { frameId },
                },
              });
              runInContext(String(params?.source), worlds[index]);
            }
          }
          if (method === 'Runtime.removeBinding') {
            bindingRemoved = true;
            if (state === 'first-field-changed') {
              fields[0].push(new LoginField('text', 'synthetic'));
              scan[0]();
              fields[0].pop();
            }
            return {};
          }
          if (method === 'Runtime.evaluate') {
            const index = ids.indexOf(Number(params?.contextId));
            const expression = String(params?.expression);
            assert.ok(index >= 0);
            if (
              index === 1 &&
              expression.includes('?.prepareFinish(') &&
              state === 'first-login-active'
            )
              fields[0].push(new LoginField('password'));
            if (expression.includes('?.finishedAndClear(')) {
              finalReads++;
              assert.equal(index, 0);
            }
            return { result: { value: runInContext(expression, worlds[index]) } };
          }
          return cdp.send(method, params);
        },
      },
      { sourceHost: 'source.example' },
    );
    try {
      if (state !== 'no-action') report(ids[0], JSON.stringify({ type: 'manual' }));
      if (state === 'no-action') {
        assert.equal(await collector.finishLoginObservation(), 'login-pending');
        assert.equal(finalReads, 0);
      } else {
        if (state === 'clear') {
          assert.equal(await collector.finishLoginObservation(), 'finished');
          assert.equal(disconnected, 2);
          assert.equal(cdp.events.listenerCount('Runtime.bindingCalled'), 0);
        } else {
          await assert.rejects(collector.finishLoginObservation(), { message: 'internal' });
        }
        assert.equal(finalReads, 1);
      }
    } finally {
      await collector.close();
    }
  });
}
