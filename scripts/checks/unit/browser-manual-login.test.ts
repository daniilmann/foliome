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
  matches(selector: string) {
    return selector === ':disabled' && this.disabled;
  }
}

class EditEvent {}

async function observe(
  run: (fixture: {
    password: Input;
    dispatch: (type: string, target: object, trusted?: boolean, edit?: boolean) => void;
    scan: () => void;
    activation: { isActive: boolean };
    manual: () => boolean;
    navigate: (form: Form, userInitiated: boolean, trusted?: boolean) => void;
    replaceDocument: () => void;
    takeLoginNavigation: () => boolean;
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
  let onNavigate: ((event: object) => void) | undefined;
  const collector = await prepareDomCollector(
    {
      on: events.on.bind(events),
      off: events.off.bind(events),
      async detach() {},
      async send(method, params) {
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: { frame: { id: 'root', url: location.href, loaderId: 'original' } },
          };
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
            HTMLButtonElement: Button,
            HTMLFormElement: Form,
            InputEvent: EditEvent,
            URL,
            navigation: {
              addEventListener(_type: string, handler: (event: object) => void) {
                onNavigate = handler;
              },
            },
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
      dispatch(type, target, isTrusted = true, edit = type === 'input') {
        const event = edit ? new EditEvent() : {};
        listeners.get(type)?.(
          Object.assign(event, { type, target, isTrusted, composedPath: () => [target] }),
        );
      },
      scan,
      activation,
      manual: () => collector.loginObservations().manualInputSeen,
      navigate(form, userInitiated, isTrusted = true) {
        onNavigate?.({
          sourceElement: form,
          isTrusted,
          userInitiated,
          navigationType: 'push',
          destination: { sameDocument: false, url: location.href },
        });
      },
      replaceDocument() {
        events.emit('Page.frameNavigated', {
          frame: { id: 'root', url: location.href, loaderId: 'replacement' },
        });
      },
      takeLoginNavigation: () => collector.takeLoginNavigation(location.origin),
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
    dispatch('input', password, false);
    dispatch('input', password, true, false);
    dispatch('submit', form);
    activation.isActive = true;
    dispatch('submit', form);
    dispatch('click', new Button(form, 'button'));
    dispatch('click', new Button(form, 'submit', false));
    dispatch('click', new Button(form, 'submit', true, true));
    dispatch('click', new Button(form), false);
    dispatch('click', new Button(new Form([new Input('text')])));
    assert.equal(manual(), false);
  });
});

test('перенос требует браузерного действия в исходном документе и расходуется один раз', async () => {
  await observe(
    ({ password, dispatch, navigate, replaceDocument, takeLoginNavigation, manual }) => {
      const form = new Form([password]);
      dispatch('input', password);
      navigate(form, false);
      assert.equal(takeLoginNavigation(), false);
      navigate(form, true, false);
      assert.equal(takeLoginNavigation(), false);
      navigate(form, true);
      assert.equal(takeLoginNavigation(), true);
      assert.equal(takeLoginNavigation(), false);
      navigate(form, true);
      replaceDocument();
      navigate(form, true);
      dispatch('input', password);
      assert.equal(takeLoginNavigation(), false);
      assert.equal(manual(), false);
    },
  );
});
