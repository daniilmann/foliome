import type { CDPSession } from 'playwright-core';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { waitForCommittedLoginTransition } =
  require('../../core/adapters/browser/collect-dom.ts') as typeof import('../../core/adapters/browser/collect-dom.ts');

const { test }: typeof import('node:test') = require('node:test');
const { createServer }: typeof import('node:net') = require('node:net');
const { once }: typeof import('node:events') = require('node:events');
const {
  setImmediate: nextTurn,
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');
const {
  bounded,
  content,
  loginOrigin,
  noRaw,
  rawMarker,
  refused,
  savedSnapshot,
  savedSnapshots,
  signal,
  traces,
  source,
  until,
  workerStand,
}: typeof import('./support/worker-preparation.ts') = require('./support/worker-preparation.ts');

const {
  findInOrder,
  loginDiagnostics,
  verifySavedLoginTrace,
  watchLoginDelivery,
}: typeof import('./support/login-diagnostics.ts') = require('./support/login-diagnostics.ts');

const timeout = { timeout: 35_000 };
const matrix = { timeout: 250_000 };
const pendingLabel = 'Завершите вход в окне источника и продолжите.';
const confirmLabel = 'Вход завершён, продолжить';
const loginForm =
  '<form method="post" action="/finish"><label>Password <input type="password" name="password" required></label><button>Continue</button></form>';

async function visiblePending(owner: import('playwright-core').Page) {
  await owner.getByText(pendingLabel, { exact: true }).waitFor({ state: 'visible', timeout: 6000 });
  assert.equal(await owner.getByRole('button', { name: confirmLabel, exact: true }).count(), 1);
}

test('allows only the agreed https redirects and the current document', matrix, async (t) => {
  await t.test('approved redirect and return via current document', timeout, async (t) => {
    await workerStand(
      t,
      {
        response(request) {
          if (request.url === `${source}/overview`)
            return { status: 302, location: `${loginOrigin}/login` };
          if (request.url === `${loginOrigin}/login`) return { status: 200, html: loginForm };
          if (request.url === `${loginOrigin}/finish` && request.method === 'POST')
            return { status: 303, location: `${source}/account` };
          if (request.url === `${source}/account`)
            return { status: 200, html: '<h1 id="overview">Overview heading</h1>' };
        },
      },
      async (fixture) => {
        await fixture.open();
        const page = fixture.sourcePage();
        assert.ok(
          page.url() === `${loginOrigin}/login` &&
            fixture.requests.some(
              (request) => request.url === `${loginOrigin}/login` && request.accepted,
            ),
          'BLOCKED: agreed redirect reached by Chrome',
        );
        const client = await fixture.connect();
        await fixture.input();
        refused(await client.call('snapshot'), 'session-unavailable');
        assert.equal(fixture.launches.length, 0);
        await Promise.all([
          page.waitForURL(`${source}/account`),
          page.getByRole('button', { name: 'Continue', exact: true }).click(),
        ]);
        assert.ok(
          fixture.requests.some(
            (request) =>
              request.url === `${loginOrigin}/finish` &&
              request.method === 'POST' &&
              request.accepted,
          ),
          'BLOCKED: handoff POST followed by approved return',
        );
        t.diagnostic('checkpoint=approved-form-post-and-return-before-confirmation');
        refused(await client.call('current_task'), 'session-unavailable');
        await fixture.confirm();
        await until(() => fixture.launches.length === 1, 'launch after current returned document');
        const reply = await client.call('snapshot');
        const part = content(reply, 'snapshot after agreed return')[0];
        assert.ok(
          part.text?.includes('Overview heading') && !part.text.includes(new URL(loginOrigin).host),
          'published snapshot must come from the returned source document',
        );
        noRaw(reply);
      },
    );
  });

  for (const transition of [
    'response-callback',
    'page-timer',
    'same-document',
    'delegated submit',
    'direct stopPropagation',
    'delegated stopPropagation',
    'review pause',
    'fragment',
  ] as const) {
    const reviewPause = transition === 'review pause';
    const fragment = transition === 'fragment';
    const delegated =
      transition === 'delegated submit' || transition === 'delegated stopPropagation';
    const stopPropagation =
      transition === 'direct stopPropagation' || transition === 'delegated stopPropagation';
    const branchTimeout = reviewPause ? { timeout: 55_000 } : timeout;
    await t.test(`approved fetch return: ${transition}`, branchTimeout, async (t) => {
      const crossDocument = transition !== 'same-document';
      const origin = crossDocument ? loginOrigin : source;
      const entry = crossDocument ? '/login' : '/overview';
      const heading =
        '<h1 id="overview">Account dashboard</h1>' +
        (fragment ? '<a href="#details">Account details</a><section id="details"></section>' : '');
      await workerStand(
        t,
        {
          response(request) {
            if (crossDocument && request.url === `${source}/overview`)
              return { status: 302, location: `${origin}${entry}` };
            if (request.url === origin + entry)
              return {
                status: 200,
                html: `${loginForm}<script>
                  const form = document.querySelector('form');
                  const go = () => ${
                    crossDocument
                      ? `location.assign(${JSON.stringify(source + '/account')})`
                      : `form.outerHTML = ${JSON.stringify(heading)}`
                  };
                  ${delegated ? 'document' : 'form'}.addEventListener('submit', event => {
                    if (event.target !== form) return;
                    event.preventDefault();
                    ${stopPropagation ? 'event.stopPropagation();' : ''}
                    const exchange = fetch(form.action, { method: form.method });
                    ${
                      transition === 'page-timer'
                        ? 'setTimeout(go, 400);'
                        : 'exchange.then(async response => { await response.text(); if (response.ok) go(); });'
                    }
                  });
                </script>`,
              };
            if (request.url === `${origin}/finish` && request.method === 'POST')
              return { status: 200, html: 'accepted' };
            if (request.url === `${source}/account`) return { status: 200, html: heading };
          },
        },
        async (fixture) => {
          const client = await fixture.connect();
          await fixture.open();
          const page = fixture.sourcePage();
          const cdp = await page.context().newCDPSession(page);
          await cdp.send('Page.enable');
          await cdp.send('Network.enable');
          const { frameTree } = await cdp.send('Page.getFrameTree');
          const initial = frameTree.frame;
          const posts: string[] = [];
          const success = new Set<string>();
          const complete = new Set<string>();
          const commits: string[] = [];
          let completedBeforeCommit = false;
          cdp.on('Network.requestWillBeSent', (event) => {
            if (
              event.frameId === initial.id &&
              event.loaderId === initial.loaderId &&
              event.type === 'Fetch' &&
              event.request.method === 'POST' &&
              event.request.url === origin + '/finish'
            )
              posts.push(event.requestId);
          });
          cdp.on('Network.responseReceived', (event) => {
            if (posts.includes(event.requestId) && event.response.status === 200)
              success.add(event.requestId);
          });
          cdp.on('Network.loadingFinished', ({ requestId }) => {
            if (posts.includes(requestId)) complete.add(requestId);
          });
          cdp.on('Page.frameNavigated', ({ frame }) => {
            if (frame.id === initial.id && frame.url === source + '/account') {
              completedBeforeCommit =
                posts.length === 1 && complete.has(posts[0]) && success.has(posts[0]);
              commits.push(frame.loaderId);
            }
          });
          await fixture.input();
          await page.getByRole('button', { name: 'Continue', exact: true }).click();
          await page.getByRole('heading', { name: 'Account dashboard' }).waitFor();
          await until(
            () =>
              posts.length === 1 &&
              complete.has(posts[0]) &&
              success.has(posts[0]) &&
              (!crossDocument || commits.length === 1),
            'Chrome reached POST 200, loadingFinished and the expected document',
          );
          assert.equal(posts.length, 1);
          if (crossDocument) {
            assert.notEqual(commits[0], initial.loaderId);
            assert.equal(completedBeforeCommit, true);
            t.diagnostic('checkpoint=approved-async-post-finished-and-return-before-confirmation');
          } else {
            assert.equal(
              (await cdp.send('Page.getFrameTree')).frameTree.frame.loaderId,
              initial.loaderId,
            );
          }
          refused(await client.call('current_task'), 'session-unavailable');
          assert.equal(fixture.launches.length, 0);
          assert.equal(savedSnapshots(fixture.paths.database).length, 0);
          if (reviewPause) await delay(31_000);
          if (fragment) {
            const account = source + '/account';
            const details = account + '#details';
            const withinDocument = signal<void>();
            cdp.on('Page.navigatedWithinDocument', (event) => {
              if (
                event.frameId === initial.id &&
                event.url === details &&
                event.navigationType === 'fragment'
              )
                withinDocument.resolve();
            });
            await page.getByRole('link', { name: 'Account details', exact: true }).click();
            await bounded(
              withinDocument.promise,
              'Chrome observed the fragment in the committed frame',
            );
            const { frame } = (await cdp.send('Page.getFrameTree')).frameTree;
            assert.equal(frame.id, initial.id);
            assert.deepEqual(commits, [frame.loaderId]);
            assert.equal(frame.url, account);
            assert.equal(frame.urlFragment, '#details');
          }
          assert.equal(fixture.launches.length, 0);
          await fixture.confirm();
          await until(
            () => fixture.launches.length === 1,
            'launch after one current-document confirmation',
          );
          content(await client.call('current_task'), 'confirmed task');
          const snapshot = content(await client.call('snapshot'), 'protected current snapshot');
          assert.match(snapshot[0].text ?? '', /Account dashboard/);
          assert.equal(snapshot[1]?.type, 'image');
          savedSnapshot(fixture.paths.database, snapshot[0].text);
          assert.equal(
            await fixture.ownerPage.getByRole('button', { name: confirmLabel }).count(),
            0,
          );
          assert.equal(fixture.launches.length, 1);
          if (delegated) t.diagnostic('checkpoint=delegated-form-return-confirmed');
          if (reviewPause) t.diagnostic('checkpoint=first-owner-confirmation-after-review-pause');
          if (fragment) t.diagnostic('checkpoint=fragment-confirmed-on-committed-loader');
          await cdp.detach();
        },
      );
    });
  }

  const nativeReturn =
    'fetch(form.action, post).then(async response => { await response.text(); go(); })';
  const exchanges = {
    'HTTP failure': {
      script: nativeReturn,
      posts: ['/finish'],
      status: 503,
    },
    'different action': {
      script: "fetch('/background', post).then(async response => { await response.text(); go(); })",
      posts: ['/background'],
    },
    'competing requests': {
      script:
        'Promise.all([fetch(form.action, post), fetch(form.action, post)].map(async request => (await request).text())).then(go)',
      posts: ['/finish', '/finish'],
    },
    'background POST': {
      script:
        'setTimeout(() => fetch(form.action, post).then(async response => { await response.text(); go(); }), 50)',
      posts: ['/finish'],
    },
    'timer without an exchange': { script: 'setTimeout(go, 0)', posts: [] },
    'cancelled POST': {
      script: 'fetch(form.action, post).catch(go)',
      posts: ['/finish'],
    },
    'foreign redirect': { script: nativeReturn, posts: ['/finish'] },
    'return asks for another code': {
      script: nativeReturn,
      posts: ['/finish'],
    },
    'replacement loader': { script: nativeReturn, posts: ['/finish'] },
  };
  for (const [mode, exchange] of Object.entries(exchanges)) {
    await t.test(`refused fetch return: ${mode}`, timeout, async (t) => {
      const foreign = 'https://other.invalid/refused';
      const account = source + '/account';
      await workerStand(
        t,
        {
          response(request) {
            if (request.url === source + '/overview')
              return { status: 302, location: loginOrigin + '/login' };
            if (request.url === loginOrigin + '/login')
              return {
                status: 200,
                html: `${loginForm}<script>
                  const form = document.querySelector('form');
                  const post = { method: 'POST' };
                  const go = () => location.assign(${JSON.stringify(account)});
                  form.addEventListener('submit', event => {
                    event.preventDefault();
                    ${exchange.script};
                  });
                </script>`,
              };
            if (
              request.method === 'POST' &&
              exchange.posts.some((path) => request.url === loginOrigin + path)
            )
              return mode === 'cancelled POST'
                ? { abort: true }
                : { status: 'status' in exchange ? exchange.status : 200, html: 'exchange' };
            if (request.url === account)
              return mode === 'foreign redirect'
                ? { status: 302, location: foreign }
                : {
                    status: 200,
                    html:
                      '<h1 id="account">Returned document</h1>' +
                      (mode === 'return asks for another code'
                        ? '<label>Code <input autocomplete="one-time-code"></label>'
                        : ''),
                  };
          },
        },
        async (fixture) => {
          await fixture.open();
          const page = fixture.sourcePage();
          const client = await fixture.connect();
          await fixture.input();
          const failed =
            mode === 'cancelled POST'
              ? page.waitForEvent('requestfailed', {
                  predicate: (request) => request.url() === loginOrigin + '/finish',
                })
              : undefined;
          void failed?.catch(() => {});
          await page.getByRole('button', { name: 'Continue', exact: true }).click();
          if (failed) {
            await until(
              () => fixture.requests.some(({ url }) => url === loginOrigin + '/finish'),
              'POST reached the intercept before cancellation',
            );
            assert.match((await failed).failure()?.errorText ?? '', /ERR_ABORTED/);
          }
          if (mode === 'foreign redirect') {
            await until(
              () => fixture.requests.some(({ url, accepted }) => url === foreign && !accepted),
              'return attempted the forbidden redirect',
            );
            await fixture.ownerPage.getByText('source-origin-refused', { exact: true }).waitFor();
          } else {
            await page.getByRole('heading', { name: 'Returned document' }).waitFor();
            if (mode === 'replacement loader') await page.reload();
            await fixture.confirm();
            await visiblePending(fixture.ownerPage);
          }
          assert.deepEqual(
            fixture.requests
              .filter(({ method }) => method === 'POST')
              .map(({ url }) => new URL(url).pathname)
              .sort(),
            exchange.posts,
          );
          refused(await client.call('current_task'), 'session-unavailable');
          assert.equal(fixture.launches.length, 0);
          assert.equal(savedSnapshots(fixture.paths.database).length, 0);
        },
      );
    });
  }

  await t.test('early confirmation on the agreed login origin', timeout, async (t) => {
    await workerStand(
      t,
      {
        response(request) {
          if (request.url === `${source}/overview`)
            return { status: 302, location: `${loginOrigin}/login` };
          if (request.url === `${loginOrigin}/login`) return { status: 200, html: loginForm };
        },
      },
      async (fixture) => {
        await fixture.open();
        const page = fixture.sourcePage();
        assert.equal(page.url(), `${loginOrigin}/login`);
        await fixture.input();
        assert.ok((await page.getByLabel('Password', { exact: true }).inputValue()) === rawMarker);
        const client = await fixture.connect();
        await fixture.confirm();
        await visiblePending(fixture.ownerPage);
        refused(await client.call('snapshot'), 'session-unavailable');
        assert.equal(fixture.launches.length, 0);
        assert.equal(savedSnapshots(fixture.paths.database).length, 0);
        t.diagnostic('checkpoint=early-confirmation-on-login-origin-refused');
      },
    );
  });

  await t.test('foreign https redirect', timeout, async (t) => {
    const foreign = 'https://other.invalid/refused';
    await workerStand(
      t,
      {
        response(request) {
          if (request.url === `${source}/overview`) return { status: 302, location: foreign };
        },
      },
      async (fixture) => {
        await fixture.open();
        assert.ok(
          fixture.requests.some((request) => request.url === foreign && !request.accepted),
          'BLOCKED: guarded redirect hop reached',
        );
        const client = await fixture.connect();
        refused(await client.call('snapshot'), 'session-unavailable');
        assert.equal(fixture.launches.length, 0);
        assert.equal(savedSnapshots(fixture.paths.database).length, 0);
        await fixture.ownerPage.getByText('source-origin-refused', { exact: true }).waitFor();
        const body = await fixture.ownerPage.locator('body').innerText();
        assert.ok(
          body.includes('source-origin-refused') && !body.includes(foreign),
          'trusted window must show only a safe refusal',
        );
      },
    );
  });

  await t.test('foreign https redirect after manual login submission', timeout, async (t) => {
    const foreign = 'https://other.invalid/refused';
    await workerStand(
      t,
      {
        response(request) {
          if (request.url === `${source}/overview`)
            return { status: 302, location: `${loginOrigin}/login` };
          if (request.url === `${loginOrigin}/login`) return { status: 200, html: loginForm };
          if (request.url === `${loginOrigin}/finish` && request.method === 'POST')
            return { status: 303, location: foreign };
        },
      },
      async (fixture) => {
        await fixture.open();
        const client = await fixture.connect();
        const page = fixture.sourcePage();
        await fixture.input();
        await page
          .getByRole('button', { name: 'Continue', exact: true })
          .click()
          .catch(() => {});
        await until(
          () =>
            fixture.requests.some(
              ({ url, method, accepted }) =>
                url === `${loginOrigin}/finish` && method === 'POST' && accepted,
            ) && fixture.requests.some(({ url, accepted }) => url === foreign && !accepted),
          'manual login POST followed by refused foreign hop',
        );
        t.diagnostic('checkpoint=manual-login-post-with-refused-foreign-hop');
        await fixture.ownerPage
          .getByText('Переход за пределы согласованного источника отклонён.', { exact: true })
          .waitFor();
        const body = await fixture.ownerPage.locator('body').innerText();
        assert.ok(body.includes('source-origin-refused') && !body.includes(foreign));
        refused(await client.call('snapshot'), 'session-unavailable');
        refused(await (await fixture.connect()).call('snapshot'), 'session-unavailable');
        assert.equal(fixture.launches.length, 0);
        assert.equal(savedSnapshots(fixture.paths.database).length, 0);
      },
    );
  });

  await t.test('former login origin after confirmation', timeout, async (t) => {
    const formerOrigin = `${loginOrigin}/former-login`;
    await workerStand(
      t,
      {
        response(request) {
          if (request.url === `${source}/next`) return { status: 302, location: formerOrigin };
        },
      },
      async (fixture) => {
        const client = await fixture.ready();
        const page = fixture.sourcePage();
        await page
          .getByRole('link', { name: 'Next page', exact: true })
          .click()
          .catch(() => {});
        await until(
          () =>
            fixture.requests.some(
              ({ url, method, accepted }) =>
                url === `${source}/next` && method === 'GET' && accepted,
            ) && fixture.requests.some(({ url, accepted }) => url === formerOrigin && !accepted),
          'manual navigation to the former login origin was denied after confirmation',
        );
        t.diagnostic('checkpoint=former-login-origin-refused-after-confirmation');
        await fixture.ownerPage.getByText('source-origin-refused', { exact: true }).waitFor();
        await until(() => page.isClosed(), 'source closed after former origin refusal');
        assert.deepEqual(fixture.stopped, [0]);
        refused(await client.call('snapshot'), 'session-unavailable');
        refused(await (await fixture.connect()).call('snapshot'), 'session-unavailable');
        assert.equal(savedSnapshots(fixture.paths.database).length, 0);
      },
    );
  });

  for (const stage of [
    'same URL new document during confirmation',
    'document context disappears during confirmation',
  ] as const) {
    await t.test(stage, timeout, async (t) => {
      const entered = signal<CDPSession>();
      const release = signal<void>();
      let armed = false;
      await workerStand(
        t,
        {
          document(cdp) {
            const send = cdp.send.bind(cdp);
            cdp.send = (async (
              method: Parameters<CDPSession['send']>[0],
              params?: Parameters<CDPSession['send']>[1],
            ) => {
              if (armed && method === 'DOMSnapshot.captureSnapshot') {
                armed = false;
                entered.resolve(cdp);
                await release.promise;
              }
              return send(method, params);
            }) as CDPSession['send'];
          },
        },
        async (fixture) => {
          await fixture.open();
          await fixture.finishInput();
          const page = fixture.sourcePage();
          const originalUrl = page.url();
          const client = await fixture.connect();
          armed = true;
          const confirmation = fixture.refusedConfirmation();
          void confirmation.catch(() => {});
          try {
            const cdp = await bounded(
              entered.promise,
              'confirmation reached current document snapshot check',
            );
            if (stage === 'same URL new document during confirmation') {
              const previousNavigations = fixture.requests.length;
              await page.reload();
              assert.ok(
                page.url() === originalUrl &&
                  fixture.requests
                    .slice(previousNavigations)
                    .some((request) => request.accepted && request.url === originalUrl),
                'new committed load must preserve URL',
              );
            } else await cdp.detach();
          } finally {
            armed = false;
            release.resolve();
          }
          await confirmation;
          refused(await client.call('current_task'), 'session-unavailable');
          assert.equal(fixture.launches.length, 0);
          assert.equal(savedSnapshots(fixture.paths.database).length, 0);
          await until(
            async () =>
              /login-(snapshot-check|document-check|observation-failed)|source-(frame-changed|session-closed)/.test(
                await fixture.ownerPage.locator('body').innerText(),
              ),
            'safe current-document refusal in owner window',
          );
        },
      );
    });
  }
});

test(
  'keeps the gate closed for repeated password or code and early confirmation',
  matrix,
  async (t) => {
    for (const stage of [
      'confirmation before input',
      'confirmation with password still visible',
      'password requested again',
      'one-time code requested again',
    ] as const) {
      await t.test(stage, timeout, async (t) => {
        await workerStand(t, {}, async (fixture) => {
          await fixture.open();
          const sourcePage = fixture.sourcePage();
          const client = await fixture.connect();
          if (stage === 'confirmation with password still visible') {
            await fixture.input();
            assert.ok(
              (await sourcePage.getByLabel('Password', { exact: true }).inputValue()) === rawMarker,
              'BLOCKED: current input occurred',
            );
          }
          if (stage === 'password requested again' || stage === 'one-time code requested again') {
            await fixture.finishInput();
            const code = stage === 'one-time code requested again';
            await sourcePage.locator('body').evaluate((body, oneTime) => {
              const input = document.createElement('input');
              input.type = oneTime ? 'text' : 'password';
              input.autocomplete = oneTime ? 'one-time-code' : 'current-password';
              input.setAttribute('aria-label', 'Second challenge');
              body.append(input);
            }, code);
            await sourcePage.getByLabel('Second challenge').waitFor({ state: 'visible' });
          }
          await fixture.confirm();
          await visiblePending(fixture.ownerPage);
          refused(await client.call('current_task'), 'session-unavailable');
          refused(await client.call('snapshot'), 'session-unavailable');
          assert.ok(
            !sourcePage.isClosed() && fixture.launches.length === 0,
            'pending confirmation must keep the original window and gate',
          );
          assert.equal(savedSnapshots(fixture.paths.database).length, 0);
        });
      });
    }
  },
);

test(
  'reports bounded navigation http and tls failures without opening admission',
  matrix,
  async (t) => {
    for (const stage of ['navigation deadline', 'HTTP 503', 'TLS handshake error'] as const) {
      await t.test(stage, timeout, async (t) => {
        let tlsAttempt = false;
        const url = `${source}/overview`;
        let loopbackPort: number | undefined;
        if (stage === 'TLS handshake error') {
          const server = createServer((socket) => {
            socket.on('error', () => {});
            socket.once('data', (bytes) => {
              tlsAttempt ||= bytes[0] === 0x16 && bytes[1] === 0x03 && bytes[5] === 1;
              socket.end(Buffer.from([0x15, 0x03, 0x03, 0, 2, 2, 40]));
            });
          });
          server.listen(0, '127.0.0.1');
          await once(server, 'listening');
          t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
          const address = server.address();
          assert.ok(address && typeof address !== 'string');
          loopbackPort = address.port;
        }
        await workerStand(
          t,
          {
            loopbackPort,
            navigationTimeout: stage === 'navigation deadline' ? 2000 : undefined,
            response(request) {
              if (request.url !== url) return;
              if (stage === 'navigation deadline') return { stall: true };
              if (stage === 'HTTP 503') return { status: 503, html: '<h1>Unavailable</h1>' };
            },
          },
          async (fixture) => {
            await fixture.debug();
            const start = performance.now();
            await fixture.open();
            const duration = performance.now() - start;
            assert.ok(
              fixture.requests.some((request) => request.url === url && request.accepted),
              'BLOCKED: requested navigation reached browser transport',
            );
            if (stage === 'TLS handshake error') {
              assert.ok(tlsAttempt, 'BLOCKED: loopback did not receive a TLS ClientHello');
              assert.ok(
                fixture.navigationFailures.some((code) => /ERR_SSL|ERR_TLS|^tls$/.test(code)),
                'BLOCKED: Chromium did not record the TLS handshake error',
              );
            }
            if (stage === 'navigation deadline') {
              assert.ok(
                fixture.navigationFailures.includes('timeout'),
                'BLOCKED: Chrome goto reported a timeout at the injected navigation limit',
              );
              assert.ok(
                duration >= 1800 && duration < 7500,
                'held navigation must terminate within its deadline and teardown budget',
              );
            }
            if (stage === 'HTTP 503') {
              assert.ok(
                fixture.navigationStatuses.includes(503),
                'BLOCKED: Chromium did not observe the HTTP failure response',
              );
            }
            t.diagnostic('checkpoint=specified-browser-navigation-failure');
            const code =
              stage === 'navigation deadline'
                ? 'source-navigation-timeout'
                : stage === 'HTTP 503'
                  ? 'source-http-error'
                  : 'source-tls-error';
            const client = await fixture.connect();
            refused(await client.call('current_task'), 'session-unavailable');
            assert.equal(fixture.launches.length, 0);
            assert.equal(savedSnapshots(fixture.paths.database).length, 0);
            const body = await fixture.ownerPage.locator('body').innerText();
            assert.ok(
              body.includes(code) && !body.includes(url),
              'owner must see a distinct bounded safe navigation failure',
            );
            assert.equal(
              await fixture.ownerPage
                .getByRole('button', { name: confirmLabel, exact: true })
                .count(),
              0,
            );
          },
        );
      });
    }
  },
);

test('accepts one confirmation only after current manual input', matrix, async (t) => {
  await t.test(
    'manual navigation, page message, missing form and timer without input',
    timeout,
    async (t) => {
      await workerStand(
        t,
        {
          response(request) {
            if (request.url === `${source}/next`)
              return { status: 200, html: '<h1>Overview heading</h1>' };
          },
        },
        async (fixture) => {
          const client = await fixture.connect();
          refused(await client.call('current_task'), 'session-unavailable');
          await fixture.open();
          const page = fixture.sourcePage();
          await Promise.all([
            page.waitForURL(`${source}/next`),
            page.getByRole('link', { name: 'Next page' }).click(),
          ]);
          assert.equal(await page.locator('form').count(), 0);
          await bounded(
            page.evaluate(async () => {
              const message = new Promise<void>((resolve) => {
                addEventListener(
                  'message',
                  (event) => {
                    if (event.source === window && event.data?.type === 'login-complete') resolve();
                  },
                  { once: true },
                );
                window.postMessage({ type: 'login-complete' }, '*');
              });
              await Promise.all([message, new Promise<void>((resolve) => setTimeout(resolve, 0))]);
            }),
            'page message and timer in the current document',
          );
          t.diagnostic('checkpoint=manual-navigation-message-and-timer');
          await nextTurn();
          refused(
            await client.call('readText', { snapshotNumber: 1, nodeNumber: 1 }),
            'session-unavailable',
          );
          await fixture.confirm();
          await visiblePending(fixture.ownerPage);
          assert.equal(fixture.launches.length, 0);
        },
      );
    },
  );

  await t.test('one trusted confirmation of current manual input', timeout, async (t) => {
    await workerStand(t, {}, async (fixture) => {
      await fixture.open();
      const client = await fixture.connect();
      await fixture.finishInput();
      refused(await client.call('snapshot'), 'session-unavailable');
      assert.equal(fixture.launches.length, 0);
      await fixture.confirm();
      await until(
        () => fixture.launches.length === 1,
        'exactly one worker launch after confirmation',
      );
      content(await client.call('current_task'), 'first task after confirmation');
      const parts = content(
        await client.call('snapshot'),
        'first protected snapshot after confirmation',
      );
      assert.ok(
        parts[0]?.text?.includes('[секрет]') && parts[1]?.type === 'image',
        'protected snapshot starts after one owner gesture',
      );
      assert.equal(
        await fixture.ownerPage.getByRole('button', { name: confirmLabel, exact: true }).count(),
        0,
      );
      assert.equal(fixture.launches.length, 1);
    });
  });
});

test('distinguishes confirmation waiting reasons without changing admission', matrix, async (t) => {
  const formText = 'В окне источника ещё видна форма входа';
  const manualText = 'Foliome не связал ручной ввод с открытым документом';
  const cases = [
    { name: '6.15 active-login', reason: 'active-login', texts: [formText] },
    { name: '6.15 manual-not-current', reason: 'manual-not-current', texts: [manualText] },
    {
      name: '6.15 active-login-and-manual-not-current',
      reason: 'active-login-and-manual-not-current',
      texts: [formText, manualText],
    },
    {
      name: '6.16 waiting-navigation',
      reason: 'waiting-navigation',
      texts: ['Страница источника ещё загружается'],
    },
    {
      name: '6.16 waiting-login-origin',
      reason: 'waiting-login-origin',
      texts: ['Вход открыт на странице авторизации'],
    },
  ] as const;

  for (const scenario of cases) {
    await t.test(scenario.name, timeout, async (t) => {
      const outcomes: unknown[] = [];
      await workerStand(
        t,
        {
          confirmation: (result) => outcomes.push(result),
          response(request) {
            if (scenario.reason === 'waiting-login-origin') {
              if (request.url === `${source}/overview`)
                return { status: 302, location: `${loginOrigin}/login` };
              if (request.url === `${loginOrigin}/login`) return { status: 200, html: loginForm };
            }
            if (request.url === `${source}/next`) {
              if (scenario.reason === 'waiting-navigation') return { stall: true };
              if (scenario.reason === 'manual-not-current')
                return { status: 200, html: '<h1>Overview heading</h1>' };
            }
          },
        },
        async (fixture) => {
          await fixture.debug();
          await fixture.open();
          const page = fixture.sourcePage();
          const client = await fixture.connect();
          await fixture.input();
          if (
            scenario.reason === 'manual-not-current' ||
            scenario.reason === 'active-login-and-manual-not-current'
          ) {
            await Promise.all([
              page.waitForURL(`${source}/next`),
              page.getByRole('link', { name: 'Next page' }).click(),
            ]);
            if (scenario.reason === 'manual-not-current')
              assert.equal(await page.locator('form').count(), 0);
          }
          if (scenario.reason === 'waiting-navigation') {
            await page.getByRole('link', { name: 'Next page' }).click({ noWaitAfter: true });
            await until(
              () =>
                fixture.requests.some(({ url, accepted }) => url === `${source}/next` && accepted),
              'BLOCKED: tracked navigation reached the held request',
            );
          }
          if (scenario.reason === 'waiting-login-origin')
            assert.equal(page.url(), `${loginOrigin}/login`);
          if (
            scenario.reason === 'active-login' ||
            scenario.reason === 'active-login-and-manual-not-current'
          )
            assert.equal(await page.getByLabel('Password', { exact: true }).isVisible(), true);

          refused(await client.call('current_task'), 'session-unavailable');
          assert.equal(fixture.launches.length, 0);
          await fixture.confirm();
          await visiblePending(fixture.ownerPage);
          refused(await client.call('current_task'), 'session-unavailable');
          refused(await client.call('snapshot'), 'session-unavailable');
          assert.equal(fixture.launches.length, 0);
          assert.equal(savedSnapshots(fixture.paths.database).length, 0);
          const body = await fixture.ownerPage.locator('body').innerText();
          noRaw(body);
          assert.ok(!body.includes(source) && !body.includes(loginOrigin));
          for (const text of scenario.texts)
            assert.ok(body.includes(text), `missing safe text: ${text}`);
          if (
            scenario.reason === 'waiting-navigation' ||
            scenario.reason === 'waiting-login-origin'
          )
            assert.ok(!body.includes(manualText), 'navigation is not a missing manual action');
          assert.deepEqual(outcomes, [scenario.reason]);
          await until(
            async () =>
              (await traces(fixture.paths.data)).some(
                (event) =>
                  event.operation === 'login-confirmation' &&
                  event.outcome === 'pending' &&
                  event.reason === scenario.reason,
              ),
            'safe waiting reason is persisted in the technical journal',
          );
          t.diagnostic('checkpoint=confirmation-waiting-reason-logged');
        },
      );
    });
  }

  await t.test('6.16 committed transition remains pending without current evidence', async (t) => {
    const current = () => true;
    assert.equal(await waitForCommittedLoginTransition({ transferred: false }, current), false);
    assert.equal(
      await waitForCommittedLoginTransition({ transferred: false, deadline: 0 }, current),
      false,
    );
    for (const [matched, currentAfterWait, expected] of [
      [false, true, false],
      [true, false, false],
      [true, true, true],
    ] as const) {
      const attempt: Parameters<typeof waitForCommittedLoginTransition>[0] = {
        transferred: false,
        deadline: performance.now() + 10_000,
      };
      let ownsTransition = true;
      const settled = waitForCommittedLoginTransition(attempt, () => ownsTransition);
      assert.ok(attempt.settle);
      ownsTransition = currentAfterWait;
      attempt.settle(matched);
      assert.equal(await settled, expected);
    }
    assert.equal(await waitForCommittedLoginTransition({ transferred: true }, current), true);
    t.diagnostic('checkpoint=committed-navigation-remains-waiting');
  });

  await t.test('6.15 one confirmation after current manual input', timeout, async (t) => {
    const outcomes: unknown[] = [];
    await workerStand(t, { confirmation: (result) => outcomes.push(result) }, async (fixture) => {
      await fixture.open();
      const client = await fixture.connect();
      await fixture.finishInput();
      refused(await client.call('current_task'), 'session-unavailable');
      assert.equal(fixture.launches.length, 0);
      assert.deepEqual(outcomes, []);
      await fixture.confirm();
      await until(() => fixture.launches.length === 1, 'one worker after one confirmation');
      assert.deepEqual(outcomes, ['confirmed']);
      content(await client.call('current_task'), 'first task after confirmation');
      assert.equal(fixture.launches.length, 1);
      assert.equal(await fixture.ownerPage.getByRole('button', { name: confirmLabel }).count(), 0);
    });
  });
});

test(
  'reconstructs one complete login diagnostic chain from the actual Chrome run',
  matrix,
  async (t) => {
    async function run(debug: boolean, switchDebug = false) {
      const browser = watchLoginDelivery();
      const outcomes: unknown[] = [];
      const overview = `${source}/overview`;
      const review = `${source}/review`;
      const finish = `${source}/finish`;
      const account = `${source}/account`;
      const details = `${account}#details`;
      const next = `${source}/next`;
      let saved: Awaited<ReturnType<typeof loginDiagnostics>> = [];
      let legacy: Awaited<ReturnType<typeof traces>> = [];
      let confirmationView = '';
      let commitsBeforeManual = 0;
      await workerStand(
        t,
        {
          document: browser.document,
          confirmation: (result) => outcomes.push(result),
          response({ url, method }) {
            if (url === overview)
              return { status: 200, html: `${loginForm}<a href="/review">Review sign-in</a>` };
            if (url === review) return { status: 200, html: '<h1>Sign-in information</h1>' };
            if (url === finish && method === 'POST') return { status: 303, location: account };
            if (url === account)
              return {
                status: 200,
                html: '<h1>Account dashboard</h1><a href="#details">Details</a><section id="details"></section><a href="/next">Continue to summary</a>',
              };
            if (url === next) return { status: 200, html: '<h1>Account summary</h1>' };
          },
        },
        async (fixture) => {
          if (debug) await fixture.debug();
          await fixture.open();
          const page = fixture.sourcePage();
          const client = await fixture.connect();
          const beforeReview = await browser.currentFrame();
          await page.getByRole('link', { name: 'Review sign-in' }).click();
          await page.getByRole('heading', { name: 'Sign-in information' }).waitFor();
          await page.goBack({ waitUntil: 'load' });
          await page.getByRole('button', { name: 'Continue', exact: true }).waitFor();
          const initial = await browser.currentFrame();
          const historyCommit = browser.commits.find(
            ({ loader, url }) => url === overview && loader === initial.loaderId,
          );
          assert.ok(
            historyCommit &&
              initial.loaderId !== beforeReview.loaderId &&
              browser.commits.some((row) => row.url === review && row.order < historyCommit.order),
            'BLOCKED: browser history returns through a new document commit',
          );
          await until(
            () =>
              browser.bindings.some(
                ({ type, delivery }) =>
                  type === 'initial-checkpoint' && (delivery ?? 0) > historyCommit.order,
              ),
            'initial observer checkpoint on the form document',
          );
          commitsBeforeManual = browser.commits.filter(({ url }) => url.startsWith(source)).length;
          await fixture.input();
          await until(
            () =>
              browser.bindings.some(
                ({ type, delivery }) => type === 'manual' && (delivery ?? 0) > historyCommit.order,
              ),
            'trusted manual binding delivered on the form document',
          );
          const [manual] = browser.bindings.filter(({ type }) => type === 'manual');
          assert.ok(
            manual.delivery &&
              browser.bindings.some(
                ({ type, context, delivery }) =>
                  type === 'initial-checkpoint' &&
                  context === manual.context &&
                  (delivery ?? 0) > historyCommit.order &&
                  (delivery ?? Infinity) < manual.delivery!,
              ),
            'BLOCKED: manual evidence comes from the ready form context',
          );
          t.diagnostic('checkpoint=history-reload-and-ready-manual-origin');

          const held = browser.hold({
            binding: (type) => type === 'login-submit' || type === 'login-navigation',
          });
          try {
            await page.getByRole('button', { name: 'Continue', exact: true }).click();
            await page.getByRole('heading', { name: 'Account dashboard' }).waitFor();
            await bounded(held, 'stationary form evidence was queued from Chrome');
            const commit = browser.commits.find(({ url }) => url === account);
            const documents = browser.requests.filter(
              ({ type, url }) => type === 'Document' && (url === finish || url === account),
            );
            assert.deepEqual(
              documents.map(({ method, redirect }) => ({ method, redirect })),
              [
                { method: 'POST', redirect: undefined },
                { method: 'GET', redirect: 303 },
              ],
              'BLOCKED: Chrome reached the native POST and HTTP 303 GET',
            );
            const [post, redirect] = documents;
            assert.ok(
              commit &&
                post.id === redirect.id &&
                post.loader === redirect.loader &&
                commit.loader === post.loader &&
                commit.loader !== initial.loaderId &&
                post.order < redirect.order &&
                redirect.order < commit.order,
              'BLOCKED: the POST, redirect and commit are one browser chain',
            );
            const submit = browser.bindings.find(
              ({ type, context }) => type === 'login-submit' && context === manual.context,
            );
            assert.ok(
              submit && submit.delivery === undefined,
              'BLOCKED: the form evidence is still held at commit',
            );
            await until(
              () =>
                browser.bindings.some(
                  ({ type, delivery }) =>
                    type === 'initial-checkpoint' && (delivery ?? 0) > commit.order,
                ),
              'destination observer checkpoint',
            );
            browser.release();
            assert.ok(
              (submit.delivery ?? 0) > commit.order,
              'BLOCKED: real form evidence reached the collector after the commit',
            );

            t.diagnostic('checkpoint=native-303-main-commit-before-form-evidence');

            await page.getByRole('link', { name: 'Details', exact: true }).click();
            await bounded(page.waitForURL(details), 'Chrome follows the same-document link');
            const fragment = browser.within.find(({ url }) => url === details);
            assert.ok(
              fragment &&
                fragment.type === 'fragment' &&
                fragment.order > (submit.delivery ?? Infinity) &&
                (await browser.currentFrame()).loaderId === commit.loader,
              'BLOCKED: the fragment does not change the document loader',
            );
            await page.getByRole('link', { name: 'Continue to summary', exact: true }).click();
            await page.getByRole('heading', { name: 'Account summary' }).waitFor();
            const replacement = browser.commits.find(({ url }) => url === next);
            assert.ok(
              replacement &&
                replacement.order > fragment.order &&
                replacement.loader !== commit.loader &&
                replacement.loader !== initial.loaderId,
              'BLOCKED: a different document replaces the transfer target',
            );
            assert.equal(browser.bindings.filter(({ type }) => type === 'manual').length, 1);
            assert.equal(await page.locator('form').count(), 0);
            t.diagnostic('checkpoint=fragment-on-same-loader-then-new-document');
          } finally {
            browser.release();
          }

          refused(await client.call('snapshot'), 'session-unavailable');
          assert.equal(fixture.launches.length, 0);
          if (switchDebug) {
            await fixture.debug('error');
            await fixture.debug();
          }
          await fixture.confirm();
          await visiblePending(fixture.ownerPage);
          confirmationView = await fixture.ownerPage.locator('body').innerText();
          assert.ok(
            confirmationView.includes('Foliome не связал ручной ввод с открытым документом'),
          );
          assert.deepEqual(outcomes, ['manual-not-current']);
          refused(await client.call('current_task'), 'session-unavailable');
          refused(await client.call('snapshot'), 'session-unavailable');
          assert.equal(fixture.launches.length, 0);
          assert.deepEqual(savedSnapshots(fixture.paths.database), []);
          t.diagnostic('checkpoint=one-manual-not-current-confirmation-and-closed-gate');
          await fixture.close();
          legacy = await traces(fixture.paths.data);
          saved = await loginDiagnostics(fixture.paths.data);
        },
      );
      return { saved, legacy, confirmationView, commitsBeforeManual };
    }

    const full = await run(true);
    const debugOff = await run(false);
    assert.equal(debugOff.confirmationView, full.confirmationView);
    const switched = await run(true, true);
    assert.equal(switched.confirmationView, full.confirmationView);
    function verifyPreTag(observed: Awaited<ReturnType<typeof run>>) {
      const results = observed.saved.filter(({ reason }) => reason === 'confirmation-result');
      assert.ok(results.length <= 1, 'one saved confirmation decision');
      const saved = results.length ? observed.saved.slice(0, results[0].sequence) : observed.saved;
      const chain = verifySavedLoginTrace(saved, observed.legacy);
      const [
        installed,
        listeners,
        accepted,
        candidate,
        first,
        redirect,
        commit,
        targetReady,
        evidence,
        matched,
        applied,
        fragment,
        requested,
        cleared,
        replacement,
        slice,
        inputs,
        decision,
      ] = findInOrder(chain, [
        { reason: 'observer-installed' },
        { reason: 'navigation-listeners-ready' },
        { reason: 'manual-accepted', scope: 'main' },
        { reason: 'native-post' },
        { reason: 'document-request' },
        { reason: 'document-redirect', decision: 'http-3xx' },
        { reason: 'document-commit' },
        { reason: 'observer-ready', scope: 'main' },
        { reason: 'form-evidence-late' },
        { reason: 'form-matched' },
        { reason: 'transfer-applied' },
        { reason: 'same-document', direct: 'none', transfer: 'preserved' },
        { reason: 'navigation-requested' },
        { reason: 'transfer-cleared', direct: 'none', transfer: 'lost' },
        { reason: 'document-commit', direct: 'none', transfer: 'none' },
        { reason: 'confirmation-slice' },
        {
          reason: 'confirmation-inputs',
          activeLogin: 'no',
          directCurrent: 'no',
          transferCurrent: 'no',
        },
        { reason: 'confirmation-result', result: 'pending', decision: 'manual-not-current' },
      ]);
      const commits = chain.filter(
        ({ reason, sequence }) =>
          reason === 'document-commit' &&
          sequence > listeners.sequence &&
          sequence < accepted.sequence,
      );
      assert.equal(commits.length, observed.commitsBeforeManual);
      const [review, origin] = commits.slice(-2);
      assert.ok(review && origin && installed.sequence < listeners.sequence);
      assert.equal(review.document! + 1, origin.document);
      for (const row of [review, origin]) {
        assert.equal(row.direct, 'none');
        assert.equal(row.transfer, 'none');
      }
      const [ready] = findInOrder(chain.slice(origin.sequence, accepted.sequence - 1), [
        {
          reason: 'observer-ready',
          document: origin.document,
          context: accepted.context,
          scope: 'main',
        },
      ]);
      assert.equal(accepted.document, ready.document);
      assert.equal(chain.filter(({ reason }) => reason === 'manual-accepted').length, 1);
      assert.equal(chain.filter(({ reason }) => reason === 'native-post').length, 1);
      assert.equal(candidate.document, origin.document);
      for (const row of [first, redirect, commit, evidence, matched, applied])
        assert.equal(row.attempt, candidate.attempt, row.reason);
      assert.equal(evidence.document, origin.document);
      for (const row of [targetReady, applied, fragment])
        assert.equal(row.document, commit.document, row.reason);
      assert.equal(commit.document, origin.document! + 1);
      assert.equal(requested.document, commit.document);
      assert.equal(cleared.document, commit.document);
      assert.equal(replacement.document, commit.document! + 1);
      for (const row of [slice, inputs, decision])
        assert.equal(row.document, replacement.document, row.reason);
      assert.deepEqual(
        observed.legacy
          .filter(
            ({ operation, outcome }) =>
              outcome === 'ok' &&
              (operation === 'login-document' || operation === 'login-structure'),
          )
          .map(({ operation }) => operation),
        ['login-document', 'login-structure'],
      );
      assert.equal(
        observed.legacy.filter(
          ({ operation, outcome, reason }) =>
            operation === 'login-confirmation' &&
            outcome === 'pending' &&
            reason === 'manual-not-current',
        ).length,
        1,
      );
      for (const record of saved)
        assert.ok(
          !JSON.stringify(record).includes(source),
          'saved diagnostics exclude source addresses',
        );
      return chain;
    }

    assert.throws(() => verifyPreTag(debugOff), {
      message: 'incomplete saved Debug login trace: begin',
    });
    const [gap, resumed] = findInOrder(switched.saved, [
      { reason: 'trace-gap' },
      { reason: 'confirmation-slice' },
    ]);
    assert.equal(switched.saved.filter(({ reason }) => reason === 'trace-gap').length, 1);
    assert.equal(resumed.sequence, gap.sequence + 1);
    assert.throws(() => verifyPreTag(switched), {
      message: 'incomplete saved Debug login trace: recording gap',
    });
    const chain = verifyPreTag(full);
    const missingFragment = full.saved
      .filter(({ reason, transfer }) => reason !== 'same-document' || transfer !== 'preserved')
      .map((row, index) => ({ ...row, sequence: index + 1 }));
    assert.equal(missingFragment.length, full.saved.length - 1);
    assert.throws(() => verifyPreTag({ ...full, saved: missingFragment }), {
      message: /login diagnostics: missing ordered .*"reason":"same-document"/,
    });
    assert.equal(chain.at(-1)?.decision, 'manual-not-current');
    t.diagnostic('checkpoint=complete-saved-debug-chain-and-debug-off-rejected');
  },
);

test(
  'traces asynchronous form exchange and return decisions in browser event order',
  { timeout: 420_000 },
  async (t) => {
    const login = `${loginOrigin}/login`;
    const postUrl = `${loginOrigin}/finish`;
    const account = `${source}/account`;
    const next = `${source}/next`;
    let sawMatchedExchange = false;
    let sawReverseDelivery = false;
    const returned =
      'fetch(form.action, post).then(async response => { await response.text(); go(); })';
    const cases = [
      { name: 'fetch', script: returned, posts: 1, match: true },
      {
        name: 'fetch reordered',
        script:
          'fetch(form.action, post).then(async response => { await response.text(); status.textContent = "Exchange complete"; })',
        posts: 1,
        match: true,
      },
      {
        name: 'xhr',
        script:
          'const xhr = new XMLHttpRequest(); xhr.open("POST", form.action); xhr.addEventListener("load", go); xhr.send();',
        posts: 1,
        match: true,
      },
      {
        name: 'missing POST',
        script: 'setTimeout(go, 0)',
        posts: 0,
        code: 'exchange-part-missing',
      },
      {
        name: 'two POSTs',
        script:
          'Promise.all([fetch(form.action, post), fetch(form.action, post)].map(async request => (await request).text())).then(go)',
        posts: 2,
        code: 'exchange-ambiguous-post',
      },
      {
        name: 'different POST action',
        script:
          'fetch("/background", post).then(async response => { await response.text(); go(); })',
        posts: 1,
        code: 'exchange-mismatch',
      },
      {
        name: 'return before response',
        script: 'void fetch(form.action, post).catch(() => {}); setTimeout(go, 0)',
        posts: 1,
        code: 'exchange-expired',
      },
      {
        name: 'HTTP response failed',
        script: returned,
        posts: 1,
        code: 'exchange-response-failed',
      },
      {
        name: 'completion failed',
        script: 'fetch(form.action, post).catch(go)',
        posts: 1,
        code: 'exchange-completion-failed',
      },
      {
        name: 'candidate expired',
        script:
          'fetch(form.action, post).then(async response => { await response.text(); status.textContent = "Exchange complete"; })',
        posts: 1,
        code: 'exchange-expired',
      },
      {
        name: 'context replaced',
        script:
          'void fetch(form.action, post).catch(() => {}); status.textContent = "Review available";',
        posts: 1,
        code: 'form-cancelled',
      },
      {
        name: 'same document during exchange',
        script:
          'void fetch(form.action, post).catch(() => {}); status.textContent = "Review available";',
        posts: 1,
        code: 'same-document-during-exchange',
      },
    ] as const;
    for (const scenario of cases)
      await t.test(scenario.name, { timeout: 75_000 }, async (t) => {
        const browser = watchLoginDelivery();
        const outcomes: unknown[] = [];
        await workerStand(
          t,
          {
            document: browser.document,
            confirmation: (result) => outcomes.push(result),
            controlNavigationDeadline: ['candidate expired', 'return before response'].includes(
              scenario.name,
            ),
            response({ url, method }) {
              if (url === `${source}/overview`) return { status: 302, location: login };
              if (url === login)
                return {
                  status: 200,
                  html: `${loginForm}
          <a href="#review">Review in place</a><a href="${next}">Open another document</a>
          <p id="status"></p><button type="button" onclick="go()">Return after exchange</button><script>
          const form = document.querySelector('form');
          const status = document.querySelector('#status');
          const post = { method: 'POST' };
          const go = () => location.assign(${JSON.stringify(account)});
          form.addEventListener('submit', event => { event.preventDefault(); ${scenario.script}; });
        </script>`,
                };
              if (method === 'POST' && (url === postUrl || url === `${loginOrigin}/background`)) {
                if (scenario.name === 'HTTP response failed') return { status: 503 };
                if (scenario.name === 'completion failed') return { abort: true };
                if (
                  [
                    'return before response',
                    'context replaced',
                    'same document during exchange',
                  ].includes(scenario.name)
                )
                  return { stall: true };
                return { status: 200, html: 'accepted' };
              }
              if (url === account || url === next)
                return { status: 200, html: '<h1>Account dashboard</h1>' };
            },
          },
          async (fixture) => {
            await fixture.debug();
            await fixture.open();
            const page = fixture.sourcePage();
            const client = await fixture.connect();
            await fixture.input();
            const reverse =
              scenario.name === 'fetch reordered'
                ? browser.hold({
                    response: (id) =>
                      browser.requests.some(
                        (request) =>
                          request.id === id && request.url === postUrl && request.method === 'POST',
                      ),
                  })
                : undefined;
            await page
              .getByRole('button', { name: 'Continue', exact: true })
              .click({ noWaitAfter: true });
            await until(
              () =>
                browser.requests.filter(
                  ({ type, method }) => (type === 'Fetch' || type === 'XHR') && method === 'POST',
                ).length === scenario.posts,
              'Chrome observed the expected POST count',
            );
            const posts = browser.requests.filter(
              ({ type, method }) => (type === 'Fetch' || type === 'XHR') && method === 'POST',
            );
            const [post] = posts;
            if (reverse) {
              try {
                await bounded(reverse, 'real POST response notification held');
                await until(
                  () =>
                    browser.finishes.some(({ id, time }) => id === post?.id && time !== undefined),
                  'real POST completion observed while response delivery is held',
                );
                t.diagnostic('checkpoint=post-finished-before-response-delivery');
              } finally {
                browser.release();
              }
              await page.getByText('Exchange complete', { exact: true }).waitFor();
              await page.getByRole('button', { name: 'Return after exchange' }).click();
              sawReverseDelivery = true;
            }
            if (scenario.name === 'candidate expired') {
              await page.getByText('Exchange complete', { exact: true }).waitFor();
              assert.ok(fixture.expireNavigation);
              await fixture.expireNavigation();
              await page.getByRole('link', { name: 'Open another document' }).click();
            }
            if (scenario.name === 'same document during exchange') {
              await page.getByRole('link', { name: 'Review in place' }).click();
              await until(
                () => browser.within.some(({ url }) => url === `${login}#review`),
                'Chrome observed same-document navigation during the open exchange',
              );
            }
            if (
              scenario.name === 'context replaced' ||
              scenario.name === 'same document during exchange'
            )
              await page.getByRole('link', { name: 'Open another document' }).click();
            await page.getByRole('heading', { name: 'Account dashboard' }).waitFor();
            const commit = browser.commits.find(({ url }) => url === account || url === next);
            assert.ok(commit, 'BLOCKED: destination document committed');
            const get = browser.requests.find(
              ({ method, loader, type }) =>
                method === 'GET' && type === 'Document' && loader === commit.loader,
            );
            assert.ok(get && get.order < commit.order, 'BLOCKED: return GET precedes its commit');
            const response = browser.responses.find(({ id }) => id === post?.id);
            const finish = browser.finishes.find(({ id }) => id === post?.id);
            if ('match' in scenario) {
              assert.equal(post?.type, scenario.name === 'xhr' ? 'XHR' : 'Fetch');
              assert.ok(
                response?.status === 200 &&
                  finish?.time !== undefined &&
                  post.time <= response.time &&
                  post.time <= finish.time &&
                  response.time < get.time &&
                  finish.time <= get.time,
                'BLOCKED: actual POST, response and finish precede the return by browser time',
              );
            }
            if (scenario.name === 'HTTP response failed') assert.equal(response?.status, 503);
            if (scenario.name === 'completion failed')
              assert.ok(
                finish && finish.time === undefined,
                'BLOCKED: Chrome reports a failed completion',
              );
            if (scenario.name === 'return before response')
              assert.ok(
                !response || response.time >= get.time,
                'BLOCKED: return without a preceding successful response',
              );
            if (scenario.name === 'two POSTs') assert.ok(posts[0].id !== posts[1].id);
            if (scenario.name === 'return before response')
              t.diagnostic('checkpoint=return-before-post-response');
            if (scenario.name === 'return before response') {
              assert.ok(fixture.expireNavigation);
              await fixture.expireNavigation();
            }
            refused(await client.call('current_task'), 'session-unavailable');
            assert.equal(fixture.launches.length, 0);
            await fixture.confirm();
            if ('match' in scenario) {
              assert.deepEqual(outcomes, ['confirmed']);
              await until(
                () => fixture.launches.length === 1,
                'one worker after the verified return',
              );
              content(await client.call('current_task'), 'admitted task');
            } else {
              assert.deepEqual(outcomes, ['manual-not-current']);
              await visiblePending(fixture.ownerPage);
              refused(await client.call('snapshot'), 'session-unavailable');
              assert.equal(fixture.launches.length, 0);
              assert.deepEqual(savedSnapshots(fixture.paths.database), []);
            }
            t.diagnostic('checkpoint=ordinary-async-product-outcome');
            await fixture.close();
            const saved = await loginDiagnostics(fixture.paths.data);
            const [candidate] = findInOrder(saved, [{ reason: 'async-candidate' }]);
            assert.ok(candidate.attempt && candidate.document);
            if ('match' in scenario) {
              assert.ok(response && finish);
              const [request] = findInOrder(saved, [
                { reason: 'exchange-post', attempt: candidate.attempt },
              ]);
              const delivery =
                scenario.name === 'fetch reordered'
                  ? ['exchange-finished', 'exchange-response']
                  : response.order < finish.order
                    ? ['exchange-response', 'exchange-finished']
                    : ['exchange-finished', 'exchange-response'];
              const exchange = findInOrder(
                saved,
                delivery.map((reason) => ({ reason, attempt: candidate.attempt })),
              );
              assert.ok(request.sequence < exchange[0].sequence);
              const [back, moved] = findInOrder(saved, [
                { reason: 'exchange-return', attempt: candidate.attempt },
                { reason: 'transfer-applied', attempt: candidate.attempt },
              ]);
              findInOrder(saved, [{ reason: 'exchange-matched', attempt: candidate.attempt }]);
              assert.ok(exchange[1].sequence < moved.sequence && back.sequence < moved.sequence);
              assert.notEqual(moved.document, candidate.document);
              sawMatchedExchange = true;
            } else {
              const reason = ['context replaced', 'same document during exchange'].includes(
                scenario.name,
              )
                ? 'attempt-reset'
                : scenario.name === 'missing POST'
                  ? 'exchange-part-missing'
                  : scenario.code === 'exchange-expired'
                    ? 'attempt-expired'
                    : 'attempt-refused';
              findInOrder(saved, [
                { reason: candidate.reason, attempt: candidate.attempt },
                { reason, attempt: candidate.attempt, decision: scenario.code },
              ]);
              if (scenario.name === 'context replaced') {
                const [postRow, cancelled, cleared, committed] = findInOrder(saved, [
                  { reason: 'exchange-post', attempt: candidate.attempt },
                  {
                    reason: 'attempt-reset',
                    attempt: candidate.attempt,
                    decision: 'form-cancelled',
                  },
                  { reason: 'contexts-cleared', direct: 'lost', transfer: 'none' },
                  { reason: 'document-commit', direct: 'none', transfer: 'none' },
                ]);
                assert.equal(postRow.document, candidate.document);
                assert.equal(cancelled.document, candidate.document);
                assert.equal(cleared.document, candidate.document);
                assert.equal(committed.document, candidate.document! + 1);
              }
              assert.ok(
                saved.every(
                  ({ reason, attempt }) =>
                    reason !== 'transfer-applied' || attempt !== candidate.attempt,
                ),
              );
            }
          },
        );
      });
    if (sawMatchedExchange)
      assert.ok(
        sawReverseDelivery,
        'BLOCKED: Chrome did not deliver a successful exchange completion before its response notification',
      );
  },
);

const frozenConfirmationCases = [
  {
    name: 'active login',
    reason: 'active-login',
    flags: ['yes', 'yes', 'no'],
    text: 'В окне источника ещё видна форма входа',
  },
  {
    name: 'no current manual mark',
    reason: 'manual-not-current',
    flags: ['no', 'no', 'no'],
    text: 'Foliome не связал ручной ввод с открытым документом',
  },
  {
    name: 'active login and no mark',
    reason: 'active-login-and-manual-not-current',
    flags: ['yes', 'no', 'no'],
    text: 'В окне источника ещё видна форма входа',
  },
  {
    name: 'navigation pending',
    reason: 'waiting-navigation',
    flags: ['unavailable', 'unavailable', 'unavailable'],
    text: 'Страница источника ещё загружается',
  },
  {
    name: 'agreed login page',
    reason: 'waiting-login-origin',
    flags: ['unavailable', 'unavailable', 'unavailable'],
    text: 'Вход открыт на странице авторизации',
  },
  { name: 'current direct mark', reason: 'confirmed', flags: ['no', 'yes', 'no'] },
  { name: 'current transferred mark', reason: 'confirmed', flags: ['no', 'no', 'yes'] },
  {
    name: 'manual delivery after cut',
    reason: 'manual-not-current',
    flags: ['no', 'no', 'no'],
    text: 'Foliome не связал ручной ввод с открытым документом',
  },
] as const;

async function runConfirmation(
  t: import('node:test').TestContext,
  scenario: { name: string; reason: string; text?: string },
  debug: boolean,
) {
  const account = `${source}/account`;
  const late = scenario.name === 'manual delivery after cut';
  const other = scenario.name === 'other preparation';
  const stale = scenario.name === 'stale transfer';
  const get = scenario.name === 'native GET';
  const post = scenario.name === 'current transferred mark' || stale;
  const cancel = scenario.name === 'cancelled submit';
  const timer = scenario.name === 'timer without a form';
  const redirect = scenario.name === 'redirect without evidence';
  const browser = watchLoginDelivery();
  const outcomes: unknown[] = [];
  let saved: Awaited<ReturnType<typeof loginDiagnostics>> = [];
  let previous: Awaited<ReturnType<typeof traces>> = [];
  let visible = '';
  let afterCut = false;
  let previousClosed = false;
  let manualCount = 0;
  await workerStand(
    t,
    {
      confirmation: (result) => outcomes.push(result),
      document(cdp) {
        browser.document(cdp);
        if (!late) return;
        const send = cdp.send.bind(cdp);
        cdp.send = ((method: string, params?: { expression?: string }) => {
          if (
            !afterCut &&
            method === 'Runtime.evaluate' &&
            params?.expression?.includes('.loginActive(')
          ) {
            const manual = browser.bindings.find(({ type }) => type === 'manual');
            assert.ok(
              manual && manual.delivery === undefined,
              'BLOCKED: first trusted manual notification is still held at the frozen check',
            );
            browser.release();
            assert.ok(
              manual.delivery !== undefined,
              'BLOCKED: late manual notification reached the collector during verification',
            );
            afterCut = true;
          }
          return Reflect.apply(send, cdp, [method, params]);
        }) as CDPSession['send'];
      },
      response({ url, method }) {
        if (scenario.name === 'navigation pending' && url === `${source}/next`)
          return { stall: true };
        if (scenario.name === 'no current manual mark' && url === `${source}/next`)
          return { status: 200, html: '<h1>Account dashboard</h1>' };
        if (scenario.name === 'agreed login page') {
          if (url === `${source}/overview`)
            return { status: 302, location: `${loginOrigin}/login` };
          if (url === `${loginOrigin}/login`) return { status: 200, html: loginForm };
        }
        if (url === `${source}/overview`) {
          if (redirect) return { status: 302, location: account };
          if (other && previousClosed) return { status: 200, html: '<h1>Account dashboard</h1>' };
          if (timer)
            return {
              status: 200,
              html: '<h1>Account dashboard</h1><p role="status">Waiting</p><script>setTimeout(() => {document.querySelector("p").textContent = "Timer completed"}, 0)</script>',
            };
          if (get)
            return {
              status: 200,
              html: '<form action="/account" method="get"><label>Password <input type="password" required></label><button>Continue</button></form>',
            };
          if (cancel)
            return {
              status: 200,
              html: `${loginForm}<p role="status"></p><script>document.querySelector("form").addEventListener("submit", event => {event.preventDefault(); document.querySelector("p").textContent = "Submission cancelled"});</script>`,
            };
          if (post) return { status: 200, html: loginForm };
        }
        if (post && url === `${source}/finish` && method === 'POST')
          return { status: 303, location: account };
        if (url.split('?')[0] === account)
          return {
            status: 200,
            html: stale
              ? '<h1>Account dashboard</h1><a href="/next">Next page</a>'
              : '<h1>Account dashboard</h1>',
          };
        if (stale && url === `${source}/next`)
          return { status: 200, html: '<h1>Account summary</h1>' };
      },
    },
    async (fixture) => {
      if (debug) await fixture.debug();
      await fixture.open();
      if (other) {
        await fixture.finishInput();
        await until(
          () =>
            browser.bindings.some(
              ({ type, delivery }) => type === 'manual' && delivery !== undefined,
            ),
          'the previous preparation receives trusted input',
        );
        const firstPage = fixture.sourcePage();
        await fixture.revoke();
        assert.equal(firstPage.isClosed(), true);
        previousClosed = true;
        await fixture.open();
      }
      const page = fixture.sourcePage();
      const client = await fixture.connect();
      try {
        if (scenario.name === 'current direct mark' || late) {
          const held = late ? browser.hold({ binding: (type) => type === 'manual' }) : undefined;
          await fixture.finishInput();
          if (held) await bounded(held, 'genuine first manual notification is held');
        } else if (scenario.name !== 'active login and no mark' && !other && !timer && !redirect) {
          await fixture.input();
        }
        if (scenario.name === 'no current manual mark' || scenario.name === 'navigation pending') {
          await page.getByRole('link', { name: 'Next page' }).click({ noWaitAfter: true });
          await until(
            () =>
              fixture.requests.some(({ url, accepted }) => url === `${source}/next` && accepted),
            'next navigation reached Chrome',
          );
          if (scenario.name === 'no current manual mark')
            await page.getByRole('heading', { name: 'Account dashboard' }).waitFor();
        }
        if (scenario.name === 'agreed login page') assert.ok(page.url() === `${loginOrigin}/login`);
        if (post || get) {
          await page.getByRole('button', { name: 'Continue', exact: true }).click();
          await page.getByRole('heading', { name: 'Account dashboard' }).waitFor();
          assert.ok(
            browser.requests.some(
              ({ url, redirect, method }) =>
                method === 'GET' &&
                (post ? url === account && redirect === 303 : url.split('?')[0] === account),
            ),
            'BLOCKED: trusted form return occurred',
          );
        }
        if (stale) {
          await until(() => {
            const commit = browser.commits.find(({ url }) => url === account);
            return (
              commit !== undefined &&
              browser.bindings.some(
                ({ type, delivery }) =>
                  type === 'initial-checkpoint' && (delivery ?? 0) > commit.order,
              )
            );
          }, 'the transfer target observer is ready');
          await page.getByRole('link', { name: 'Next page', exact: true }).click();
          await page.getByRole('heading', { name: 'Account summary' }).waitFor();
        }
        if (cancel) {
          await page.getByRole('button', { name: 'Continue', exact: true }).click();
          await page
            .getByRole('status')
            .getByText('Submission cancelled', { exact: true })
            .waitFor();
          assert.ok(fixture.requests.every(({ url }) => url !== `${source}/finish`));
        }
        if (timer) {
          await page.getByRole('status').getByText('Timer completed', { exact: true }).waitFor();
          assert.equal(await page.locator('form').count(), 0);
        }
        if (other || redirect)
          await page.getByRole('heading', { name: 'Account dashboard' }).waitFor();
        refused(await client.call('snapshot'), 'session-unavailable');
        assert.equal(fixture.launches.length, 0);
        await fixture.confirm();
        assert.deepEqual(outcomes, [scenario.reason]);
        if (scenario.reason === 'confirmed') {
          await until(
            () => fixture.launches.length === 1,
            'exactly one worker runs after the ordinary confirmation',
          );
          content(await client.call('current_task'), 'current task after confirmation');
          assert.equal(
            await fixture.ownerPage.getByRole('button', { name: confirmLabel }).count(),
            0,
          );
        } else {
          await visiblePending(fixture.ownerPage);
          refused(await client.call('current_task'), 'session-unavailable');
          refused(await client.call('snapshot'), 'session-unavailable');
          assert.equal(fixture.launches.length, 0);
          assert.deepEqual(savedSnapshots(fixture.paths.database), []);
        }
        visible = await fixture.ownerPage.locator('body').innerText();
        if (scenario.text !== undefined) assert.ok(visible.includes(scenario.text));
        if (late) {
          assert.equal(afterCut, true, 'BLOCKED: late manual was delivered after the cut');
          manualCount = browser.bindings.filter(({ type }) => type === 'manual').length;
        }
        t.diagnostic('checkpoint=ordinary-confirmation-window-and-admission');
        await fixture.close();
        saved = await loginDiagnostics(fixture.paths.data);
        previous = await traces(fixture.paths.data);
      } finally {
        browser.release();
      }
    },
  );
  return { saved, previous, visible, manualCount };
}

test(
  'traces the frozen confirmation inputs and preserves every ordinary login outcome',
  matrix,
  async (t) => {
    for (const scenario of frozenConfirmationCases)
      await t.test(scenario.name, timeout, async (t) => {
        const full = await runConfirmation(t, scenario, true);
        const off = await runConfirmation(t, scenario, false);
        assert.equal(full.visible, off.visible, 'Debug preserves the owner window');
        assert.deepEqual(off.saved, []);
        const result = scenario.reason === 'confirmed' ? 'ok' : 'pending';
        assert.equal(
          full.previous.filter(
            ({ operation, outcome, reason }) =>
              operation === 'login-confirmation' &&
              outcome === result &&
              reason === (result === 'ok' ? undefined : scenario.reason),
          ).length,
          1,
        );
        const [activeLogin, directCurrent, transferCurrent] = scenario.flags;
        const [slice, flags, decision] = findInOrder(full.saved, [
          {
            reason:
              activeLogin === 'unavailable' ? 'confirmation-unavailable' : 'confirmation-slice',
          },
          {
            reason: 'confirmation-inputs',
            activeLogin,
            directCurrent,
            transferCurrent,
            ...(activeLogin === 'unavailable' && { decision: scenario.reason }),
          },
          {
            reason: 'confirmation-result',
            result,
            ...(result === 'pending' && { decision: scenario.reason }),
          },
        ]);
        assert.ok(slice.document);
        assert.equal(
          full.saved.filter(({ reason }) => reason === 'confirmation-slice').length,
          activeLogin === 'unavailable' ? 0 : 1,
        );
        assert.equal(flags.document, slice.document);
        assert.equal(decision.document, slice.document);
        if (activeLogin !== 'unavailable') {
          assert.deepEqual(
            full.previous
              .filter(
                ({ operation, outcome }) =>
                  outcome === 'ok' &&
                  (operation === 'login-document' || operation === 'login-structure'),
              )
              .map(({ operation }) => operation),
            ['login-document', 'login-structure'],
          );
        }
        if (scenario.name === 'manual delivery after cut') {
          const [late] = findInOrder(full.saved, [
            { reason: 'manual-after-slice', document: slice.document },
          ]);
          assert.ok(slice.sequence < late.sequence && late.sequence < flags.sequence);
        }
      });
  },
);

test(
  'preserves confirmation outcomes across fresh Chrome preparations',
  { timeout: 1_100_000 },
  async (t) => {
    const cases = [
      ...frozenConfirmationCases.map((scenario) => ({
        ...scenario,
        manualObservation:
          scenario.name === 'navigation pending'
            ? 'incomplete'
            : scenario.name === 'manual delivery after cut'
              ? 'missing'
              : undefined,
      })),
      { name: 'native GET', reason: 'confirmed', flags: ['no', 'no', 'yes'] },
      { name: 'cancelled submit', reason: 'active-login', flags: ['yes', 'yes', 'no'] },
      { name: 'stale transfer', reason: 'manual-not-current', flags: ['no', 'no', 'no'] },
      {
        name: 'other preparation',
        reason: 'manual-not-current',
        flags: ['no', 'no', 'no'],
        manualObservation: 'missing',
      },
      {
        name: 'timer without a form',
        reason: 'manual-not-current',
        flags: ['no', 'no', 'no'],
        manualObservation: 'missing',
      },
      {
        name: 'redirect without evidence',
        reason: 'manual-not-current',
        flags: ['no', 'no', 'no'],
        manualObservation: 'missing',
      },
    ] as const;
    for (const scenario of cases)
      await t.test(scenario.name, { timeout: 75_000 }, async (t) => {
        const late = scenario.name === 'manual delivery after cut';
        const other = scenario.name === 'other preparation';
        const stale = scenario.name === 'stale transfer';
        const full = await runConfirmation(t, scenario, true);
        const fresh = await runConfirmation(t, scenario, true);
        const off = await runConfirmation(t, scenario, false);
        assert.equal(full.visible, fresh.visible, 'fresh Chrome preserves the owner window');
        assert.equal(full.visible, off.visible, 'Debug preserves the owner window');
        assert.deepEqual(off.saved, []);
        if (late)
          assert.deepEqual([full.manualCount, fresh.manualCount, off.manualCount], [1, 1, 1]);
        const result = scenario.reason === 'confirmed' ? 'ok' : 'pending';
        const observations: unknown[] = [];
        for (const evidence of [full, fresh]) {
          const begin = evidence.saved.findLast(({ reason }) => reason === 'begin');
          assert.ok(begin, 'saved preparation begins');
          const current = evidence.saved.filter(({ sessionId }) => sessionId === begin.sessionId);
          const results = current.filter(({ reason }) => reason === 'confirmation-result');
          assert.equal(results.length, 1, 'one saved result for the preparation');
          if (other) {
            assert.ok(
              evidence.saved.some(
                ({ reason, sessionId }) =>
                  sessionId !== begin.sessionId && reason === 'manual-accepted',
              ),
            );
            assert.ok(current.every(({ reason }) => reason !== 'manual-accepted'));
          }
          // Validate existing local references with the legacy projection.
          const chain = verifySavedLoginTrace(
            current.slice(0, results[0].sequence).map((row) => {
              const projection = { ...row } as typeof row & { manualObservation?: unknown };
              if (row.reason === 'confirmation-inputs') {
                observations.push(projection.manualObservation);
                delete projection.manualObservation;
              }
              return projection;
            }),
            evidence.previous,
          );
          if (stale)
            findInOrder(chain, [{ reason: 'transfer-applied' }, { reason: 'transfer-cleared' }]);
          const [activeLogin, directCurrent, transferCurrent] = scenario.flags;
          const [slice, flags, decision] = findInOrder(chain, [
            {
              reason:
                activeLogin === 'unavailable' ? 'confirmation-unavailable' : 'confirmation-slice',
            },
            {
              reason: 'confirmation-inputs',
              activeLogin,
              directCurrent,
              transferCurrent,
              ...(activeLogin === 'unavailable' && { decision: scenario.reason }),
            },
            {
              reason: 'confirmation-result',
              result,
              ...(result === 'pending' && { decision: scenario.reason }),
            },
          ]);
          assert.equal(flags.document, slice.document);
          assert.equal(decision.document, slice.document);
          if ('manualObservation' in scenario && scenario.manualObservation === 'missing') {
            findInOrder(chain, [
              { reason: 'observer-ready', document: slice.document, scope: 'main' },
              { reason: 'confirmation-slice', document: slice.document },
              { reason: 'manual-missing', document: slice.document },
            ]);
            assert.ok(chain.every(({ reason }) => reason !== 'manual-accepted'));
          }
          const lateRows = chain.filter(({ reason }) => reason === 'manual-after-slice');
          if (late) {
            assert.equal(lateRows.length, 1);
            assert.equal(lateRows[0].document, slice.document);
            assert.ok(
              slice.sequence < lateRows[0].sequence && lateRows[0].sequence < flags.sequence,
            );
          } else assert.equal(lateRows.length, 0);
        }
        if ('manualObservation' in scenario && scenario.manualObservation !== undefined) {
          t.diagnostic('checkpoint=ordinary-confirmation-and-saved-slices-with-debug-on-and-off');
          assert.deepEqual(
            observations,
            [scenario.manualObservation, scenario.manualObservation],
            'RED: saved confirmation inputs distinguish missing manual evidence from incomplete observation',
          );
        }
      });
  },
);
