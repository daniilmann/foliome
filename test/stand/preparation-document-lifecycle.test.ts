const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const test = require('node:test');
const { chromium }: typeof import('playwright-core') = require('playwright-core');
const { prepareDomCollector } =
  require('../../core/adapters/browser/collect-dom.ts') as typeof import('../../core/adapters/browser/collect-dom.ts');

type Binding = { name: string; payload: string; executionContextId: number };
const origin = 'https://source.example';

async function withDocuments(
  run: (fixture: {
    page: import('playwright-core').Page;
    collector: Awaited<ReturnType<typeof prepareDomCollector>>;
    events: { type: string; id: number; dropped: boolean; payload: unknown }[];
    dropLateCheckpoint(id: number): void;
    rejectNextSnapshot(): void;
    flush(): Promise<void>;
  }) => Promise<void>,
) {
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    chromiumSandbox: true,
  });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', (route) => {
      const address = route.request().url();
      if (address === `${origin}/first` || address === `${origin}/second`) {
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><title>Synthetic document</title><input type="password" aria-label="Synthetic input">',
        });
      }
      if (address === `${origin}/third`) {
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><title>Cabinet</title>',
        });
      }
      return route.abort();
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const on = cdp.on.bind(cdp) as (event: string, listener: (...args: any[]) => void) => unknown;
    const off = cdp.off.bind(cdp) as typeof on;
    const events: { type: string; id: number; dropped: boolean; payload: unknown }[] = [];
    let oldDocument: number | undefined;
    let rejectSnapshot = false;
    let bindingListener: ((event: Binding) => void) | undefined;
    const proxy = {
      send: (method: string, params?: Record<string, unknown>) => {
        if (method === 'DOMSnapshot.captureSnapshot' && rejectSnapshot) {
          rejectSnapshot = false;
          return Promise.reject(new Error('synthetic CDP failure'));
        }
        return cdp.send(method as Parameters<typeof cdp.send>[0], params);
      },
      on(event: string, listener: (...args: any[]) => void) {
        if (event !== 'Runtime.bindingCalled') return on(event, listener);
        bindingListener = (message) => {
          const payload: unknown = JSON.parse(message.payload);
          const type = (payload as { type: string }).type;
          const dropped = message.executionContextId === oldDocument && type === 'checkpoint';
          events.push({ type, id: message.executionContextId, dropped, payload });
          if (!dropped) listener(message);
        };
        return on(event, bindingListener);
      },
      off(event: string, listener: (...args: any[]) => void) {
        return off(event, event === 'Runtime.bindingCalled' ? bindingListener! : listener);
      },
      detach: cdp.detach.bind(cdp),
    };
    const collector = await prepareDomCollector(proxy, { sourceHost: 'source.example' });
    try {
      await page.goto(`${origin}/first`);
      const flush = async () => {
        await cdp.send('Runtime.evaluate', { expression: '1' });
      };
      await flush();
      await run({
        page,
        collector,
        events,
        flush,
        dropLateCheckpoint: (id) => (oldDocument = id),
        rejectNextSnapshot: () => {
          rejectSnapshot = true;
        },
      });
    } finally {
      await collector.close();
    }
  } finally {
    await browser.close();
  }
}

test('ошибка CDP при завершении наблюдения не допускает вход', { timeout: 30_000 }, async () => {
  await withDocuments(async ({ page, collector, flush, rejectNextSnapshot }) => {
    await page.getByLabel('Synthetic input').pressSequentially('SyntheticValue');
    await flush();
    assert.equal(collector.loginObservations().manualInputSeen, true);
    await page.getByLabel('Synthetic input').evaluate((input) => input.remove());
    await flush();
    rejectNextSnapshot();
    const failurePhases: string[] = [];
    await assert.rejects(
      collector.finishLoginObservation(undefined, (phase) => failurePhases.push(phase)),
      { message: 'internal' },
    );
    assert.deepEqual(failurePhases, ['login-snapshot-check']);
    await assert.rejects(collector.finishLoginObservation(), { message: 'internal' });
  });
});

for (const lifecycle of ['started', 'resumed'] as const) {
  test(
    `чистый документ ${lifecycle} допускает смену без завершающей отметки`,
    { timeout: 30_000 },
    async () => {
      await withDocuments(async ({ page, collector, events, flush, dropLateCheckpoint }) => {
        const started = events.find((event) => event.type === 'started');
        assert.ok(started, 'initial document must report started');
        if (lifecycle === 'resumed') {
          await page.evaluate(() =>
            dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
          );
          await flush();
          assert.ok(events.some((event) => event.id === started.id && event.type === 'resumed'));
        }
        assert.deepEqual(collector.loginObservations(), {
          manualInputSeen: false,
          hasKnownSecret: false,
        });
        dropLateCheckpoint(started.id);
        await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide')));
        await page.goto(`${origin}/second`);
        assert.ok(
          events.some((event) => event.id === started.id && event.dropped),
          'old pagehide checkpoint must be dropped',
        );
        assert.ok(events.some((event) => event.type === 'started' && event.id !== started.id));
        assert.doesNotThrow(
          () => collector.eventAddress(`${origin}/second`),
          'clean navigation must not overflow',
        );
        const firstEvents = events.filter((event) => event.id === started.id && !event.dropped);
        const startedIndex = firstEvents.findIndex((event) => event.type === 'started');
        assert.equal(firstEvents[startedIndex + 1]?.type, 'initial-checkpoint');
        if (lifecycle === 'resumed') {
          const resumedIndex = firstEvents.findLastIndex((event) => event.type === 'resumed');
          assert.equal(firstEvents[resumedIndex + 1]?.type, 'initial-checkpoint');
        }
        await collector.checkpointLogin();
        assert.equal(await collector.finishLoginObservation(), 'login-pending');
        assert.equal(collector.loginObservations().manualInputSeen, false);
      });
    },
  );
}

test('завершённый ввод не загрязняет следующий чистый документ', { timeout: 30_000 }, async () => {
  await withDocuments(async ({ page, collector, events, flush, dropLateCheckpoint }) => {
    const value = 'SyntheticValue';
    const first = events.find((event) => event.type === 'started');
    assert.ok(first);
    await page.getByLabel('Synthetic input').pressSequentially(value);
    await flush();
    assert.deepEqual(collector.loginObservations(), {
      manualInputSeen: true,
      hasKnownSecret: true,
    });
    await collector.checkpointLogin();
    await page.goto(`${origin}/second`);
    await flush();
    const second = events.find((event) => event.type === 'started' && event.id !== first.id);
    assert.ok(second);
    assert.ok(
      events.some(
        (event) => event.id === first.id && event.type === 'checkpoint' && !event.dropped,
      ),
    );
    assert.ok(
      events.some((event) => event.id === second.id && event.type === 'initial-checkpoint'),
    );
    assert.deepEqual(collector.loginObservations(), {
      manualInputSeen: false,
      hasKnownSecret: true,
    });
    dropLateCheckpoint(second.id);
    await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide')));
    await page.goto(`${origin}/third`);
    await flush();
    assert.ok(events.some((event) => event.id === second.id && event.dropped));
    assert.ok(
      events.some(
        (event) => event.type === 'started' && event.id !== first.id && event.id !== second.id,
      ),
    );
    assert.doesNotThrow(
      () => collector.eventAddress(`${origin}/third`),
      'clean cabinet navigation must not overflow',
    );
    assert.deepEqual(collector.loginObservations(), {
      manualInputSeen: false,
      hasKnownSecret: true,
    });
    const facts = (await collector.collectText(1)) as {
      secrets: { value: string; kind: string }[];
    };
    assert.ok(facts.secrets.some((secret) => secret.value === value && secret.kind === 'password'));
    await collector.checkpointLogin();
    assert.equal(await collector.finishLoginObservation(), 'login-pending');
    assert.equal(collector.eventAddress(`${origin}/${value}`, true).path, '/[секрет]');
  });
});

for (const lifecycle of ['started', 'resumed'] as const) {
  test(
    `грязное наблюдение ${lifecycle} без завершающей отметки не допускает вход`,
    { timeout: 30_000 },
    async () => {
      await withDocuments(async ({ page, collector, events, flush, dropLateCheckpoint }) => {
        const started = events.find((event) => event.type === 'started');
        assert.ok(started);
        await page.getByLabel('Synthetic input').fill('synthetic');
        await flush();
        assert.equal(collector.loginObservations().hasKnownSecret, true);
        if (lifecycle === 'resumed') {
          await page.evaluate(() =>
            dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
          );
          await flush();
          const prior = events.filter((event) => event.id === started.id);
          const fieldIndex = prior.findIndex((event) => event.type === 'field');
          const resumedIndex = prior.findLastIndex((event) => event.type === 'resumed');
          assert.ok(fieldIndex >= 0);
          assert.ok(resumedIndex > fieldIndex);
          assert.equal(prior[resumedIndex + 1]?.type, 'initial-checkpoint');
          assert.equal(
            prior.slice(resumedIndex + 2).some((event) => event.type === 'checkpoint'),
            false,
          );
        }
        dropLateCheckpoint(started.id);
        await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide')));
        await page.goto(`${origin}/second`);
        assert.ok(events.some((event) => event.id === started.id && event.dropped));
        assert.throws(() => collector.eventAddress(`${origin}/second`), /internal/);
        await assert.rejects(collector.checkpointLogin(), /internal/);
        await assert.rejects(collector.finishLoginObservation(), /internal/);
      });
    },
  );
}

for (const checkpoint of [false, true]) {
  test(
    `отменённый доверенный ввод: потеря документа ${checkpoint ? 'с отметкой' : 'без отметки'}`,
    { timeout: 30_000 },
    async () => {
      await withDocuments(async ({ page, collector, events, flush, dropLateCheckpoint }) => {
        const started = events.find((event) => event.type === 'started');
        assert.ok(started);
        await page.evaluate(() => {
          const input = document.createElement('input');
          input.setAttribute('aria-label', 'Neutral input');
          input.addEventListener('beforeinput', (event) => {
            input.dataset.trusted = String(event.isTrusted);
            event.preventDefault();
          });
          document.body.append(input);
        });
        const input = page.getByLabel('Neutral input');
        await input.focus();
        await page.keyboard.press('a');
        await flush();
        assert.equal(await input.getAttribute('data-trusted'), 'true');
        assert.equal(await input.inputValue(), '');
        const edits = events.filter((event) => event.id === started.id && event.type === 'edit');
        assert.equal(edits.length, 1);
        assert.deepEqual(edits[0]?.payload, { type: 'edit' });
        assert.equal(events.filter((event) => event.type === 'field').length, 0);
        assert.deepEqual(collector.loginObservations(), {
          manualInputSeen: false,
          hasKnownSecret: false,
        });
        await page.evaluate(() =>
          dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
        );
        await flush();
        const prior = events.filter((event) => event.id === started.id);
        const resumedIndex = prior.findLastIndex((event) => event.type === 'resumed');
        assert.ok(resumedIndex > prior.findIndex((event) => event.type === 'edit'));
        assert.equal(prior[resumedIndex + 1]?.type, 'initial-checkpoint');
        if (checkpoint) {
          await collector.checkpointLogin();
          assert.ok(
            events
              .slice(events.indexOf(prior[resumedIndex + 1]!) + 1)
              .some((event) => event.id === started.id && event.type === 'checkpoint'),
          );
        }
        dropLateCheckpoint(started.id);
        await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide')));
        await page.goto(`${origin}/second`);
        assert.ok(events.some((event) => event.id === started.id && event.dropped));
        assert.equal(events.filter((event) => event.type === 'field').length, 0);
        assert.equal(collector.loginObservations().manualInputSeen, false);
        if (!checkpoint) {
          assert.throws(() => collector.eventAddress(`${origin}/second`), /internal/);
          await assert.rejects(collector.checkpointLogin(), /internal/);
          await assert.rejects(collector.finishLoginObservation(), /internal/);
        } else {
          assert.doesNotThrow(() => collector.eventAddress(`${origin}/second`));
          await collector.checkpointLogin();
          assert.equal(await collector.finishLoginObservation(), 'login-pending');
          assert.equal(collector.loginObservations().manualInputSeen, false);
        }
      });
    },
  );
}
