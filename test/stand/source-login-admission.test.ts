import type { CDPSession } from 'playwright-core';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const { DatabaseSync }: typeof import('node:sqlite') = require('node:sqlite');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');
const { chromium }: typeof import('playwright-core') = require('playwright-core');
const {
  prepareDomCollector,
}: typeof import('../../core/adapters/browser/collect-dom.ts') = require('../../core/adapters/browser/collect-dom.ts');
const {
  captureViewportPng,
}: typeof import('../../core/adapters/browser/capture-snapshot.ts') = require('../../core/adapters/browser/capture-snapshot.ts');
const {
  createActionProtocol,
}: typeof import('../../core/adapters/store/action-protocol.ts') = require('../../core/adapters/store/action-protocol.ts');
const {
  createTextSnapshotStore,
}: typeof import('../../core/adapters/store/text-snapshot-store.ts') = require('../../core/adapters/store/text-snapshot-store.ts');
const {
  createPreparationRuntime,
}: typeof import('../../core/main.ts') = require('../../core/main.ts');

const sourceHost = 'cabinet.invalid';
const sourceOrigin = `https://${sourceHost}`;
const loginOrigin = 'https://sign-in.invalid';
const entry = `${sourceOrigin}/sign-in`;
const login = `${loginOrigin}/form`;
const submit = `${loginOrigin}/submit`;
const cabinet = `${sourceOrigin}/overview`;
const nextCabinet = `${sourceOrigin}/details`;
const password = 'SyntheticAdmissionValue';
const loginText = 'Sign-in waiting room';
const cabinetText = 'Cabinet overview is ready';

async function interceptSyntheticSignIn(cdp: CDPSession) {
  let submittedValue = '';
  const responses = new Map([
    [`GET ${entry}`, { responseCode: 302, responseHeaders: [{ name: 'Location', value: login }] }],
    [
      `GET ${login}`,
      {
        responseCode: 200,
        body: `<!doctype html><title>${loginText}</title><p>${loginText}</p>
          <form method="post" action="/submit">
            <label>Synthetic password <input type="password" name="password" required></label>
            <button>Sign in</button>
          </form>`,
      },
    ],
    [
      `POST ${submit}`,
      { responseCode: 303, responseHeaders: [{ name: 'Location', value: cabinet }] },
    ],
    [`GET ${cabinet}`, { responseCode: 200, body: '' }],
    [`GET ${nextCabinet}`, { responseCode: 200, body: '' }],
  ]);
  // Intercept each redirect hop in Chrome before any network request is sent.
  cdp.on('Fetch.requestPaused', async ({ requestId, request }) => {
    if (request.method === 'POST' && request.url === submit) {
      submittedValue = new URLSearchParams(request.postData).get('password') ?? '';
    }
    const response = responses.get(`${request.method} ${request.url}`);
    if (!response) {
      await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      return;
    }
    const body =
      request.url === cabinet || request.url === nextCabinet
        ? `<!doctype html><p>${cabinetText}</p><p>${submittedValue.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)}</p>`
        : response.body;
    await cdp.send('Fetch.fulfillRequest', {
      requestId,
      responseCode: response.responseCode,
      responseHeaders: response.responseHeaders ?? [{ name: 'Content-Type', value: 'text/html' }],
      ...(body && { body: Buffer.from(body).toString('base64') }),
    });
  });
  await cdp.send('Fetch.enable');
}

test(
  'сохраняет подготовку на отдельном origin входа и после ручного ввода выдаёт исполнителю снимок только исходного кабинета',
  { timeout: 30_000 },
  async () => {
    const browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      chromiumSandbox: true,
      args: ['--disable-gpu', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'],
      timeout: 10_000,
    });
    try {
      using db = new DatabaseSync(':memory:');
      const context = await browser.newContext({ serviceWorkers: 'block' });
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      await interceptSyntheticSignIn(await context.newCDPSession(page));
      const cdp = await context.newCDPSession(page);
      const config = { sourceHost, sourceOrigin, loginOrigin };
      const on = cdp.on.bind(cdp) as (event: string, listener: (...args: any[]) => void) => unknown;
      const off = cdp.off.bind(cdp) as typeof on;
      const events: { type: string; id: number; dropped: boolean }[] = [];
      let outgoing: number | undefined;
      let bindingListener:
        ((message: { payload: string; executionContextId: number }) => void) | undefined;
      const proxy = {
        send: (method: string, params?: Record<string, unknown>) =>
          cdp.send(method as Parameters<typeof cdp.send>[0], params),
        on(event: string, listener: (...args: any[]) => void) {
          if (event !== 'Runtime.bindingCalled') return on(event, listener);
          bindingListener = (message) => {
            const type = (JSON.parse(message.payload) as { type: string }).type;
            const dropped = message.executionContextId === outgoing && type === 'checkpoint';
            events.push({ type, id: message.executionContextId, dropped });
            if (!dropped) listener(message);
          };
          return on(event, bindingListener);
        },
        off(event: string, listener: (...args: any[]) => void) {
          return off(event, event === 'Runtime.bindingCalled' ? bindingListener! : listener);
        },
        detach: cdp.detach.bind(cdp),
      };
      const collector = await prepareDomCollector(proxy, config);
      const now = () => Date.now();
      const runtime = createPreparationRuntime(
        {
          browser: {
            ...collector,
            async openSource() {
              await page.goto(entry);
            },
            async closeSource() {
              try {
                await collector.close();
              } finally {
                await page.close();
              }
            },
            capturePng: (viewport) => captureViewportPng(cdp, viewport),
          },
          protocol: createActionProtocol(db, now),
          store: createTextSnapshotStore(db, now),
          now,
          sleep: delay,
          executorRunning: () => true,
        },
        {
          sessionId: 'synthetic-session',
          sourceId: 'synthetic-source',
          accessId: 'synthetic-access',
          instruction: 'Read the synthetic overview',
        },
      );
      try {
        const sessionId = await runtime.open();
        assert.equal(page.url(), login);
        assert.equal(collector.loginObservations().manualInputSeen, false);

        const handler = runtime.createHandler();
        const request = { jsonrpc: '2.0', id: 1 };
        await handler({
          ...request,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'synthetic', version: '1' },
          },
        });
        await handler({ jsonrpc: '2.0', method: 'notifications/initialized' });
        const snapshot = () =>
          handler({ ...request, method: 'tools/call', params: { name: 'snapshot' } });
        const unavailable = {
          ...request,
          result: { isError: true, content: [{ type: 'text', text: 'session-unavailable' }] },
        };

        await page.getByLabel('Synthetic password').pressSequentially(password);
        assert.equal(await runtime.confirmLogin(sessionId), 'login-pending');
        assert.equal(page.isClosed(), false);
        assert.deepEqual(await snapshot(), unavailable);
        assert.deepEqual(await runtime.observeSnapshot(), { ok: false, code: 'login-step' });

        await Promise.all([
          page.waitForURL(cabinet),
          page.getByRole('button', { name: 'Sign in' }).click(),
        ]);
        assert.equal(collector.loginObservations().manualInputSeen, true);
        assert.equal(await page.locator('body').innerText(), `${cabinetText}\n\n${password}`);
        assert.deepEqual(await snapshot(), unavailable);
        assert.deepEqual(db.prepare('SELECT snapshot_json FROM text_snapshots').all(), []);
        await cdp.send('Runtime.evaluate', { expression: '1' });
        const cabinetDocument = events.findLast((event) => event.type === 'started');
        assert.ok(cabinetDocument);
        const eventCount = events.length;
        outgoing = cabinetDocument.id;
        await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide')));
        await cdp.send('Runtime.evaluate', { expression: '1' });
        assert.ok(events.filter((event) => event.id === outgoing && event.dropped).length >= 1);
        await page.goto(nextCabinet);
        await cdp.send('Runtime.evaluate', { expression: '1' });
        assert.ok(
          events
            .slice(eventCount)
            .some((event) => event.type === 'started' && event.id !== outgoing),
        );
        assert.deepEqual(await snapshot(), unavailable);
        assert.equal(await runtime.confirmLogin(sessionId), 'confirmed');

        const response = (await snapshot()) as {
          result: { isError?: boolean; content: { type: string; text?: string }[] };
        };
        assert.equal(response.result.isError, undefined);
        const text = response.result.content[0]?.text;
        assert.ok(text);
        const published = JSON.parse(text);
        assert.equal(published.snapshot, 1);
        assert.equal(published.page.host, sourceHost);
        assert.equal(published.page.path, '/details');
        assert.ok(text.includes(cabinetText));
        assert.ok(text.includes('[секрет]'));
        const persisted = db.prepare('SELECT snapshot_json FROM text_snapshots').all();
        assert.deepEqual(
          persisted.map((row) => JSON.parse(String(row.snapshot_json))),
          [published],
        );
        const protocol = [
          'action_verdicts',
          'action_outcomes',
          'action_browser_events',
          'action_snapshot_deviations',
          'channel_denials',
          'action_log_events',
        ].flatMap((table) => db.prepare(`SELECT * FROM ${table}`).all());
        for (const marker of [new URL(loginOrigin).host, loginText, password]) {
          assert.ok(!JSON.stringify(protocol).includes(marker), `protocol contains ${marker}`);
          assert.ok(
            !JSON.stringify(persisted).includes(marker),
            `stored snapshot contains ${marker}`,
          );
          assert.ok(!text.includes(marker), `snapshot contains ${marker}`);
        }
      } finally {
        await runtime.shutdown();
      }
    } finally {
      await browser.close();
    }
  },
);
