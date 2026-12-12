const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { EventEmitter }: typeof import('node:events') = require('node:events');
const { test }: typeof import('node:test') = require('node:test');
const { createContext, runInContext }: typeof import('node:vm') = require('node:vm');
const {
  mkdtemp,
  readFile,
  readdir,
  rm,
}: typeof import('node:fs/promises') = require('node:fs/promises');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');

const sourceUrl = 'https://source.example/';
const submitUrl = new URL('/sign-in', sourceUrl).href;
const returnUrl = new URL('/home', sourceUrl).href;
const ownerOrigin = 'https://foliome-owner.invalid';
const confirmationPath = '/preparation/login-complete';

type Binding = import('../../../core/adapters/browser/collect-dom.ts').LoginSubmission;
type OwnerContext = Parameters<
  typeof import('../../../core/adapters/ui/owner-window.ts').attachOwnerWindow
>[0]['context'];

class Input {
  readonly type: string;
  readonly autocomplete: string;
  readonly visible: boolean;
  value = '';
  form?: Form;
  constructor(type: string, autocomplete = '', visible = true) {
    this.type = type;
    this.autocomplete = autocomplete;
    this.visible = visible;
  }
  checkVisibility() {
    return this.visible;
  }
  getClientRects() {
    return [{ width: 10, height: 10 }];
  }
  matches() {
    return false;
  }
}

class FixtureNode {
  private readonly document?: object;
  private readonly submitListeners = new Set<(event: object) => void>();
  constructor(document?: object) {
    this.document = document;
  }
  get ownerDocument() {
    return this.document;
  }
  get isConnected() {
    return true;
  }
  addEventListener(_type: string, listener: (event: object) => void) {
    this.submitListeners.add(listener);
  }
  removeEventListener(_type: string, listener: (event: object) => void) {
    this.submitListeners.delete(listener);
  }
  dispatchSubmit(event: object) {
    for (const listener of this.submitListeners) listener(event);
  }
  get submitListenerCount() {
    return this.submitListeners.size;
  }
}

class Form extends FixtureNode {
  private readonly controls: Input[];
  submissionMethod = 'post';
  constructor(controls: Input[], ownerDocument?: object) {
    super(ownerDocument);
    this.controls = controls;
    for (const element of controls) element.form = this;
  }
  get elements() {
    return this.controls;
  }
  get method() {
    return this.submissionMethod;
  }
  get target() {
    return '';
  }
  get action() {
    return submitUrl;
  }
}

class Button {
  readonly form: Form;
  readonly type: string;
  readonly visible: boolean;
  readonly disabled: boolean;
  constructor(form: Form, type = 'submit', visible = true, disabled = false) {
    this.form = form;
    this.type = type;
    this.visible = visible;
    this.disabled = disabled;
  }
  checkVisibility() {
    return this.visible;
  }
  getClientRects() {
    return [{ width: 10, height: 10 }];
  }
  hasAttribute() {
    return false;
  }
  matches(selector: string) {
    return selector === ':disabled' && this.disabled;
  }
}

class EditEvent {}

function sourceBrowser(
  options: { holdInitialCheckpoint?: boolean; failInitialScan?: boolean } = {},
) {
  const timeOrigin = 1_800_000_000_000;
  let time = 0;
  const cdp = new EventEmitter();
  let frame: { id: string; url: string; urlFragment?: string; loaderId: string } = {
    id: 'root',
    url: 'about:blank',
    loaderId: 'blank',
  };
  let contextId = 0;
  let script: Record<string, unknown> | undefined;
  let world: ReturnType<typeof createContext>;
  let source: ReturnType<typeof installWorld>;
  let beforeLoginActive: (() => Promise<void>) | undefined;
  let heldSubmission: Array<() => void> | undefined;
  let initialCheckpoint: (() => void) | undefined;

  function installWorld({ source, worldName }: Record<string, unknown>, fields: Input[]) {
    const id = ++contextId;
    const location = new URL(frame.url + (frame.urlFragment ?? ''));
    const captureListeners = new Map<string, Set<(event: object) => void>>();
    const bubbleListeners = new Map<string, Set<(event: object) => void>>();
    const timers: (() => void)[] = [];
    const activation = { isActive: false };
    let scan = () => {};
    let onNavigate: ((event: object) => void) | undefined;
    const document = Object.assign(new FixtureNode(), {
      documentElement: {},
      createTreeWalker() {
        if (options.failInitialScan) throw new Error('synthetic scan failure');
        const controls = [...fields];
        return { nextNode: () => controls.shift() };
      },
    });
    world = createContext({
      location,
      length: 0,
      navigator: { userActivation: activation },
      HTMLInputElement: Input,
      HTMLTextAreaElement: class {},
      HTMLButtonElement: Button,
      HTMLFormElement: Form,
      Node: FixtureNode,
      InputEvent: EditEvent,
      performance: { timeOrigin, now: () => time },
      URL,
      navigation: {
        addEventListener(_type: string, handler: (event: object) => void) {
          onNavigate = handler;
        },
        removeEventListener() {},
      },
      NodeFilter: { SHOW_ELEMENT: 1 },
      document,
      addEventListener(type: string, handler: (event: object) => void, capture = false) {
        const listeners = capture ? captureListeners : bubbleListeners;
        const handlers = listeners.get(type) ?? new Set<(event: object) => void>();
        handlers.add(handler);
        listeners.set(type, handlers);
      },
      removeEventListener(type: string, handler: (event: object) => void, capture = false) {
        const listeners = capture ? captureListeners : bubbleListeners;
        listeners.get(type)?.delete(handler);
      },
      MutationObserver: class {
        constructor(callback: () => void) {
          scan = callback;
        }
        observe() {}
        disconnect() {}
      },
      setInterval() {},
      clearInterval() {},
      setTimeout: (callback: () => void) => timers.push(callback),
      queueMicrotask,
      __foliomeLoginObservation(payload: string) {
        const deliver = () =>
          cdp.emit('Runtime.bindingCalled', {
            name: '__foliomeLoginObservation',
            executionContextId: id,
            payload,
          });
        if (options.holdInitialCheckpoint && JSON.parse(payload).type === 'initial-checkpoint') {
          initialCheckpoint = deliver;
        } else if (heldSubmission && JSON.parse(payload).type.startsWith('login-')) {
          heldSubmission.push(deliver);
        } else deliver();
      },
    });
    Object.assign(world, { window: world, top: world });
    cdp.emit('Runtime.executionContextCreated', {
      context: { id, name: worldName, origin: location.origin, auxData: { frameId: frame.id } },
    });
    runInContext(String(source), world);
    const windowTarget: object = runInContext('window', world);
    const form = new Form(fields, document);
    return {
      activation,
      scan,
      form,
      pendingSubmitListeners() {
        return (
          form.submitListenerCount +
          document.submitListenerCount +
          (bubbleListeners.get('submit')?.size ?? 0)
        );
      },
      dispatch(
        type: string,
        target: object,
        init: Record<string, unknown> = {},
        edit = type === 'input',
      ) {
        const event = edit ? new EditEvent() : {};
        const submitForm = type === 'submit' && target instanceof Form ? target : undefined;
        const path = submitForm ? [submitForm, document, windowTarget] : [target];
        const dispatched = Object.assign(event, {
          type,
          target,
          isTrusted: true,
          eventPhase: 1,
          currentTarget: windowTarget as object | null,
          cancelBubble: false,
          defaultPrevented: false,
          composedPath: () => path,
          ...init,
        });
        if (init.stoppedBeforeObserver) return dispatched;
        for (const listener of captureListeners.get(type) ?? []) listener(dispatched);
        if (init.stoppedInCapture) dispatched.cancelBubble = true;
        time += 4;
        if (submitForm && !dispatched.cancelBubble) {
          dispatched.currentTarget = submitForm;
          dispatched.eventPhase = 2;
          if (init.preventedByPage) dispatched.defaultPrevented = true;
          if (init.stoppedByPage) dispatched.cancelBubble = true;
          submitForm.dispatchSubmit(dispatched);
          if (!dispatched.cancelBubble) {
            dispatched.currentTarget = document;
            dispatched.eventPhase = 3;
            if (init.preventedByAncestor) dispatched.defaultPrevented = true;
            if (init.stoppedByAncestor) dispatched.cancelBubble = true;
            document.dispatchSubmit(dispatched);
          }
        }
        if (!dispatched.cancelBubble) {
          dispatched.currentTarget = windowTarget;
          dispatched.eventPhase = 3;
          for (const listener of bubbleListeners.get(type) ?? []) listener(dispatched);
        }
        dispatched.eventPhase = 0;
        dispatched.currentTarget = null;
        return dispatched;
      },
      changeFragment(fragment: string) {
        location.hash = fragment;
        frame = { ...frame, urlFragment: location.hash };
        cdp.emit('Page.navigatedWithinDocument', {
          frameId: frame.id,
          url: location.href,
          navigationType: 'fragment',
        });
      },
      navigate(sourceElement?: Form | Button, init: Record<string, unknown> = {}) {
        const controller = new AbortController();
        onNavigate?.({
          sourceElement,
          isTrusted: true,
          userInitiated: true,
          navigationType: 'push',
          destination: { sameDocument: false, url: submitUrl },
          signal: controller.signal,
          ...init,
        });
        return controller;
      },
      expireTask() {
        for (const callback of timers.splice(0)) callback();
      },
    };
  }

  const port = Object.assign(cdp, {
    async detach() {},
    async send(method: string, params?: Record<string, unknown>) {
      const backendNodeId = contextId * 10;
      const root = { nodeType: 9, backendNodeId };
      switch (method) {
        case 'Page.getFrameTree':
          return { frameTree: { frame } };
        case 'Page.addScriptToEvaluateOnNewDocument':
          script = params;
          if (script && frame.url === sourceUrl) source = installWorld(script, [password]);
          return { identifier: 'script' };
        case 'Runtime.evaluate': {
          if (params?.contextId !== undefined) assert.equal(params.contextId, contextId);
          const expression = String(params?.expression);
          if (expression === 'document') return { result: { objectId: 'document' } };
          const value = runInContext(expression, world);
          if (expression.includes('?.loginActive(') && beforeLoginActive) {
            const pause = beforeLoginActive;
            beforeLoginActive = undefined;
            await pause();
          }
          return { result: { value } };
        }
        case 'DOM.getDocument':
          return { root };
        case 'DOM.describeNode':
          return { node: root };
        case 'DOMSnapshot.captureSnapshot': {
          const empty = { index: [], value: [] };
          return {
            strings: [
              frame.id,
              frame.url + (frame.urlFragment ?? ''),
              '#document',
              'HTML',
              'visible',
              '1',
            ],
            documents: [
              {
                frameId: 0,
                documentURL: 1,
                nodes: {
                  parentIndex: [-1, 0],
                  nodeName: [2, 3],
                  nodeType: [9, 1],
                  nodeValue: [-1, -1],
                  backendNodeId: [backendNodeId, backendNodeId + 1],
                  attributes: [[], []],
                  shadowRootType: empty,
                  inputValue: empty,
                  textValue: empty,
                  contentDocumentIndex: empty,
                },
                layout: {
                  nodeIndex: [0, 1],
                  styles: [[], [4, 5, 4]],
                  bounds: [
                    [0, 0, 10, 10],
                    [0, 0, 10, 10],
                  ],
                },
              },
            ],
          };
        }
        case 'Page.enable':
        case 'Page.removeScriptToEvaluateOnNewDocument':
        case 'Runtime.enable':
        case 'Runtime.addBinding':
        case 'Runtime.removeBinding':
        case 'Runtime.releaseObject':
        case 'Network.enable':
        case 'Network.setBypassServiceWorker':
        case 'Fetch.enable':
        case 'Target.setAutoAttach':
          return {};
        default:
          assert.fail(`unexpected synthetic CDP command: ${method}`);
      }
    },
  });
  const password = new Input('password');
  function commit(url: string, loaderId: string, fields: Input[] = []) {
    if (contextId) cdp.emit('Runtime.executionContextDestroyed', { executionContextId: contextId });
    frame = { id: frame.id, url, loaderId };
    cdp.emit('Page.frameNavigated', { frame });
    if (script) source = installWorld(script, fields);
  }
  function start(url: string, loaderId: string) {
    cdp.emit('Page.frameStartedNavigating', {
      frameId: frame.id,
      url,
      loaderId,
      navigationType: 'differentDocument',
    });
  }
  function request(url: string, method: string, loaderId: string, redirect = false) {
    cdp.emit('Network.requestWillBeSent', {
      frameId: frame.id,
      loaderId,
      requestId: loaderId,
      type: 'Document',
      request: { url, method },
      ...(redirect && { redirectResponse: {} }),
    });
  }
  return {
    port,
    password,
    commit,
    start,
    request,
    fetchPost(url = submitUrl, id = 'exchange', options: { lag?: number; loader?: string } = {}) {
      const wallTime = time + (options.lag ?? -2);
      cdp.emit('Network.requestWillBeSent', {
        frameId: frame.id,
        loaderId: options.loader ?? frame.loaderId,
        requestId: id,
        type: 'Fetch',
        initiator: { type: 'script' },
        hasUserGesture: true,
        request: { url, method: 'POST' },
        timestamp: wallTime / 1000,
        wallTime: (timeOrigin + wallTime) / 1000,
      });
    },
    fetchResponse(id = 'exchange', status = 200, observedAt = 25) {
      cdp.emit('Network.responseReceived', {
        frameId: frame.id,
        loaderId: 'original',
        requestId: id,
        type: 'Fetch',
        response: { url: submitUrl, status },
        timestamp: observedAt / 1000,
      });
    },
    fetchFinished(id = 'exchange') {
      cdp.emit('Network.loadingFinished', { requestId: id, timestamp: 0.028 });
    },
    fetchFailed(errorText = 'net::ERR_ABORTED') {
      cdp.emit('Network.loadingFailed', {
        requestId: 'exchange',
        type: 'Fetch',
        errorText,
      });
    },
    advance(to: number) {
      time = to;
    },
    beginScriptReturn(loaderId = 'returned') {
      cdp.emit('Page.frameRequestedNavigation', {
        frameId: frame.id,
        reason: 'scriptInitiated',
        url: returnUrl,
        disposition: 'currentTab',
      });
      start(returnUrl, loaderId);
      cdp.emit('Network.requestWillBeSent', {
        frameId: frame.id,
        loaderId,
        requestId: loaderId,
        type: 'Document',
        initiator: { type: 'script' },
        request: { url: returnUrl, method: 'GET' },
        timestamp: 0.045,
      });
    },
    get source() {
      return source;
    },
    requested(url = submitUrl) {
      cdp.emit('Page.frameRequestedNavigation', {
        frameId: frame.id,
        reason: 'formSubmissionPost',
        url,
        disposition: 'currentTab',
      });
    },
    holdSubmissionBindings() {
      const bindings: Array<() => void> = [];
      heldSubmission = bindings;
      return () => {
        heldSubmission = undefined;
        assert.equal(bindings.length, 2);
        for (const deliver of bindings) deliver();
      };
    },
    releaseInitialCheckpoint() {
      assert.ok(initialCheckpoint, 'the observer sent its initial checkpoint');
      initialCheckpoint();
      initialCheckpoint = undefined;
    },
    pauseLoginRead(pause: () => Promise<void>) {
      beforeLoginActive = pause;
    },
  };
}

async function observe(
  run: (
    fixture: ReturnType<typeof sourceBrowser>['source'] & {
      password: Input;
      manual: () => boolean;
      commit: ReturnType<typeof sourceBrowser>['commit'];
      takeLoginNavigation: (
        url?: string,
        method?: 'GET' | 'POST',
        loader?: string,
        number?: number,
      ) => boolean;
      evidence: Binding[];
    },
  ) => void,
) {
  const { prepareDomCollector } = await import('../../../core/adapters/browser/collect-dom.ts');
  const browser = sourceBrowser();
  browser.commit(sourceUrl, 'original');
  const evidence: Binding[] = [];
  const collector = await prepareDomCollector(browser.port, {
    sourceHost: new URL(sourceUrl).hostname,
    onLoginSubmission: (entry) => evidence.push(entry),
  });
  try {
    run({
      ...browser.source,
      password: browser.password,
      commit: browser.commit,
      evidence,
      manual: () => collector.loginObservations().manualInputSeen,
      takeLoginNavigation: (url = submitUrl, method = 'POST', loader = 'original', number = 1) =>
        collector.takeLoginNavigation(url, method, loader, number),
    });
  } finally {
    await collector.close();
  }
}

for (const [type, autocomplete] of [
  ['password', ''],
  ['text', 'section-signin one-time-code'],
  ['text', 'username'],
]) {
  test(`ручной вход отмечается после доверенного ввода в поле ${autocomplete || type}`, async () => {
    await observe(({ dispatch, manual }) => {
      const field = new Input(type, autocomplete);
      field.value = 'synthetic';
      dispatch('input', field);
      assert.equal(manual(), true);
    });
  });
}

test('ручной вход отмечается при доверенном действии на видимой кнопке отправки', async () => {
  await observe(({ dispatch, manual }) => {
    dispatch('click', new Button(new Form([new Input('text', 'username')])));
    assert.equal(manual(), true);
  });
});

test('косвенные признаки и неподходящие элементы сами по себе не отмечают ручной вход', async () => {
  await observe(({ password, dispatch, scan, activation, manual }) => {
    const form = new Form([password]);
    password.value = 'synthetic';
    scan();
    dispatch('pointerdown', {});
    dispatch('click', {});
    dispatch('keydown', password);
    dispatch('input', new Input('text'));
    dispatch('input', new Input('password', '', false));
    dispatch('input', password, { isTrusted: false });
    dispatch('input', password, {}, false);
    dispatch('submit', form);
    activation.isActive = true;
    dispatch('submit', form);
    dispatch('click', new Button(form, 'button'));
    dispatch('click', new Button(form, 'submit', false));
    dispatch('click', new Button(form, 'submit', true, true));
    dispatch('click', new Button(form), { isTrusted: false });
    dispatch('click', new Button(new Form([new Input('text')])));
    assert.equal(manual(), false);
  });
});

test('traces observer readiness and one manual evidence outcome per context and generation', async () => {
  const { prepareDomCollector } = await import('../../../core/adapters/browser/collect-dom.ts');
  const main = { document: 1, context: 1, scope: 'main' };
  const stages = [
    'observer-waiting',
    'observer-ready',
    'observer-unavailable',
    'manual-missing',
    'edit-only',
    'manual-input',
    'manual-click',
    'manual-enter',
    'manual-accepted',
    'manual-repeat',
  ];
  const checks: (() => void)[] = [];

  for (const kind of ['input', 'click', 'enter', 'unavailable', 'rejected-checkpoint'] as const) {
    const diagnostics: { reason: string }[] = [];
    // The collector port reports semantic rows. The installed application adds the sequence.
    const config = {
      sourceHost: new URL(sourceUrl).hostname,
      onLoginDiagnostic: (event: { reason: string }) => diagnostics.push(event),
    };
    const browser = sourceBrowser({
      holdInitialCheckpoint: kind === 'input' || kind === 'rejected-checkpoint',
      failInitialScan: kind === 'unavailable',
    });
    browser.commit(sourceUrl, 'original');
    const collector = await prepareDomCollector(browser.port, config);
    const manual = () => collector.loginObservations().manualInputSeen;
    const row = (reason: string) => ({ reason, ...main });
    let from = 0;
    const check = (phase: string, rows: object[]) => {
      const observed = diagnostics.slice(from).filter(({ reason }) => stages.includes(reason));
      checks.push(() =>
        assert.deepEqual(observed, rows, `${kind}/${phase}: collector diagnostics`),
      );
      from = diagnostics.length;
    };
    try {
      assert.equal(manual(), false);
      const installed = diagnostics.filter(({ reason }) => reason === 'observer-installed');
      checks.push(() =>
        assert.deepEqual(
          installed,
          [{ reason: 'observer-installed' }],
          `${kind}: observer installed`,
        ),
      );
      if (kind === 'unavailable') {
        await assert.rejects(collector.checkpointLogin(), { message: 'internal' });
        check('scan failed', [row('observer-waiting'), row('observer-unavailable')]);
        continue;
      }
      if (kind === 'rejected-checkpoint') {
        check('initial checkpoint held', [row('observer-waiting')]);
        browser.source.dispatch('input', browser.password);
        browser.releaseInitialCheckpoint();
        check('affected initial checkpoint rejected', [
          row('manual-input'),
          { ...row('manual-accepted'), manualSource: 'input' },
          row('observer-unavailable'),
        ]);
        continue;
      }
      if (kind === 'input') {
        check('initial checkpoint held', [row('observer-waiting')]);
        browser.releaseInitialCheckpoint();
        check('initial checkpoint delivered', [row('observer-ready')]);
      } else {
        check('initial checkpoint delivered', [row('observer-waiting'), row('observer-ready')]);
      }

      const { dispatch, form } = browser.source;
      dispatch('input', browser.password, { isTrusted: false });
      dispatch('click', new Button(form, 'button'));
      assert.equal(manual(), false);
      check('no eligible report from observer', []);
      const pending: string[] = [];
      assert.equal(
        await collector.finishLoginObservation(
          undefined,
          undefined,
          undefined,
          undefined,
          (reason) => pending.push(reason),
        ),
        'login-pending',
      );
      assert.deepEqual(pending, ['active-login-and-manual-not-current']);
      check('ready without manual evidence', [
        { reason: 'manual-missing', document: 1, manualSource: 'unknown' },
      ]);

      dispatch('change', browser.password);
      assert.equal(manual(), false);
      check('edit without manual evidence', [row('edit-only')]);

      const gesture = () => {
        if (kind === 'click') dispatch('click', new Button(form));
        else if (kind === 'enter') dispatch('keydown', browser.password, { key: 'Enter' });
        else dispatch('input', browser.password);
      };
      gesture();
      assert.equal(manual(), true);
      check('first eligible gesture', [
        row(`manual-${kind}`),
        { ...row('manual-accepted'), manualSource: kind },
      ]);
      gesture();
      gesture();
      assert.equal(manual(), true);
      check('repeated gesture', [row('manual-repeat')]);
    } finally {
      await collector.close();
    }
  }

  for (const check of checks) check();
});

test('свидетельство текущей отправки связано с запросом и расходуется один раз', async () => {
  await observe(({ form, password, dispatch, navigate, takeLoginNavigation, evidence }) => {
    const button = new Button(form);
    dispatch('input', password);
    dispatch('click', button);
    dispatch('submit', form, { submitter: button });
    assert.equal(takeLoginNavigation(), false);
    navigate(button);
    assert.deepEqual(
      evidence.map(({ type }) => type),
      ['login-submit', 'login-navigation'],
    );
    assert.equal(takeLoginNavigation(returnUrl), false);
    assert.equal(takeLoginNavigation(submitUrl, 'GET'), false);
    assert.equal(takeLoginNavigation(submitUrl, 'POST', 'previous'), false);
    assert.equal(takeLoginNavigation(submitUrl, 'POST', 'original', 2), false);
    assert.equal(takeLoginNavigation(), true);
    assert.equal(takeLoginNavigation(), false);
    navigate(button);
    assert.equal(takeLoginNavigation(), false);
  });
});

for (const invalid of [
  'untrusted',
  'same-document',
  'aborted',
  'canceled-submit',
  'expired',
  'replaced',
] as const) {
  test(`наблюдатель не переносит свидетельство формы: ${invalid}`, async () => {
    await observe(({ form, dispatch, navigate, commit, expireTask, takeLoginNavigation }) => {
      const button = new Button(form);
      dispatch('click', button);
      dispatch('submit', form, {
        submitter: button,
        defaultPrevented: invalid === 'canceled-submit',
      });
      if (invalid === 'expired') expireTask();
      if (invalid === 'replaced') commit(returnUrl, 'replacement');
      const navigation = navigate(button, {
        isTrusted: invalid !== 'untrusted',
        destination: { sameDocument: invalid === 'same-document', url: submitUrl },
      });
      if (invalid === 'aborted') navigation.abort();
      assert.equal(takeLoginNavigation(), false);
    });
  });
}

type CreateKernel = typeof import('../../../core/main.ts').createInstalledKernel;

async function installedBrowser(
  t: import('node:test').TestContext,
  createKernel: CreateKernel,
  debug = false,
) {
  const browser = sourceBrowser();
  const ownerFrame = {};
  let ownerRoute: Parameters<OwnerContext['route']>[1];
  async function ownerRequest(
    method: 'GET' | 'POST',
    path: string,
    body?: string,
  ): Promise<string | null> {
    const page: { body: string | null } = { body: null };
    await ownerRoute({
      request: () => ({
        url: () => ownerOrigin + path,
        method: () => method,
        frame: () => ownerFrame,
        isNavigationRequest: () => true,
        allHeaders: async () => ({
          origin: ownerOrigin,
          'content-type': 'application/x-www-form-urlencoded',
        }),
        postDataBuffer: () => (body === undefined ? null : Buffer.from(body)),
      }),
      async abort() {},
      async fulfill(response) {
        assert.equal(response.status, 200);
        page.body = response.body;
      },
    });
    return page.body;
  }
  let owner = true;
  const runProcess = t.mock.fn(async () => ({
    started: true as const,
    finished: new Promise<number>(() => {}),
    stop() {},
  }));
  const directory = await mkdtemp(join(tmpdir(), 'foliome-manual-login-'));
  const kernel = createKernel({
    paths: {
      home: directory,
      app: directory,
      data: directory,
      channel: directory,
      socket: join(directory, 'socket'),
      database: join(directory, 'test.sqlite'),
      sshConfig: join(directory, 'synthetic-ssh-config'),
    },
    source: {
      url: sourceUrl,
      sessionId: 'session',
      sourceId: 'source',
      accessId: 'access',
      instruction: 'synthetic preparation',
    },
    ownerName: 'synthetic-owner',
    executorUid: 123,
    configureSocket: async () => assert.fail('socket is replaced by the unit port'),
    observeMacOS: async () => ({
      permissions: { home: true, app: true, data: true, channel: true, socket: true },
      adminMembers: ['root', 'synthetic-owner'],
      canary: 'refused',
    }),
    runProcess,
    async launchChrome() {
      const isOwner = owner;
      owner = false;
      let connected = true;
      return {
        isConnected: () => connected,
        async close() {
          connected = false;
        },
        async newContext() {
          return {
            async close() {},
            async route(_url, route) {
              if (isOwner) ownerRoute = route;
            },
            async routeWebSocket() {},
            async newCDPSession() {
              return browser.port as unknown as import('playwright-core').CDPSession;
            },
            async newPage() {
              const events = new EventEmitter();
              return {
                on: events.on.bind(events),
                mainFrame: () => (isOwner ? ownerFrame : {}),
                async close() {},
                async goto() {
                  if (isOwner) events.emit('load');
                  else {
                    browser.start(sourceUrl, 'original');
                    browser.request(sourceUrl, 'GET', 'original');
                    browser.commit(sourceUrl, 'original', [browser.password]);
                  }
                  return null;
                },
              };
            },
          };
        },
      };
    },
  });
  t.after(async () => {
    try {
      const opened = await kernel.catch(() => undefined);
      await opened?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const opened = await kernel;
  if (debug) {
    assert.ok(await ownerRequest('POST', '/diagnostics/log-level', 'level=debug'));
  }
  await opened.openSource();
  return {
    ...browser,
    get source() {
      return browser.source;
    },
    workerStarts: () => runProcess.mock.callCount(),
    async confirmationBody() {
      const page = await ownerRequest('GET', '/');
      assert.ok(page);
      const body = new URLSearchParams();
      for (const name of ['sessionId', 'nonce']) {
        const match: RegExpExecArray | null = new RegExp(`name="${name}" value="([^"]+)"`).exec(
          page,
        );
        assert.ok(match?.[1]);
        body.set(name, match[1]);
      }
      return body.toString();
    },
    post: (body: string) => ownerRequest('POST', confirmationPath, body),
    async savedLoginDiagnostics() {
      await opened.close();
      const logs = join(directory, 'logs');
      const rows: Record<string, unknown>[] = [];
      for (const file of (await readdir(logs)).filter((name) => name.endsWith('.jsonl')).sort()) {
        for (const line of (await readFile(join(logs, file), 'utf8')).trim().split('\n')) {
          const row = JSON.parse(line) as Record<string, unknown>;
          if (row.operation === 'login-diagnostic') rows.push(row);
        }
      }
      return rows;
    },
  };
}

function beginFormReturn(
  browser: Awaited<ReturnType<typeof installedBrowser>>,
  order: 'observed' | 'dom-first' | 'cdp-first' | 'unconfirmed' = 'observed',
  request = { url: submitUrl, method: 'POST' },
) {
  const release = order === 'cdp-first' ? browser.holdSubmissionBindings() : undefined;
  const { dispatch, form, navigate } = browser.source;
  const button = new Button(form);
  browser.password.value = 'synthetic';
  dispatch('input', browser.password);
  if (order !== 'unconfirmed') dispatch('click', button);
  dispatch('submit', form, { submitter: button });
  if (order === 'dom-first') navigate();
  browser.requested();
  if (order !== 'dom-first') navigate(button);
  browser.start(submitUrl, 'returned');
  browser.request(request.url, request.method, 'returned');
  browser.request(returnUrl, 'GET', 'returned', true);
  release?.();
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

test('distinguishes first manual evidence, expiry and cancellation by observed cause', async (t) => {
  const system: typeof import('../../../core/adapters/system/darwin.ts') = require('../../../core/adapters/system/darwin.ts');
  t.mock.method(system, 'openSystemSocket', async () => ({ ok: true, async close() {} }));
  const {
    createInstalledKernel,
  }: typeof import('../../../core/main.ts') = require('../../../core/main.ts');
  const {
    navigationDeadlineMs,
  }: typeof import('../../../core/adapters/browser/collect-dom.ts') = require('../../../core/adapters/browser/collect-dom.ts');

  async function confirmAndRead(
    browser: Awaited<ReturnType<typeof installedBrowser>>,
    body: string,
    result: 'ok' | 'pending',
  ) {
    const page = await browser.post(body);
    assert.ok(page);
    if (result === 'ok') assert.doesNotMatch(page, /Вход завершён, продолжить/);
    else assert.match(page, /Завершите вход в окне источника/);
    await nextTurn();
    assert.equal(browser.workerStarts(), result === 'ok' ? 1 : 0);

    const rows = await browser.savedLoginDiagnostics();
    assert.equal(rows[0]?.reason, 'begin');
    assert.equal(rows.at(-1)?.reason, 'confirmation-result');
    assert.equal(rows.at(-1)?.result, result);
    return rows;
  }

  for (const source of ['input', 'click', 'enter'] as const) {
    await t.test(`first manual evidence: ${source}`, async (t) => {
      const browser = await installedBrowser(t, createInstalledKernel, true);
      const body = await browser.confirmationBody();
      const newGeneration = source === 'enter';
      if (newGeneration) browser.commit(sourceUrl, 'second-login-document', [browser.password]);
      const { dispatch, form } = browser.source;
      dispatch('input', browser.password, { isTrusted: false });
      if (source === 'input') dispatch('input', browser.password);
      else if (source === 'click') dispatch('click', new Button(form));
      else dispatch('keydown', browser.password, { key: 'Enter' });
      beginFormReturn(browser);
      browser.commit(returnUrl, 'returned');

      const rows = await confirmAndRead(browser, body, 'ok');
      const readyRows = rows.filter(({ reason }) => reason === 'observer-ready');
      const ready = readyRows[newGeneration ? 1 : 0];
      assert.ok(ready);
      if (newGeneration) {
        assert.ok(readyRows[0]);
        assert.notEqual(ready.document, readyRows[0].document);
      }
      assert.deepEqual(
        rows
          .filter(({ reason }) => reason === 'manual-accepted')
          .map(({ manualSource, document, context, scope }) => ({
            manualSource,
            document,
            context,
            scope,
          })),
        [{ manualSource: source, document: ready.document, context: ready.context, scope: 'main' }],
        'the persisted accepted row keeps the first source and its observing generation',
      );
    });
  }

  await t.test('suppressed input leaves the manual source unknown', async (t) => {
    const browser = await installedBrowser(t, createInstalledKernel, true);
    const body = await browser.confirmationBody();
    browser.source.dispatch('input', browser.password, { stoppedBeforeObserver: true });

    const rows = await confirmAndRead(browser, body, 'pending');
    const ready = rows.find(({ reason }) => reason === 'observer-ready');
    assert.ok(ready);
    assert.deepEqual(
      rows
        .filter(
          ({ reason }) =>
            typeof reason === 'string' &&
            [
              'manual-input',
              'manual-click',
              'manual-enter',
              'manual-accepted',
              'manual-missing',
            ].includes(reason),
        )
        .map(({ reason, document, manualSource }) => ({ reason, document, manualSource })),
      [{ reason: 'manual-missing', document: ready.document, manualSource: 'unknown' }],
      'a ready observer records missing evidence without inferring an undelivered gesture',
    );
  });

  for (const scenario of [
    {
      branch: 'observer expiry',
      reason: 'attempt-expired',
      decision: 'before-commit',
      expirySource: 'observer',
    },
    {
      branch: 'kernel expiry',
      reason: 'attempt-expired',
      decision: 'after-commit',
      expirySource: 'kernel',
    },
    {
      branch: 'prevented submission',
      reason: 'attempt-reset',
      decision: 'form-cancelled',
      cancelCause: 'submit-prevented',
    },
    {
      branch: 'replacement form',
      reason: 'attempt-reset',
      decision: 'form-cancelled',
      cancelCause: 'form-replaced',
    },
    {
      branch: 'document replacement',
      reason: 'attempt-reset',
      decision: 'document-replaced',
      cancelCause: 'document-or-context-reset',
    },
    {
      branch: 'abort without a cause',
      reason: 'attempt-reset',
      decision: 'form-cancelled',
      cancelCause: 'unknown',
    },
  ] as const) {
    const { branch, ...expected } = scenario;
    await t.test(branch, async (t) => {
      const browser = await installedBrowser(t, createInstalledKernel, true);
      const body = await browser.confirmationBody();
      const { dispatch, form, navigate, expireTask } = browser.source;
      const button = new Button(form);
      dispatch('click', button);
      dispatch('submit', form, {
        submitter: button,
        preventedByPage: branch === 'prevented submission',
      });
      browser.requested();

      switch (branch) {
        case 'observer expiry':
          expireTask();
          break;
        case 'kernel expiry':
          t.mock.timers.enable({ apis: ['setTimeout'] });
          try {
            // Commit the matching request without a navigation binding so the kernel owns expiry.
            browser.start(submitUrl, 'returned');
            browser.request(submitUrl, 'POST', 'returned');
            browser.commit(submitUrl, 'returned');
            t.mock.timers.tick(navigationDeadlineMs);
          } finally {
            t.mock.timers.reset();
          }
          break;
        case 'prevented submission':
          navigate(button);
          break;
        case 'replacement form':
          dispatch('submit', new Form([new Input('password')], form.ownerDocument));
          break;
        case 'document replacement':
          browser.commit(returnUrl, 'replacement');
          break;
        case 'abort without a cause':
          navigate(button).abort();
          break;
      }

      const rows = await confirmAndRead(browser, body, 'pending');
      const candidate = rows.find(({ reason }) => reason === 'native-post');
      assert.ok(candidate);
      const terminals = rows.filter(
        ({ reason, attempt }) =>
          attempt === candidate.attempt &&
          (reason === 'attempt-expired' ||
            reason === 'attempt-reset' ||
            reason === 'attempt-refused' ||
            reason === 'transfer-applied'),
      );
      assert.deepEqual(
        terminals.map((row) =>
          Object.fromEntries(Object.keys(expected).map((field) => [field, row[field]])),
        ),
        [expected],
        'the saved terminal row identifies the observed cause for the same attempt',
      );
    });
  }
});

test('подтверждение владельца привязано к согласованному переходу и актуальному документу', async (t) => {
  const system: typeof import('../../../core/adapters/system/darwin.ts') = require('../../../core/adapters/system/darwin.ts');
  t.mock.method(system, 'openSystemSocket', async () => ({ ok: true, async close() {} }));
  const {
    createInstalledKernel,
  }: typeof import('../../../core/main.ts') = require('../../../core/main.ts');

  for (const order of ['observed', 'dom-first', 'cdp-first'] as const) {
    await t.test(`один POST владельца после связанной отправки: ${order}`, async (t) => {
      const browser = await installedBrowser(t, createInstalledKernel);
      const body = await browser.confirmationBody();
      beginFormReturn(browser, order);
      browser.commit(returnUrl, 'returned');
      const page = await browser.post(body);
      assert.ok(page);
      assert.doesNotMatch(page, /Вход завершён, продолжить/);
      await nextTurn();
      assert.equal(browser.workerStarts(), 1);
      assert.equal(await browser.post(body), null);
      assert.equal(browser.workerStarts(), 1);
    });
  }

  for (const invalid of [
    'unconfirmed',
    'request-method',
    'request-address',
    'wrong-commit',
    'replaced-commit',
  ] as const) {
    await t.test(`POST оставляет допуск закрытым: ${invalid}`, async (t) => {
      const browser = await installedBrowser(t, createInstalledKernel);
      const body = await browser.confirmationBody();
      beginFormReturn(browser, invalid === 'unconfirmed' ? 'unconfirmed' : 'observed', {
        method: invalid === 'request-method' ? 'GET' : 'POST',
        url: invalid === 'request-address' ? returnUrl : submitUrl,
      });
      browser.commit(returnUrl, invalid === 'wrong-commit' ? 'other' : 'returned');
      if (invalid === 'replaced-commit') browser.commit(returnUrl, 'replacement');
      const page = await browser.post(body);
      assert.ok(page);
      assert.match(page, /Завершите вход в окне источника/);
      await nextTurn();
      assert.equal(browser.workerStarts(), 0);
    });
  }

  await t.test('ранний POST не подтверждает документ, вернувшийся во время проверки', async (t) => {
    const browser = await installedBrowser(t, createInstalledKernel);
    const body = await browser.confirmationBody();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    browser.pauseLoginRead(() => {
      entered.resolve();
      return resume.promise;
    });
    const early = browser.post(body);
    await Promise.race([
      entered.promise,
      early.then(() => assert.fail('POST settled before the current document was checked')),
    ]);
    try {
      beginFormReturn(browser);
      browser.commit(returnUrl, 'returned');
    } finally {
      resume.resolve();
    }
    assert.equal(await early, null);
    await nextTurn();
    assert.equal(browser.workerStarts(), 0);
  });

  for (const stage of [
    'complete exchange',
    'delegated submit',
    'direct stopPropagation',
    'delegated stopPropagation',
    'fragment on the returned document',
    'completion timestamp precedes response timestamp',
    'old-world binding after commit',
    'response marker delivered late',
    'completion delivered late',
    'early confirmation',
    'request after submit dispatch',
    'different address',
    'different submit event',
    'changed form method',
    'different request ID',
    'different loader',
    'duplicate POST',
    'HTTP failure',
    'TLS failure',
    'server response after navigation started',
    'aborted POST',
    'aborted return',
    'expired submit',
    'competing loader',
    'old binding after document replacement',
    'no trusted edit',
    'no trusted submit action',
  ] as const) {
    await t.test(`async form return: ${stage}`, async (t) => {
      const browser = await installedBrowser(t, createInstalledKernel);
      const body = await browser.confirmationBody();
      const hold =
        stage === 'old-world binding after commit' ||
        stage === 'old binding after document replacement'
          ? browser.holdSubmissionBindings()
          : undefined;
      const { dispatch, expireTask, form, navigate, pendingSubmitListeners } = browser.source;
      const button = new Button(form);
      const delegated = stage === 'delegated submit' || stage === 'delegated stopPropagation';
      const directStop = stage === 'direct stopPropagation';
      const delegatedStop = stage === 'delegated stopPropagation';
      if (stage === 'changed form method') {
        form.addEventListener('submit', () => {
          form.submissionMethod = 'get';
        });
      }
      if (stage !== 'no trusted edit') {
        browser.password.value = 'synthetic';
        dispatch('input', browser.password);
      }
      if (stage !== 'no trusted submit action') dispatch('click', button);
      dispatch('submit', form, {
        submitter: button,
        preventedByPage: !delegated,
        preventedByAncestor: delegated,
        stoppedByPage: directStop,
        stoppedByAncestor: delegatedStop,
        stoppedInCapture: stage === 'different submit event',
        timeStamp: 0,
      });
      if (stage === 'different submit event') {
        dispatch('submit', form, {
          isTrusted: false,
          submitter: button,
          preventedByPage: true,
        });
      }
      browser.fetchPost(stage === 'different address' ? returnUrl : submitUrl, 'exchange', {
        lag: stage === 'request after submit dispatch' ? 5 : -2,
        loader: stage === 'different loader' ? 'unrelated' : undefined,
      });
      if (stage === 'duplicate POST') browser.fetchPost(submitUrl, 'competing');
      if (stage !== 'response marker delivered late') {
        const responseAt =
          stage === 'server response after navigation started'
            ? 50
            : stage === 'completion timestamp precedes response timestamp'
              ? 30
              : 25;
        browser.fetchResponse(
          stage === 'different request ID' ? 'unrelated' : 'exchange',
          stage === 'HTTP failure' ? 503 : 200,
          responseAt,
        );
      }
      if (stage !== 'completion delivered late') browser.fetchFinished();
      if (stage === 'aborted POST') browser.fetchFailed();
      if (stage === 'TLS failure') browser.fetchFailed('net::ERR_CERT_AUTHORITY_INVALID');
      browser.advance(40);
      const returned = navigate(undefined, {
        userInitiated: false,
        destination: { sameDocument: false, url: returnUrl },
        timeStamp: stage === 'expired submit' ? 30_000 : 40,
      });
      browser.beginScriptReturn();
      if (stage === 'early confirmation') {
        const early = await browser.post(body);
        assert.ok(early);
        assert.match(early, /Завершите вход в окне источника/);
        assert.equal(browser.workerStarts(), 0);
      }
      if (stage === 'aborted return') returned.abort();
      if (stage === 'competing loader') browser.beginScriptReturn('competing');
      browser.commit(returnUrl, stage === 'competing loader' ? 'competing' : 'returned');
      if (stage === 'fragment on the returned document') browser.source.changeFragment('#details');
      if (stage === 'old binding after document replacement')
        browser.commit(returnUrl, 'replacement');
      const opens = [
        'complete exchange',
        'delegated submit',
        'direct stopPropagation',
        'delegated stopPropagation',
        'fragment on the returned document',
        'completion timestamp precedes response timestamp',
        'old-world binding after commit',
        'response marker delivered late',
        'completion delivered late',
      ].includes(stage);
      if (stage === 'early confirmation') {
        await nextTurn();
        assert.equal(browser.workerStarts(), 0);
        return;
      }
      const confirmation = browser.post(body);
      // Allow the confirmation handler to reach the already committed loader before
      // releasing evidence held by the test. The browser events carry their own clocks.
      await nextTurn();
      hold?.();
      if (stage === 'response marker delivered late') browser.fetchResponse();
      if (stage === 'completion delivered late') browser.fetchFinished();
      if (stage === 'different request ID') {
        assert.equal(browser.workerStarts(), 0);
        browser.fetchFailed();
      }
      const reply = await confirmation;
      assert.ok(reply);
      if (opens) assert.doesNotMatch(reply, /Вход завершён, продолжить/);
      else assert.match(reply, /Завершите вход в окне источника/);
      await nextTurn();
      assert.equal(browser.workerStarts(), opens ? 1 : 0);
      if (opens) assert.equal(await browser.post(body), null);
      if (directStop || delegatedStop) assert.equal(pendingSubmitListeners(), 0);
      if (stage === 'different submit event') {
        assert.ok(pendingSubmitListeners() > 0);
        expireTask();
        assert.equal(pendingSubmitListeners(), 0);
      }
    });
  }
});
