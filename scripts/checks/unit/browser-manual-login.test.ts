const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { EventEmitter }: typeof import('node:events') = require('node:events');
const { test }: typeof import('node:test') = require('node:test');
const { runInNewContext }: typeof import('node:vm') = require('node:vm');

class Input {
  readonly type: string;
  readonly autocomplete: string;
  readonly visible: boolean;
  value = '';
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

class Form {
  readonly elements: Input[];
  constructor(elements: Input[]) {
    this.elements = elements;
  }
}

async function observe(
  run: (fixture: {
    password: Input;
    dispatch: (type: string, target: object, trusted?: boolean) => void;
    scan: () => void;
    activation: { isActive: boolean };
    manual: () => boolean;
  }) => void,
) {
  const { prepareDomCollector } = await import('../../../core/adapters/browser/collect-dom.ts');
  const location = new URL('https://source.example/');
  const events = new EventEmitter();
  const listeners = new Map<string, (event: object) => void>();
  const activation = { isActive: false };
  const password = new Input('password');
  let scan = () => {};
  const frame = {};
  const collector = await prepareDomCollector(
    {
      on: events.on.bind(events),
      off: events.off.bind(events),
      async detach() {},
      async send(method, params) {
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'root', url: location.href } } };
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          events.emit('Runtime.executionContextCreated', {
            context: {
              id: 1,
              name: params?.worldName,
              origin: location.origin,
              auxData: { frameId: 'root' },
            },
          });
          runInNewContext(String(params?.source), {
            location,
            window: frame,
            top: frame,
            navigator: { userActivation: activation },
            HTMLInputElement: Input,
            HTMLTextAreaElement: class {},
            HTMLFormElement: Form,
            NodeFilter: { SHOW_ELEMENT: 1 },
            document: {
              documentElement: {},
              createTreeWalker() {
                const controls = [password];
                return { nextNode: () => controls.shift() };
              },
            },
            addEventListener(type: string, handler: (event: object) => void) {
              listeners.set(type, handler);
            },
            MutationObserver: class {
              constructor(callback: () => void) {
                scan = callback;
              }
              observe() {}
            },
            setInterval() {},
            queueMicrotask: (callback: () => void) => callback(),
            __foliomeLoginObservation(payload: string) {
              events.emit('Runtime.bindingCalled', {
                name: '__foliomeLoginObservation',
                executionContextId: 1,
                payload,
              });
            },
          });
          return { identifier: 'script' };
        }
        return {};
      },
    },
    { sourceHost: location.hostname },
  );
  try {
    run({
      password,
      dispatch(type, target, isTrusted = true) {
        listeners.get(type)?.({ type, target, isTrusted, composedPath: () => [target] });
      },
      scan,
      activation,
      manual: () => collector.loginObservations().manualInputSeen,
    });
  } finally {
    await collector.close();
  }
}

test('ручной вход отмечается после доверенного редактирования видимого поля входа', async () => {
  await observe(({ password, dispatch, scan, manual }) => {
    password.value = 'synthetic';
    scan();
    dispatch('pointerdown', {});
    dispatch('click', {});
    dispatch('keydown', password);
    dispatch('input', new Input('text'));
    dispatch('input', new Input('password', '', false));
    dispatch('input', password, false);
    assert.equal(manual(), false);
    dispatch('input', password);
    assert.equal(manual(), true);
  });
  await observe(({ dispatch, manual }) => {
    dispatch('input', new Input('text', 'section-signin one-time-code'));
    assert.equal(manual(), true);
  });
});

test('ручной вход отмечается при отправке формы входа с действием пользователя', async () => {
  await observe(({ password, dispatch, activation, manual }) => {
    const form = new Form([password]);
    dispatch('submit', form);
    activation.isActive = true;
    dispatch('submit', form, false);
    dispatch('submit', new Form([new Input('text')]));
    assert.equal(manual(), false);
    dispatch('submit', form);
    assert.equal(manual(), true);
  });
});
