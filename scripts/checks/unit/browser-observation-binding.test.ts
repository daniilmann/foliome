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

type SnapshotNode = {
  name: string;
  parent: number;
  attrs?: Record<string, string>;
  styles?: [string, string, string] | null;
  bounds?: [number, number, number, number];
  shadow?: string;
  child?: number;
  inputValue?: string;
  textValue?: string;
  nodeValue?: string;
};

function nativeSnapshot(
  frames: { id: string; url: string; backendNodeId: number; nodes?: SnapshotNode[] }[],
) {
  const strings: string[] = [];
  const intern = (value: string) => {
    if (!value) return -1;
    const known = strings.indexOf(value);
    if (known >= 0) return known;
    return strings.push(value) - 1;
  };
  const documents = frames.map(({ id, url, backendNodeId, nodes = [] }) => {
    const table: SnapshotNode[] = [
      { name: '#document', parent: -1 },
      { name: 'HTML', parent: 0 },
      { name: 'BODY', parent: 1 },
      ...nodes,
    ];
    function rare(select: (node: SnapshotNode) => number | undefined) {
      const index: number[] = [];
      const value: number[] = [];
      for (const [i, node] of table.entries()) {
        const entry = select(node);
        if (entry === undefined) continue;
        index.push(i);
        value.push(entry);
      }
      return { index, value };
    }
    const layout = table.flatMap((node, i) => (node.styles === null ? [] : [{ node, i }]));
    return {
      frameId: intern(id),
      documentURL: intern(url),
      nodes: {
        parentIndex: table.map(({ parent }) => parent),
        nodeName: table.map(({ name }) => intern(name)),
        nodeType: table.map(({ name }, i) => (i === 0 ? 9 : name === '#text' ? 3 : 1)),
        nodeValue: table.map(({ nodeValue }) => intern(nodeValue ?? '')),
        backendNodeId: table.map((_, i) => (i === 0 ? backendNodeId : backendNodeId * 100 + i)),
        attributes: table.map(({ attrs = {} }) => Object.entries(attrs).flat().map(intern)),
        shadowRootType: rare(({ shadow }) => (shadow === undefined ? undefined : intern(shadow))),
        inputValue: rare(({ name, inputValue }) =>
          name === 'INPUT' ? intern(inputValue ?? '') : undefined,
        ),
        textValue: rare(({ name, textValue }) =>
          name === 'TEXTAREA' ? intern(textValue ?? '') : undefined,
        ),
        contentDocumentIndex: rare(({ child }) => child),
      },
      layout: {
        nodeIndex: layout.map(({ i }) => i),
        styles: layout.map(({ node, i }) =>
          i === 0 ? [] : (node.styles ?? ['visible', '1', 'visible']).map(intern),
        ),
        bounds: layout.map(({ node }) => node.bounds ?? [0, 0, 10, 10]),
      },
    };
  });
  return { documents, strings };
}

const password: SnapshotNode = { name: 'INPUT', parent: 2, attrs: { type: 'password' } };
const documentBackendId = (contextId: number) => contextId + 1000;

function documentCommands(contextIds: number[]) {
  const objects = new Map<string, number>();
  const described: number[] = [];
  return {
    objects,
    described,
    send(method: string, params?: Record<string, unknown>) {
      if (method === 'Runtime.evaluate' && params?.expression === 'document') {
        const id = Number(params.contextId);
        assert.ok(contextIds.includes(id));
        assert.equal(params.returnByValue, false);
        const objectId = `document-${id}`;
        objects.set(objectId, id);
        return { result: { objectId } };
      }
      if (method === 'DOM.describeNode' || method === 'Runtime.releaseObject') {
        const objectId = String(params?.objectId);
        const id = objects.get(objectId);
        assert.ok(id);
        if (method === 'DOM.describeNode') {
          described.push(id);
          return { node: { nodeType: 9, backendNodeId: documentBackendId(id) } };
        }
        objects.delete(objectId);
        return {};
      }
    },
  };
}

for (const change of [
  'none',
  'active-login',
  'active-code',
  'closed-root',
  'preflight-closed-root',
  'hidden-inputs',
  'native-field-history',
  'native-history-overflow',
  'layout-skipped',
  'malformed',
  'missing',
  'url-mismatch',
  'id-mismatch',
  'backend-id-mismatch',
  'context-lost',
  'context-replaced',
  'frame-changed',
] as const) {
  test(`финальная передача управления учитывает состояние браузера: ${change}`, async () => {
    const { prepareDomCollector } = await import('../../../core/adapters/browser/collect-dom.ts');
    const cdp = port();
    cdp.document.resolve({ root: {} });
    const contextId = samples[0].context;
    const identity = documentCommands([contextId]);
    const report = (type: string) =>
      cdp.events.emit('Runtime.bindingCalled', {
        name: '__foliomeLoginObservation',
        executionContextId: contextId,
        payload: JSON.stringify({ type }),
      });
    let bindingRemoved = false;
    const confirmationCalls: string[] = [];
    const collector = await prepareDomCollector(
      {
        ...cdp,
        async send(method, params) {
          confirmationCalls.push(method);
          const documentResponse = identity.send(method, params);
          if (documentResponse) return documentResponse;
          if (method === 'Runtime.removeBinding') {
            bindingRemoved = true;
            return {};
          }
          if (method === 'DOM.getDocument' && change === 'preflight-closed-root')
            return { root: { children: [{ shadowRoots: [{ shadowRootType: 'closed' }] }] } };
          if (method === 'DOMSnapshot.captureSnapshot') {
            assert.equal(bindingRemoved, false);
            assert.deepEqual(identity.described, [contextId]);
            assert.equal(identity.objects.size, 0);
            assert.deepEqual(params, {
              computedStyles: ['visibility', 'opacity', 'content-visibility'],
            });
            if (change === 'context-lost')
              cdp.events.emit('Runtime.executionContextDestroyed', {
                executionContextId: contextId,
              });
            if (change === 'context-replaced')
              cdp.events.emit('Runtime.executionContextCreated', {
                context: {
                  id: contextId + 1,
                  name: 'foliome-dom-collector',
                  origin: new URL(url).origin,
                  auxData: { frameId: 'root' },
                },
              });
            if (change === 'frame-changed')
              cdp.events.emit('Page.navigatedWithinDocument', { frameId: 'root', url });
            const nodes: SnapshotNode[] = [];
            if (change === 'active-login') nodes.push(password);
            if (change === 'active-code')
              nodes.push({
                ...password,
                attrs: { autocomplete: 'section-verify one-time-code webauthn' },
              });
            if (change === 'closed-root') nodes.push({ name: 'P', parent: 2, shadow: 'closed' });
            if (change === 'hidden-inputs')
              nodes.push(
                { ...password, styles: null },
                { ...password, styles: ['hidden', '1', 'visible'] },
                { ...password, bounds: [20, 20, 0, 10] },
                { name: 'DIV', parent: 2, styles: ['visible', '0', 'visible'] },
                { ...password, parent: 6 },
              );
            if (change === 'native-field-history')
              nodes.push(
                {
                  name: 'INPUT',
                  parent: 2,
                  attrs: { autocomplete: 'username' },
                  inputValue: 'SampleUser',
                },
                { ...password, styles: null, inputValue: 'SamplePassword' },
                {
                  name: 'INPUT',
                  parent: 2,
                  attrs: { autocomplete: ' ONE-TIME-CODE ' },
                  styles: null,
                  inputValue: 'SampleCode',
                },
                { name: 'TEXTAREA', parent: 2, textValue: 'SampleTextarea' },
                { name: 'DIV', parent: 2, attrs: { contenteditable: 'plaintext-only' } },
                { name: '#text', parent: 7, nodeValue: 'Sample' },
                { name: 'SPAN', parent: 7 },
                { name: '#text', parent: 9, nodeValue: 'Editor' },
                { name: '#text', parent: 2, nodeValue: 'OrdinaryText' },
                {
                  name: 'INPUT',
                  parent: 2,
                  attrs: { type: 'hidden' },
                  inputValue: 'OrdinaryValue',
                },
              );
            if (change === 'native-history-overflow')
              for (let i = 0; i < 65; i++)
                nodes.push({
                  name: 'TEXTAREA',
                  parent: 2,
                  textValue: String(i).padEnd(16384, 'x'),
                });
            if (change === 'layout-skipped')
              nodes.push(
                { name: 'DIV', parent: 2, styles: ['visible', '1', 'auto'] },
                { ...password, parent: 3, styles: null },
              );
            const snapshot = nativeSnapshot(
              change === 'missing'
                ? []
                : [
                    {
                      id: change === 'id-mismatch' ? 'unknown' : 'root',
                      url: change === 'url-mismatch' ? url + '/different' : url,
                      backendNodeId:
                        documentBackendId(contextId) + (change === 'backend-id-mismatch' ? 1 : 0),
                      nodes,
                    },
                  ],
            );
            if (change === 'malformed') snapshot.documents[0].layout.styles.pop();
            return snapshot;
          }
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
              expression.endsWith(`?.finishHistory(${JSON.stringify([[contextId, url]])}) : null`),
            );
            return { result: { value: true } };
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
      assert.equal(collector.loginObservations().hasKnownSecret, false);
      const traces: { operation?: string; outcome?: string; reason?: string }[] = [];
      const finish = collector.finishLoginObservation as (
        finalize?: undefined,
        report?: undefined,
        trace?: (event: { operation?: string; outcome?: string; reason?: string }) => void,
      ) => Promise<'finished' | 'login-pending'>;
      if (change === 'none' || change === 'hidden-inputs' || change === 'native-field-history')
        assert.equal(await collector.finishLoginObservation(), 'finished');
      else if (change === 'preflight-closed-root') {
        await assert.rejects(
          finish(undefined, undefined, (event) => traces.push(event)),
          {
            message: 'internal',
          },
        );
        assert.ok(
          traces.some(
            (event) =>
              event.operation === 'login-structure' &&
              event.outcome === 'failed' &&
              event.reason === 'closed-shadow',
          ),
          'closed ShadowRoot must produce its bounded diagnostic',
        );
      } else await assert.rejects(collector.finishLoginObservation(), { message: 'internal' });
      if (change === 'native-field-history') {
        assert.equal(collector.loginObservations().hasKnownSecret, true);
        const address = new URL(
          '/sampleuser/SamplePassword/SampleCode/sampletextarea/sampleeditor',
          url,
        );
        assert.equal(
          collector.eventAddress(address.href).path,
          '/[секрет]/[секрет]/[секрет]/[секрет]/[секрет]',
        );
        const ordinary = new URL('/samplepassword/samplecode/OrdinaryText/OrdinaryValue', url);
        assert.equal(collector.eventAddress(ordinary.href).path, ordinary.pathname);
      }
      assert.equal(
        confirmationCalls.at(-1),
        change === 'preflight-closed-root' ? 'DOM.getDocument' : 'DOMSnapshot.captureSnapshot',
      );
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

for (const transition of ['started', 'resumed', 'field', 'unknown', 'manual'] as const) {
  test(`наблюдение ${transition} при потере контекста`, async () => {
    const { prepareDomCollector } = await import('../../../core/adapters/browser/collect-dom.ts');
    const cdp = port();
    const worlds = new Map<number, ReturnType<typeof createContext>>();
    const listeners = new Map<number, Map<string, () => void>>();
    const reports = new Map<number, string[]>();
    let source = '';
    let worldName = '';
    let scan = () => {};
    let broken = false;
    const fields: LoginField[] = [];
    const start = (id: number) => {
      const handlers = new Map<string, () => void>();
      listeners.set(id, handlers);
      reports.set(id, []);
      const world = createContext({
        location: new URL(url),
        document: {
          documentElement: {},
          createTreeWalker: () => {
            if (broken) throw new Error('synthetic scan failure');
            const remaining = [...fields];
            return { nextNode: () => remaining.shift() };
          },
        },
        HTMLInputElement: LoginField,
        HTMLTextAreaElement: class {},
        NodeFilter: { SHOW_ELEMENT: 1 },
        MutationObserver: class {
          constructor(callback: () => void) {
            scan = callback;
          }
          observe() {}
          disconnect() {}
        },
        setInterval() {},
        clearInterval() {},
        addEventListener(type: string, handler: () => void) {
          handlers.set(type, handler);
        },
        removeEventListener() {},
        __foliomeLoginObservation(payload: string) {
          reports.get(id)!.push(JSON.parse(payload).type);
          cdp.events.emit('Runtime.bindingCalled', {
            name: '__foliomeLoginObservation',
            executionContextId: id,
            payload,
          });
        },
      });
      Object.assign(world, { window: world, top: world, length: 0 });
      worlds.set(id, world);
      cdp.events.emit('Runtime.executionContextCreated', {
        context: { id, name: worldName, origin: new URL(url).origin, auxData: { frameId: 'root' } },
      });
      runInContext(source, world);
    };
    const collector = await prepareDomCollector(
      {
        ...cdp,
        async send(method, params) {
          if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            source = String(params?.source);
            worldName = String(params?.worldName);
            start(101);
            return { identifier: 'script' };
          }
          if (method === 'DOM.getDocument') return { root: { nodeType: 9 } };
          if (method === 'Runtime.evaluate') {
            const world = worlds.get(Number(params?.contextId));
            assert.ok(world);
            return { result: { value: runInContext(String(params?.expression), world) } };
          }
          return cdp.send(method, params);
        },
      },
      { sourceHost: 'source.example' },
    );
    try {
      if (transition === 'manual') {
        cdp.events.emit('Runtime.bindingCalled', {
          name: '__foliomeLoginObservation',
          executionContextId: 101,
          payload: JSON.stringify({ type: 'manual' }),
        });
      }
      if (transition === 'resumed' || transition === 'manual') {
        const show = listeners.get(101)!.get('pageshow');
        assert.ok(show);
        show();
      }
      if (transition === 'field' || transition === 'unknown') {
        assert.equal(
          runInContext('globalThis.__foliomeLogin.checkpoint()', worlds.get(101)!),
          true,
        );
        assert.equal(collector.loginObservations().manualInputSeen, false);
        if (transition === 'field') fields.push(new LoginField('text', 'synthetic'));
        else broken = true;
        scan();
        assert.deepEqual(reports.get(101)!.slice(-2), ['checkpoint', transition]);
      } else if (transition !== 'manual')
        assert.deepEqual(reports.get(101)!.slice(-2), [transition, 'initial-checkpoint']);
      assert.equal(collector.loginObservations().manualInputSeen, transition === 'manual');
      cdp.events.emit('Runtime.executionContextDestroyed', { executionContextId: 101 });
      start(202);
      if (transition === 'field' || transition === 'unknown' || transition === 'manual') {
        await assert.rejects(collector.checkpointLogin(), { message: 'internal' });
        await assert.rejects(collector.finishLoginObservation(), { message: 'internal' });
        if (transition === 'manual')
          assert.deepEqual(reports.get(101)!.slice(-2), ['resumed', 'initial-checkpoint']);
        return;
      }
      await collector.checkpointLogin();
      assert.equal(await collector.finishLoginObservation(), 'login-pending');
      assert.equal(collector.loginObservations().manualInputSeen, false);
    } finally {
      await collector.close();
    }
  });
}

test('traces document generations and the exact causes of lost login evidence', async () => {
  const { prepareDomCollector } = await import('../../../core/adapters/browser/collect-dom.ts');
  const childFrame = { id: 'synthetic-child', url: new URL('/child', url).href };
  const initialFrame = { id: 'root', url, loaderId: 'synthetic-initial-loader' };
  const nextFrame = { ...initialFrame, loaderId: 'synthetic-next-loader' };
  const main = { document: 1, context: 1, scope: 'main' };
  const child = { document: 1, context: 2, scope: 'child' };
  const [mainId, childId] = samples.map(({ context }) => context);
  const nextId = 303;
  const cases = [
    { reason: 'same-document', direct: 'preserved', transfer: 'preserved' },
    { reason: 'document-commit', direct: 'stale', transfer: 'stale' },
    { reason: 'document-opened', direct: 'lost', transfer: 'lost' },
    { reason: 'context-destroyed', direct: 'lost', transfer: 'preserved' },
    { reason: 'contexts-cleared', direct: 'lost', transfer: 'preserved' },
    { reason: 'frame-detached', direct: 'preserved', transfer: 'preserved' },
    { reason: 'observer-resumed', direct: 'preserved', transfer: 'preserved' },
    { reason: 'observer-restored', direct: 'lost', transfer: 'lost' },
  ] as const;
  const checks: (() => void)[] = [];

  for (const { reason, direct, transfer } of cases) {
    for (const evidence of ['direct', 'transfer'] as const) {
      const cdp = port();
      let frame = initialFrame;
      const diagnostics: { reason: string }[] = [];
      const config = {
        sourceHost: 'source.example',
        acceptsLateLoginSubmission: (loader: string) => loader === initialFrame.loaderId,
        onLoginDiagnostic: (event: { reason: string }) => diagnostics.push(event),
      };
      const collector = await prepareDomCollector(
        {
          ...cdp,
          async send(method, params) {
            if (method === 'Page.getFrameTree')
              return { frameTree: { frame, childFrames: [{ frame: childFrame }] } };
            return cdp.send(method, params);
          },
        },
        config,
      );
      const marked = () => collector.loginObservations().manualInputSeen;
      const report = (executionContextId: number, type: string, extra: object = {}) =>
        cdp.events.emit('Runtime.bindingCalled', {
          name: '__foliomeLoginObservation',
          executionContextId,
          payload: JSON.stringify({ type, ...extra }),
        });
      const ready = (id: number, frameId: string) => {
        cdp.events.emit('Runtime.executionContextCreated', {
          context: {
            id,
            name: 'foliome-dom-collector',
            origin: new URL(url).origin,
            auxData: { frameId },
          },
        });
        report(id, 'started');
        report(id, 'initial-checkpoint');
      };
      const destroy = (executionContextId: number) =>
        cdp.events.emit('Runtime.executionContextDestroyed', { executionContextId });
      const check = (
        phase: string,
        rows: ({ reason: string } & Record<string, unknown>)[],
        ...unexpected: string[]
      ) => {
        const reasons = [...rows.map((row) => row.reason), ...unexpected];
        const observed = diagnostics.filter((event) => reasons.includes(event.reason));
        checks.push(() =>
          assert.deepEqual(observed, rows, `${reason}/${evidence}/${phase}: collector diagnostics`),
        );
        diagnostics.length = 0;
      };
      const effects = {
        direct: evidence === 'direct' ? direct : 'none',
        transfer: evidence === 'transfer' ? transfer : 'none',
      };

      try {
        ready(mainId, frame.id);
        ready(childId, childFrame.id);
        assert.equal(collector.loginDocumentReady(frame.loaderId), true);
        assert.equal(marked(), false);
        check('ready contexts', [
          { reason: 'observer-ready', ...main },
          { reason: 'observer-ready', ...child },
        ]);

        if (evidence === 'direct') {
          const inChild = reason === 'frame-detached';
          report(inChild ? childId : mainId, 'manual');
          check('accepted manual evidence', [
            { reason: 'manual-accepted', ...(inChild ? child : main), manualSource: 'unknown' },
          ]);
        } else {
          // This is the existing collector port used once navigation has matched.
          collector.finishLoginNavigation(frame.loaderId);
        }
        assert.equal(marked(), true, `${reason}/${evidence} must start with current evidence`);

        let location: object = { document: 1 };
        switch (reason) {
          case 'same-document':
            frame = { ...frame, url: new URL('#same-document', url).href };
            cdp.events.emit('Page.navigatedWithinDocument', { frameId: frame.id, url: frame.url });
            break;
          case 'document-commit':
            frame = nextFrame;
            cdp.events.emit('Page.frameNavigated', { frame });
            location = { document: 2 };
            break;
          case 'document-opened':
            cdp.events.emit('Page.documentOpened', { frame });
            location = { document: 2 };
            break;
          case 'context-destroyed':
            destroy(mainId);
            location = main;
            break;
          case 'contexts-cleared':
            cdp.events.emit('Runtime.executionContextsCleared');
            break;
          case 'frame-detached':
            cdp.events.emit('Page.frameDetached', { frameId: childFrame.id, reason: 'remove' });
            location = child;
            break;
          case 'observer-resumed':
          case 'observer-restored':
            report(mainId, 'resumed', { restored: reason === 'observer-restored' });
            location = main;
            break;
        }
        assert.equal(marked(), effects[evidence] === 'preserved', `${reason}/${evidence}`);
        check('lifecycle and effect', [{ reason, ...location, ...effects }]);

        if (reason === 'frame-detached') {
          destroy(childId);
          assert.equal(marked(), evidence === 'transfer');
          check('detached context destroyed', [
            {
              reason: 'context-destroyed',
              ...child,
              direct: evidence === 'direct' ? 'lost' : 'none',
              transfer: effects.transfer,
            },
          ]);
        }
        if (
          reason === 'document-commit' ||
          reason === 'context-destroyed' ||
          reason === 'contexts-cleared'
        ) {
          const known = reason === 'context-destroyed';
          report(known ? mainId : childId, 'manual');
          assert.equal(marked(), reason !== 'document-commit' && evidence === 'transfer');
          const ignored = known
            ? { reason: 'manual-context-lost', ...main }
            : reason === 'document-commit'
              ? { reason: 'manual-stale-context', ...child }
              : { reason: 'binding-context-unavailable', document: 1 };
          check('late binding ignored', [ignored], 'manual-accepted', 'manual-repeat');
        }
        // Losing an unchecked edited context preserves the refusal to accept a checkpoint.
        const readiness = evidence === 'direct' ? 'observer-unavailable' : 'observer-ready';
        const otherReadiness = evidence === 'direct' ? 'observer-ready' : 'observer-unavailable';
        if (
          reason === 'document-commit' ||
          reason === 'document-opened' ||
          reason === 'context-destroyed'
        ) {
          if (reason !== 'context-destroyed') destroy(mainId);
          assert.equal(collector.loginDocumentReady(frame.loaderId), false);
          diagnostics.length = 0;
          ready(nextId, frame.id);
          assert.equal(collector.loginDocumentReady(frame.loaderId), true);
          const replacement = {
            ...main,
            document: reason === 'context-destroyed' ? 1 : 2,
            context: 3,
          };
          check('replacement checkpoint', [{ reason: readiness, ...replacement }], otherReadiness);
          report(nextId, 'manual');
          assert.equal(marked(), true);
          check('manual evidence in replacement', [
            { reason: 'manual-accepted', ...replacement, manualSource: 'unknown' },
          ]);
        }
        if (reason === 'observer-resumed' || reason === 'observer-restored') {
          report(mainId, 'initial-checkpoint');
          check('resumed context checkpoint', [{ reason: readiness, ...main }], otherReadiness);
        }
      } finally {
        await collector.close();
      }
    }
  }

  for (const check of checks) check();
});

for (const state of [
  'clear',
  'no-action',
  'first-login-active',
  'first-field-changed',
  'known-open-editor',
  'known-slot-editor',
  'open-editor-changed',
  'uncovered-open-editor',
  'different-preflight-document',
  'child-login-active',
  'hidden-child',
  'missing-child',
  'missing-child-link',
  'child-backend-id-mismatch',
] as const) {
  test(`единая проверка двух документов перед передачей управления: ${state}`, async () => {
    const { prepareDomCollector } = await import('../../../core/adapters/browser/collect-dom.ts');
    const cdp = port();
    cdp.document.resolve({ root: {} });
    const ids = samples.map(({ context }) => context);
    const identity = documentCommands(ids);
    const uniqueIds = ids.map((id) => `world-${id}`);
    const rootBackendId = documentBackendId(ids[0]);
    const openEditor = state.includes('open-editor') || state === 'different-preflight-document';
    const slotEditor = state === 'known-slot-editor';
    const editorBackendId = rootBackendId * 100 + (slotEditor ? 6 : 5);
    const editor = { isContentEditable: true, textContent: 'SyntheticOriginal' };
    const shadow = {};
    const host = { shadowRoot: state === 'uncovered-open-editor' ? undefined : shadow };
    const subscriptions = new Map<object, MutationObserverInit>();
    const editorValues: string[] = [];
    let bindingRemoved = false;
    let lateFieldDelivered = false;
    let lateCheckpointCompleted = false;
    const report = (executionContextId: number, payload: string) => {
      if (bindingRemoved) return;
      const event = JSON.parse(payload);
      if (event.type === 'field' && (openEditor || slotEditor)) editorValues.push(event.value);
      cdp.events.emit('Runtime.bindingCalled', {
        name: '__foliomeLoginObservation',
        executionContextId,
        payload,
      });
      if (captures === 1 && event.type === 'field') lateFieldDelivered = true;
    };
    const fields: LoginField[][] = [[], []];
    const scan: Array<() => void> = [];
    let disconnected = 0;
    let historyReads = 0;
    let captures = 0;
    const childUrl = new URL('/child', url).href;
    const worlds = ids.map((id, index) =>
      createContext({
        location: new URL(index === 0 ? url : childUrl),
        document: {
          documentElement: {},
          createTreeWalker(scope: object) {
            const remaining: object[] = [...fields[index]];
            if (index === 0 && scope === shadow && openEditor) remaining.push(editor);
            if (index === 0 && scope !== shadow && (openEditor || slotEditor)) {
              remaining.push(host);
              if (slotEditor) remaining.push(editor);
            }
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
          observe(scope: object, options: MutationObserverInit) {
            assert.equal(subscriptions.has(scope), false);
            subscriptions.set(scope, options);
          }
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
          const documentResponse = identity.send(method, params);
          if (documentResponse) return documentResponse;
          if (method === 'DOM.getDocument' && (openEditor || slotEditor)) {
            const node = { nodeType: 1, backendNodeId: editorBackendId };
            const shadowRoot = {
              nodeType: 11,
              backendNodeId: rootBackendId * 100 + 50,
              shadowRootType: 'open',
              children: openEditor ? [node] : [],
            };
            return {
              root: {
                nodeType: 9,
                backendNodeId: rootBackendId + (state === 'different-preflight-document' ? 1 : 0),
                children: [
                  {
                    nodeType: 1,
                    backendNodeId: rootBackendId * 100 + 1,
                    children: [
                      {
                        nodeType: 1,
                        backendNodeId: rootBackendId * 100 + 2,
                        children: [
                          {
                            nodeType: 1,
                            backendNodeId: rootBackendId * 100 + 4,
                            shadowRoots: host.shadowRoot ? [shadowRoot] : [],
                            children: slotEditor ? [node] : [],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            };
          }
          if (method === 'Page.getFrameTree')
            return {
              frameTree: {
                frame: { id: 'root', url },
                childFrames: [{ frame: { id: 'child', url: childUrl } }],
              },
            };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            for (const [index, frameId] of ['root', 'child'].entries()) {
              cdp.events.emit('Runtime.executionContextCreated', {
                context: {
                  id: ids[index],
                  uniqueId: uniqueIds[index],
                  name: params?.worldName,
                  origin: new URL(url).origin,
                  auxData: { frameId },
                },
              });
              runInContext(String(params?.source), worlds[index]);
            }
          }
          if (method === 'Runtime.removeBinding') {
            assert.equal(captures, 1);
            assert.equal(cdp.events.listenerCount('Runtime.bindingCalled'), 0);
            bindingRemoved = true;
            return {};
          }
          if (method === 'DOMSnapshot.captureSnapshot') {
            captures++;
            assert.equal(bindingRemoved, false);
            assert.equal(disconnected, 0);
            assert.deepEqual(identity.described, ids);
            assert.equal(identity.objects.size, 0);
            if (state === 'first-field-changed') {
              fields[0].push(new LoginField('text', 'synthetic'));
              scan[0]();
              fields[0].pop();
              // A new checkpoint can mark the document ready again before the response.
              lateCheckpointCompleted = runInContext(
                'globalThis.__foliomeLogin.checkpoint()',
                root,
              );
            }
            if (state === 'open-editor-changed') {
              assert.deepEqual(
                { ...subscriptions.get(shadow) },
                {
                  subtree: true,
                  childList: true,
                  attributes: true,
                  characterData: true,
                },
              );
              editor.textContent = 'SyntheticUpdated';
              scan[0]();
              lateCheckpointCompleted = runInContext(
                'globalThis.__foliomeLogin.checkpoint()',
                root,
              );
            }
            if (state === 'uncovered-open-editor') {
              assert.equal(subscriptions.has(shadow), false);
              host.shadowRoot = shadow;
            }
            const frames: Parameters<typeof nativeSnapshot>[0] = [
              {
                id: 'root',
                url,
                backendNodeId: documentBackendId(ids[0]),
                nodes: [
                  ...(state === 'first-login-active' ? [password] : []),
                  {
                    name: 'IFRAME',
                    parent: 2,
                    ...(state !== 'missing-child' && state !== 'missing-child-link'
                      ? { child: 1 }
                      : {}),
                    ...(state === 'hidden-child' ? { styles: null } : {}),
                  },
                  ...(openEditor || slotEditor
                    ? [
                        { name: 'DIV', parent: 2, attrs: { contenteditable: 'true' } },
                        ...(slotEditor ? [{ name: 'SLOT', parent: 4, shadow: 'open' }] : []),
                        {
                          name: 'DIV',
                          parent: slotEditor ? 5 : 4,
                          shadow: slotEditor ? undefined : 'open',
                          attrs: { contenteditable: 'true' },
                        },
                        { name: '#text', parent: slotEditor ? 6 : 5, nodeValue: 'SyntheticFlat' },
                      ]
                    : []),
                ],
              },
            ];
            if (state !== 'missing-child')
              frames.push({
                id: 'child',
                url: childUrl,
                backendNodeId:
                  documentBackendId(ids[1]) + (state === 'child-backend-id-mismatch' ? 1 : 0),
                nodes: state === 'child-login-active' || state === 'hidden-child' ? [password] : [],
              });
            return nativeSnapshot(frames);
          }
          if (method === 'Runtime.evaluate') {
            const expression = String(params?.expression);
            if (expression === 'globalThis.__foliomeLogin?.stop()') {
              assert.equal(bindingRemoved, true);
              assert.equal(params?.contextId, undefined);
              const index = uniqueIds.indexOf(String(params?.uniqueContextId));
              assert.ok(index >= 0);
              return { result: { value: runInContext(expression, worlds[index]) } };
            }
            const index = ids.indexOf(Number(params?.contextId));
            assert.ok(index >= 0);
            if (
              index === 1 &&
              expression.includes('?.prepareFinish(') &&
              state === 'first-login-active'
            )
              fields[0].push(new LoginField('password'));
            if (expression.includes('?.finishHistory(')) {
              historyReads++;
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
        assert.equal(historyReads, 0);
        assert.equal(captures, 0);
      } else {
        if (
          state === 'clear' ||
          state === 'hidden-child' ||
          state === 'known-open-editor' ||
          state === 'known-slot-editor'
        ) {
          assert.equal(await collector.finishLoginObservation(), 'finished');
          if (openEditor || slotEditor) {
            assert.deepEqual(editorValues, ['SyntheticOriginal']);
            assert.equal(
              collector.eventAddress(new URL('/SyntheticOriginal/SyntheticFlat', url).href).path,
              '/[секрет]/SyntheticFlat',
            );
          }
          assert.equal(bindingRemoved, false);
          assert.equal(disconnected, 0);
          assert.equal(cdp.events.listenerCount('Runtime.bindingCalled'), 0);
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(bindingRemoved, true);
          assert.equal(disconnected, 2);
        } else {
          await assert.rejects(collector.finishLoginObservation(), { message: 'internal' });
          assert.equal(bindingRemoved, false);
          assert.equal(disconnected, 0);
        }
        assert.equal(historyReads, 1);
        assert.equal(captures, 1);
        if (state === 'first-field-changed' || state === 'open-editor-changed') {
          assert.equal(lateFieldDelivered, true);
          assert.equal(lateCheckpointCompleted, true);
        }
        if (state === 'open-editor-changed')
          assert.deepEqual(editorValues, ['SyntheticOriginal', 'SyntheticUpdated']);
      }
    } finally {
      await collector.close();
    }
  });
}
