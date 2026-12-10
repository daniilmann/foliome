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
