import type { TestContext } from 'node:test';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const {
  setTimeout: sleep,
}: typeof import('node:timers/promises') = require('node:timers/promises');
const { bounded, content, loginOrigin, noRaw, refused, signal, source, until, workerStand } =
  require('./support/worker-preparation.ts') as typeof import('./support/worker-preparation.ts');

const {
  findInOrder,
  loginDiagnostics,
  verifySavedLoginTrace,
  watchLoginDelivery,
}: typeof import('./support/login-diagnostics.ts') = require('./support/login-diagnostics.ts');
const {
  navigationDeadlineMs,
}: typeof import('../../core/adapters/browser/collect-dom.ts') = require('../../core/adapters/browser/collect-dom.ts');

for (const action of [
  'click',
  'enter',
  'blur',
  'input',
  'script',
  'named fields',
  'repeat',
  'repeat by script',
  'late context',
  'late evidence',
  'replaced context',
] as const) {
  test(
    `binds ${action} to the browser's main login document and redirect`,
    { timeout: 35_000 },
    async (t) => {
      const repeats = action === 'repeat' || action === 'repeat by script';
      const refusedAction = action === 'script' || action === 'repeat by script';
      const delayContext = action === 'late context' || action === 'replaced context';
      const delayEvidence = action === 'late evidence';
      const firstPost = signal<void>();
      const browser = watchLoginDelivery();
      let posts = 0;
      await workerStand(
        t,
        {
          document: browser.document,
          response(request) {
            if (request.url === `${source}/overview`)
              return { status: 302, location: `${loginOrigin}/login` };
            if (request.url === `${loginOrigin}/login`)
              return {
                status: 200,
                html: `<form method="post" action="/finish">
                <label>Password <input type="password" name="password" required></label>
                ${
                  action === 'named fields'
                    ? ['action', 'method', 'target', 'elements', 'ownerDocument', 'isConnected']
                        .map((name) => `<input type="hidden" name="${name}" value="ordinary">`)
                        .join('')
                    : ''
                }
                ${['enter', 'blur', 'input', 'script'].includes(action) ? '' : '<button id="sign-in">Continue</button>'}
              </form>
              ${
                action === 'repeat by script'
                  ? `<script>
                const form = document.querySelector('form');
                form.addEventListener('submit', () => {
                  setTimeout(() => form.requestSubmit(), 300);
                }, { once: true });
                </script>`
                  : action === 'blur'
                    ? `<a href="#here">Outside the form</a><script>
                document.querySelector('input').addEventListener('blur', event =>
                  event.target.form.requestSubmit());
                </script>`
                    : action === 'input'
                      ? `<script>
                document.querySelector('input').addEventListener('input', event => {
                  if (event.isTrusted && event.target.validity.valid) event.target.form.requestSubmit();
                });
                </script>`
                      : ''
              }`,
              };
            if (request.url === `${loginOrigin}/finish` && request.method === 'POST') {
              posts++;
              if (repeats && posts === 1) {
                firstPost.resolve();
                return { stall: true };
              }
              return { status: 303, location: `${source}/account` };
            }
            if (request.url === `${source}/account`)
              return { status: 200, html: '<h1 id="overview">Overview heading</h1>' };
          },
        },
        async (fixture) => {
          await fixture.open();
          const page = fixture.sourcePage();
          const button = page.getByRole('button', { name: 'Continue', exact: true });
          const deliveryHeld =
            delayContext || delayEvidence
              ? browser.hold({
                  ...(delayContext && { contextOrigin: source }),
                  ...(delayEvidence && {
                    binding: (type: string) => ['login-submit', 'login-navigation'].includes(type),
                  }),
                })
              : undefined;
          try {
            const returned = repeats ? undefined : page.waitForURL(`${source}/account`);
            void returned?.catch(() => {});
            await fixture.input();
            if (repeats) {
              const bounds = await button.boundingBox();
              assert.ok(bounds && bounds.width && bounds.height);
              const click = () =>
                page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
              await Promise.all([click(), firstPost.promise]);
              if (!refusedAction) await click();
              // Playwright can report ERR_ABORTED for the first, deliberately replaced load.
              await until(
                () => page.isClosed() || page.url() === `${source}/account`,
                'second main document commits after the first request is cancelled',
              );
              assert.equal(page.isClosed(), false);
              assert.equal(page.url(), `${source}/account`);
            } else {
              if (action === 'enter') await page.getByLabel('Password').press('Enter');
              else if (action === 'blur') await page.getByRole('link').click();
              else if (action === 'script')
                await page.evaluate(() => document.forms[0].requestSubmit());
              else if (action === 'named fields') {
                const bounds = await page.evaluate(() => {
                  const rect = document.querySelector('#sign-in')?.getBoundingClientRect();
                  return rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null;
                });
                assert.ok(bounds, 'the sign-in button is present despite the named fields');
                await page.mouse.click(bounds.x, bounds.y);
              } else if (action !== 'input') await button.click();
              await returned;
            }
            assert.equal(posts, repeats ? 2 : 1);
            assert.equal(
              fixture.requests.filter(
                (request) =>
                  request.url === `${loginOrigin}/finish` &&
                  request.method === 'POST' &&
                  request.accepted,
              ).length,
              posts,
            );
            t.diagnostic('checkpoint=main-form-post-and-approved-return');
            const client = await fixture.connect();
            refused(await client.call('snapshot'), 'session-unavailable');
            if (deliveryHeld) {
              await bounded(deliveryHeld, 'collector notification queued');
              const request = fixture.ownerPage.waitForRequest(
                (pending) =>
                  pending.method() === 'POST' &&
                  new URL(pending.url()).pathname === '/preparation/login-complete',
              );
              let answered = false;
              const confirm = fixture.confirm().finally(() => {
                answered = true;
              });
              void confirm.catch(() => {});
              await request;
              await sleep(100);
              assert.equal(answered, false, 'the owner POST waits for the captured loader');
              if (action === 'replaced context')
                await page.goto(`${source}/next`, { waitUntil: 'commit' });
              else browser.release();
              await confirm;
            } else await fixture.confirm();
            if (refusedAction || action === 'replaced context') {
              await fixture.ownerPage
                .getByText('Завершите вход в окне источника и продолжите.')
                .waitFor();
              refused(await client.call('snapshot'), 'session-unavailable');
              assert.equal(fixture.launches.length, 0);
            } else {
              await until(
                () => fixture.launches.length === 1,
                'one confirmation after observed login',
              );
              const reply = await client.call('snapshot');
              assert.match(
                content(reply, 'snapshot after login')[0].text ?? '',
                /Overview heading/,
              );
              noRaw(reply);
            }
          } finally {
            browser.release();
          }
        },
      );
    },
  );
}

test(
  'retains the short local goto deadline and exact navigation refusal',
  { timeout: 30_000 },
  async (t) => {
    await workerStand(
      t,
      {
        navigationTimeout: 500,
        response(request) {
          if (request.url === `${source}/overview`) return { stall: true };
        },
      },
      async (fixture) => {
        await fixture.open();
        assert.ok(
          fixture.requests.some(({ url, accepted }) => url === `${source}/overview` && accepted),
          'BLOCKED: initial navigation reached the stalled response',
        );
        assert.ok(
          fixture.navigationFailures.includes('timeout'),
          'BLOCKED: the injected Chrome goto deadline fired',
        );
        t.diagnostic('checkpoint=held-navigation-hit-chrome-goto-deadline');
        await fixture.ownerPage.getByText('Страница источника не загрузилась в срок.').waitFor();
        const client = await fixture.connect();
        refused(await client.call('snapshot'), 'session-unavailable');
        assert.equal(fixture.launches.length, 0);
      },
    );
  },
);

test(
  'distinguishes scripted navigation after form cancellation from a standalone link',
  { timeout: 520_000 },
  async (t) => {
    const cases = [
      ['cancel then script', 'script', 'incomplete-observation', 'login-cancel'],
      ['standalone link', 'link', 'incomplete-observation', undefined],
      ['same URL with missing second reason', 'script', 'incomplete-observation', undefined],
      ['navigation binding first', 'form', 'matched', 'login-navigation'],
      ['CDP form observation first', 'form', 'matched', 'cdp-form'],
      ['form observation missing', undefined, 'incomplete-observation', undefined],
      ['different form destination', 'form', 'incomplete-observation', 'login-cancel'],
      [
        'different destination without CDP form',
        undefined,
        'incomplete-observation',
        'login-cancel',
      ],
      ['transfer becomes stale', 'form', 'matched', undefined],
      ['commit without request observation', 'link', 'incomplete-observation', undefined],
      ['document opened between request and commit', 'form', 'incomplete-observation', undefined],
      ['expired commit with Debug', 'form', 'stale', undefined],
      ['expired commit without Debug', 'form', 'stale', undefined],
      ['deadline crossed during commit with Debug', 'form', 'matched', undefined],
      ['deadline crossed during commit without Debug', 'form', 'matched', undefined],
      ['commit of another loader', 'form', 'document-mismatch', undefined],
    ] as const;
    for (const [mode, intent, match, registration] of cases)
      await t.test(mode, { timeout: 40_000 }, async (t) => {
        const browser = watchLoginDelivery();
        const outcomes: unknown[] = [];
        const bindingFirst = mode === 'navigation binding first';
        const cdpFirst = mode === 'CDP form observation first';
        const missing = mode === 'form observation missing';
        const orderOnly = mode === 'commit without request observation';
        const mismatchWithoutForm = mode === 'different destination without CDP form';
        const mismatch = mode === 'different form destination' || mismatchWithoutForm;
        const stale = mode === 'transfer becomes stale';
        const cancellation = mode === 'cancel then script';
        const foreign = mode === 'commit of another loader';
        const documentBoundary = mode === 'document opened between request and commit';
        const expired =
          mode === 'expired commit with Debug' || mode === 'expired commit without Debug';
        const crossing = mode.startsWith('deadline crossed during commit');
        const debug = !mode.endsWith('without Debug');
        const missingSecondReason = mode === 'same URL with missing second reason';
        const link = mode === 'standalone link' || orderOnly || missingSecondReason;
        const destination = source + (mismatch ? '/different' : '/account');
        const isDestination = (url: string) => url.split('?')[0] === destination;
        let releaseForm: (() => void) | undefined;
        let bindingArrived = false;
        let bindingBeforeForm: boolean | undefined;
        const chromeNavigationReasons: string[] = [];
        let suppressedForm = false;
        let suppressedRequest = false;
        let supersededIntent = false;
        let commitDelivered = false;
        let boundaryFrame: { id: string; loaderId?: string } | undefined;
        let crossDeadline: (() => void) | undefined;
        let mismatchObserved = false;
        let mismatchDocumentReplaced = false;
        let attached = false;
        let saved: Awaited<ReturnType<typeof loginDiagnostics>> = [];
        await workerStand(
          t,
          {
            controlNavigationDeadline: expired || crossing,
            confirmation: (result) => outcomes.push(result),
            document(cdp) {
              if (attached) return;
              attached = true;
              const observe = cdp.on.bind(cdp);
              browser.document(cdp);
              observe('Page.frameRequestedNavigation', ({ reason, url }) => {
                if (isDestination(url)) chromeNavigationReasons.push(reason);
              });
              if (bindingFirst || cancellation || mismatch)
                observe('Runtime.bindingCalled', ({ name, payload }) => {
                  if (name !== '__foliomeLoginObservation') return;
                  const observation = JSON.parse(payload);
                  const expected = cancellation || mismatch ? 'login-cancel' : 'login-navigation';
                  if (observation.type !== expected) return;
                  if (mismatch && observation.cause !== 'form-mismatch') return;
                  mismatchObserved = mismatch;
                  bindingArrived = true;
                  queueMicrotask(() => releaseForm?.());
                });
              const on = cdp.on.bind(cdp);
              const documentOpened: ((value: never) => void)[] = [];
              let collectorCommitRegistered = false;
              cdp.on = ((event: string, listener: (event: never) => void) => {
                if (documentBoundary && event === 'Page.documentOpened')
                  documentOpened.push(listener);
                if ((documentBoundary || crossing) && event === 'Page.frameNavigated') {
                  const collectorCommit = !collectorCommitRegistered;
                  collectorCommitRegistered = true;
                  return on(event, (value) => {
                    const { frame } = value;
                    if (!frame.parentId && isDestination(frame.url)) {
                      if (documentBoundary && collectorCommit) {
                        assert.ok(boundaryFrame && frame.id === boundaryFrame.id);
                        assert.notEqual(frame.loaderId, boundaryFrame.loaderId);
                        assert.ok(
                          browser.requests.some(
                            ({ loader, type, url }) =>
                              loader === frame.loaderId &&
                              type === 'Document' &&
                              isDestination(url),
                          ),
                        );
                        assert.equal(documentOpened.length, 2);
                        for (const deliver of documentOpened) deliver({ frame } as never);
                      }
                      if (crossing && !collectorCommit) {
                        assert.ok(crossDeadline);
                        crossDeadline();
                        commitDelivered = true;
                      }
                    }
                    listener(value as never);
                  });
                }
                if (event === 'Page.frameRequestedNavigation')
                  return on(event, (value) => {
                    if (!isDestination(value.url)) return listener(value as never);
                    if (cancellation && value.reason === 'scriptInitiated' && !bindingArrived) {
                      releaseForm = () => listener(value as never);
                      return;
                    }
                    if (missingSecondReason && value.reason === 'anchorClick') {
                      // Deliver only the earlier synthetic intent, at the same address.
                      supersededIntent = true;
                      return listener({ ...value, reason: 'scriptInitiated' } as never);
                    }
                    if (value.reason !== 'formSubmissionGet') return listener(value as never);
                    if (missing || mismatchWithoutForm) {
                      suppressedForm = true;
                      return;
                    }
                    const deliver = () => {
                      bindingBeforeForm = browser.bindings.some(
                        ({ type, delivery }) =>
                          type === 'login-navigation' && delivery !== undefined,
                      );
                      listener(value as never);
                      if (cdpFirst) browser.release();
                    };
                    if ((bindingFirst || mismatch) && !bindingArrived) releaseForm = deliver;
                    else deliver();
                  });
                if ((expired || foreign) && event === 'Page.frameNavigated')
                  return on(event, (value) => {
                    if (value.frame.parentId || !isDestination(value.frame.url))
                      return listener(value as never);
                    commitDelivered = true;
                    if (foreign)
                      return listener({
                        ...value,
                        frame: { ...value.frame, loaderId: 'independent-fixture-loader' },
                      } as never);
                    const now = performance.now();
                    const clock = t.mock.method(
                      performance,
                      'now',
                      () => now + navigationDeadlineMs,
                    );
                    try {
                      listener(value as never);
                    } finally {
                      clock.mock.restore();
                    }
                  });
                if (orderOnly && event === 'Network.requestWillBeSent')
                  return on(event, (value) => {
                    if (value.type !== 'Document' || !isDestination(value.request.url))
                      return listener(value as never);
                    suppressedRequest = true;
                  });
                return Reflect.apply(on, cdp, [event, listener]);
              }) as typeof cdp.on;
            },
            response({ url }) {
              if (url === `${source}/overview`) {
                const script = cancellation
                  ? 'event.preventDefault(); setTimeout(() => location.assign("/account"), 0);'
                  : mismatch
                    ? 'event.currentTarget.action = "/different";'
                    : '';
                return {
                  status: 200,
                  html: `<form method="get" action="/account">
                    <label>Password <input type="password" required></label><button>Continue</button>
                  </form><a href="/account">Open account</a>
                  ${script ? `<script>document.querySelector('form').addEventListener('submit', event => { ${script} });</script>` : ''}`,
                };
              }
              if (isDestination(url))
                return {
                  status: 200,
                  html: '<h1>Account information</h1><a href="/next">Next document</a>',
                };
              if (url === `${source}/next`)
                return { status: 200, html: '<h1>Account summary</h1>' };
            },
          },
          async (fixture) => {
            await fixture.debug(debug ? 'debug' : 'error');
            await fixture.open();
            const page = fixture.sourcePage();
            const client = await fixture.connect();
            let restoreClock: (() => void) | undefined;
            try {
              await fixture.input();
              if (debug)
                await until(
                  async () =>
                    (await loginDiagnostics(fixture.paths.data)).some(
                      ({ reason }) => reason === 'manual-accepted',
                    ),
                  'trusted input produces the accepted manual mark',
                );
              if (documentBoundary) boundaryFrame = await browser.currentFrame();
              const held =
                missing || cdpFirst
                  ? browser.hold({ binding: (type) => type === 'login-navigation' })
                  : undefined;
              if (link) await page.getByRole('link', { name: 'Open account', exact: true }).click();
              else {
                const button = page.getByRole('button', { name: 'Continue', exact: true });
                const area = await button.boundingBox();
                assert.ok(area, 'BLOCKED: form submit button is visible');
                if (crossing) {
                  // Anchor the new attempt's deadline, then cross it inside the commit listener.
                  const now = performance.now.bind(performance);
                  const start = now();
                  const deadline = start + navigationDeadlineMs;
                  let commitAt: number | undefined;
                  let commitReads = 0;
                  crossDeadline = () => {
                    commitAt = now();
                  };
                  const clock = t.mock.method(performance, 'now', () => {
                    if (commitAt === undefined) return start;
                    if (commitReads++ === 0) return deadline - 0.1;
                    return commitReads === 2 ? deadline : deadline + (now() - commitAt);
                  });
                  restoreClock = () => clock.mock.restore();
                }
                await page.mouse.click(area.x + area.width / 2, area.y + area.height / 2);
              }
              if (expired) {
                await fixture.ownerPage
                  .getByText('Страница источника не загрузилась в срок.')
                  .waitFor();
                assert.ok(commitDelivered, 'the expired commit reached the installed listener');
                refused(await client.call('snapshot'), 'session-unavailable');
                assert.deepEqual(outcomes, []);
                assert.equal(fixture.launches.length, 0);
                await fixture.close();
                saved = await loginDiagnostics(fixture.paths.data);
                return;
              }
              await page.getByRole('heading', { name: 'Account information' }).waitFor();
              if (crossing) {
                assert.ok(commitDelivered, 'the installed listener saw the deadline crossing');
                assert.ok(fixture.expireNavigation);
                await fixture.expireNavigation();
                restoreClock?.();
                restoreClock = undefined;
              }
              if (foreign) assert.ok(commitDelivered, 'a different loader was delivered at commit');
              if (missingSecondReason)
                assert.ok(supersededIntent, 'only the prior intent was delivered');
              if (mismatch) {
                assert.ok(mismatchObserved, 'the isolated observer reported an actual mismatch');
                assert.equal(suppressedForm, mismatchWithoutForm);
              }
              if (cancellation || link)
                assert.deepEqual(
                  chromeNavigationReasons,
                  [cancellation ? 'scriptInitiated' : 'anchorClick'],
                  'BLOCKED: Chrome distinguished the scripted navigation and the link',
                );
              if (missing) {
                assert.ok(held);
                await bounded(held, 'native handoff observation withheld');
                assert.ok(suppressedForm, 'BLOCKED: CDP form notification withheld');
              }
              if (orderOnly) assert.ok(suppressedRequest, 'BLOCKED: Document request withheld');
              if (bindingFirst || cdpFirst) {
                assert.equal(bindingBeforeForm, bindingFirst, 'BLOCKED: native delivery order');
                assert.ok(
                  browser.bindings.some(
                    ({ type, delivery }) => type === 'login-navigation' && delivery !== undefined,
                  ),
                  'BLOCKED: native handoff delivered',
                );
              }
              const commit = browser.commits.find(({ url }) => isDestination(url));
              assert.ok(commit, 'BLOCKED: destination committed');
              const request = browser.requests.find(
                ({ loader, type, url }) =>
                  loader === commit.loader && type === 'Document' && isDestination(url),
              );
              assert.ok(
                request?.method === 'GET' && request.order < commit.order,
                'BLOCKED: actual Document GET precedes its commit',
              );
              if (stale) {
                await until(
                  async () =>
                    (await loginDiagnostics(fixture.paths.data)).some(
                      ({ reason }) => reason === 'transfer-applied',
                    ),
                  'native transfer before changing documents',
                );
                await page.getByRole('link', { name: 'Next document', exact: true }).click();
                await page.getByRole('heading', { name: 'Account summary' }).waitFor();
              }
              refused(await client.call('snapshot'), 'session-unavailable');
              assert.equal(fixture.launches.length, 0);
              if (mode === 'different form destination') {
                let confirmationFinished = false;
                const confirm = fixture.confirm().finally(() => {
                  confirmationFinished = true;
                });
                void confirm.catch(() => {});
                await until(
                  async () =>
                    confirmationFinished ||
                    (await loginDiagnostics(fixture.paths.data)).some(
                      ({ reason }) => reason === 'confirmation-waiting',
                    ),
                  'owner confirmation is waiting or has completed',
                );
                if (!confirmationFinished && outcomes.length === 0) {
                  await page.getByRole('link', { name: 'Next document', exact: true }).click();
                  await page.getByRole('heading', { name: 'Account summary' }).waitFor();
                  mismatchDocumentReplaced = true;
                }
                await confirm;
              } else await fixture.confirm();
              if (match === 'matched' && !stale && !crossing) {
                assert.deepEqual(outcomes, ['confirmed'], 'BLOCKED: ordinary native GET succeeds');
                await until(() => fixture.launches.length === 1, 'one worker after confirmation');
                content(await client.call('current_task'), 'accepted preparation task');
              } else {
                assert.deepEqual(
                  outcomes,
                  [mismatchDocumentReplaced ? 'waiting-navigation' : 'manual-not-current'],
                  'BLOCKED: ordinary refusal',
                );
                await fixture.ownerPage
                  .getByText('Завершите вход в окне источника и продолжите.')
                  .waitFor();
                refused(await client.call('snapshot'), 'session-unavailable');
                assert.equal(fixture.launches.length, 0);
              }
              await fixture.close();
              saved = await loginDiagnostics(fixture.paths.data);
            } finally {
              restoreClock?.();
              browser.release();
            }
          },
        );

        if (expired) {
          const realCommit = browser.commits.find(({ url }) => isDestination(url));
          assert.ok(realCommit, 'Chrome delivered the destination commit');
          assert.ok(
            browser.requests.some(
              ({ url, method, loader, type, order }) =>
                isDestination(url) &&
                method === 'GET' &&
                loader === realCommit.loader &&
                type === 'Document' &&
                order < realCommit.order,
            ),
          );
          if (debug) {
            const [, request, , commit] = findInOrder(saved, [
              { reason: 'manual-accepted' },
              { reason: 'document-request', requestClass: 'document-get' },
              { reason: 'form-matched' },
              { reason: 'document-commit', matchResult: 'stale' },
              { reason: 'attempt-expired', decision: 'before-commit' },
            ]);
            assert.equal(commit.requestRef, request.requestRef);
            assert.ok(saved.every(({ reason }) => reason !== 'transfer-applied'));
          }
          return;
        }

        if (crossing) {
          if (debug) {
            findInOrder(saved, [
              { reason: 'form-matched' },
              { reason: 'document-commit', matchResult: 'matched' },
              { reason: 'attempt-expired', decision: 'after-commit' },
              { reason: 'confirmation-result' },
            ]);
            assert.ok(saved.every(({ reason }) => reason !== 'transfer-applied'));
          } else assert.deepEqual(saved, []);
          return;
        }

        const [manual, commit] = findInOrder(saved, [
          { reason: 'manual-accepted' },
          { reason: 'document-commit' },
          { reason: 'confirmation-result' },
        ]);
        assert.notEqual(commit.document, manual.document, 'saved destination commit');
        if (mismatchDocumentReplaced) {
          const [, , replacement] = findInOrder(saved, [
            {
              reason: 'document-commit',
              document: commit.document,
              matchResult: 'incomplete-observation',
            },
            { reason: 'confirmation-waiting', document: commit.document },
            { reason: 'document-commit' },
          ]);
          assert.ok(replacement.document, 'saved replacement commit has a document');
          assert.notEqual(replacement.document, commit.document, 'saved replacement is distinct');
        }
        const requests = saved.filter(
          ({ reason, sequence }) =>
            reason === 'document-request' &&
            sequence > manual.sequence &&
            sequence < commit.sequence,
        );
        assert.equal(requests.length, orderOnly ? 0 : 1, 'saved request delivery');
        const [request] = requests;
        assert.equal(commit.navigationCause, 'unknown');
        assert.equal(commit.matchResult, match);
        if (request) {
          assert.equal(request.navigationCause, 'unknown');
          assert.equal(request.requestClass, 'document-get');
          assert.ok(typeof request.requestRef === 'number' && request.requestRef > 0);
          assert.equal(
            commit.requestRef,
            foreign || documentBoundary ? 'unknown' : request.requestRef,
          );
        } else assert.equal(commit.requestRef, 'unknown');

        if (documentBoundary) {
          const trace = verifySavedLoginTrace(saved);
          findInOrder(trace, [
            { reason: 'document-request', requestClass: 'document-get' },
            { reason: 'document-opened' },
            { reason: 'attempt-reset', decision: 'document-replaced' },
            { reason: 'document-commit', requestRef: 'unknown' },
          ]);
          assert.ok(trace.every(({ reason }) => reason !== 'transfer-applied'));
        }

        const intents = saved.filter(
          ({ reason, sequence }) =>
            reason === 'navigation-requested' &&
            sequence > manual.sequence &&
            sequence < commit.sequence,
        );
        assert.deepEqual(
          intents.map(({ navigationCause }) => navigationCause),
          intent ? [intent] : [],
        );
        if (cancellation || mode === 'standalone link')
          assert.ok(
            saved.some(
              ({ reason, sequence }) =>
                reason === 'navigation-without-candidate' &&
                sequence > manual.sequence &&
                sequence < commit.sequence,
            ),
            'saved navigation without a candidate',
          );
        if (cancellation)
          findInOrder(saved, [
            { reason: 'native-get' },
            { reason: 'attempt-reset', decision: 'form-cancelled' },
            { reason: 'navigation-requested', navigationCause: 'script' },
            { reason: 'document-request' },
          ]);
        if (stale)
          findInOrder(saved, [
            { reason: 'transfer-applied' },
            { reason: 'transfer-cleared', matchResult: 'stale' },
          ]);

        const attempts = saved.filter(({ reason }) => reason === 'native-get');
        if (missing) assert.equal(attempts.length, 0);
        if (registration) {
          const [first] = attempts;
          assert.ok(first?.attempt);
          assert.equal(first.document, manual.document);
          assert.equal(manual.manualSource, 'input');
          assert.equal(first.nativeGetRegistration, registration);
          const later = saved.filter(
            (row) => row.attempt === first.attempt && row.sequence > first.sequence,
          );
          for (const row of later)
            if (row.nativeGetRegistration !== undefined)
              assert.equal(row.nativeGetRegistration, registration);
          if (mismatch) {
            findInOrder(saved, [
              {
                reason: 'native-get',
                attempt: first.attempt,
                nativeGetRegistration: 'login-cancel',
              },
              {
                reason: 'attempt-refused',
                attempt: first.attempt,
                decision: 'form-mismatch',
                matchResult: 'request-mismatch',
              },
              { reason: 'document-request', requestClass: 'document-get' },
              { reason: 'document-commit', matchResult: 'incomplete-observation' },
            ]);
          } else assert.equal(attempts.length, 1);
          if (bindingFirst) {
            // Replay records whose first registration category was lost.
            const recovered = saved.map((row) =>
              row.attempt === first.attempt && row.nativeGetRegistration !== undefined
                ? { ...row, nativeGetRegistration: 'unknown' as const }
                : row,
            );
            const trace = verifySavedLoginTrace(recovered);
            assert.equal(
              trace.find(({ reason }) => reason === 'native-get')?.nativeGetRegistration,
              'unknown',
            );
            const laterIntent = trace.find(
              ({ reason, attempt }) =>
                reason === 'navigation-requested' && attempt === first.attempt,
            );
            assert.equal(laterIntent?.nativeGetRegistration, 'unknown');
            assert.throws(
              () =>
                verifySavedLoginTrace(
                  recovered.map((row) =>
                    row.sequence === laterIntent?.sequence
                      ? { ...row, nativeGetRegistration: 'cdp-form' }
                      : row,
                  ),
                ),
              /native GET registration/,
            );
          }
        }
      });
  },
);

type NativeCase =
  | 'GET'
  | 'POST'
  | 'link'
  | 'mismatch'
  | 'cancel'
  | 'HTTP 503'
  | 'before commit deadline'
  | 'after commit deadline'
  | 'after request'
  | 'after commit'
  | 'late target'
  | 'manual before cut'
  | 'replaced target'
  | 'next form';

async function nativeDiagnostics(t: TestContext, mode: NativeCase) {
  const browser = watchLoginDelivery();
  const start = `${loginOrigin}/login`;
  const finish = `${loginOrigin}/finish`;
  const account = `${source}/account`;
  const isAccount = (url: string) => url.split('?')[0] === account;
  const heldMode = [
    'after request',
    'after commit',
    'after commit deadline',
    'manual before cut',
  ].includes(mode);
  const targetMode = mode === 'late target' || mode === 'replaced target';
  const outcomes: unknown[] = [];
  let posts = 0;
  let saved: Awaited<ReturnType<typeof loginDiagnostics>> = [];
  await workerStand(
    t,
    {
      document(cdp) {
        browser.document(cdp);
        if (mode === 'after request')
          cdp.on('Network.requestWillBeSent', (event) => {
            if (event.type === 'Document' && event.request.url === finish)
              queueMicrotask(() => browser.release());
          });
      },
      confirmation: (result) => outcomes.push(result),
      controlNavigationDeadline: mode.endsWith(' deadline'),
      response({ url, method }) {
        if (url === `${source}/overview`) return { status: 302, location: start };
        if (url === start) {
          const action = mode === 'GET' ? account : finish;
          const script =
            mode === 'cancel'
              ? 'event.preventDefault()'
              : mode === 'mismatch'
                ? `event.currentTarget.action = ${JSON.stringify(`${loginOrigin}/different`)}`
                : '';
          return {
            status: 200,
            html: `<form method="${mode === 'GET' ? 'GET' : 'POST'}" action="${action}">
            <label>Password <input type="password" required></label><button>Continue</button>
          </form><a href="${account}">Open account information</a>${script ? `<script>document.querySelector('form').addEventListener('submit', event => { ${script} });</script>` : ''}`,
          };
        }
        if (url === finish && method === 'POST') {
          posts++;
          if (mode === 'HTTP 503') return { status: 503 };
          if (mode === 'before commit deadline' || (mode === 'next form' && posts === 1))
            return { stall: true };
          return { status: 303, location: account };
        }
        if (url === `${loginOrigin}/different`) return { status: 303, location: account };
        if (isAccount(url))
          return {
            status: 200,
            html:
              '<h1>Account information</h1><a href="/next">Next document</a>' +
              (mode === 'manual before cut'
                ? '<label>Verification name <input autocomplete="username"></label>'
                : ''),
          };
        if (url === `${source}/next`) return { status: 200, html: '<h1>Account summary</h1>' };
      },
    },
    async (fixture) => {
      await fixture.debug();
      await fixture.open();
      const page = fixture.sourcePage();
      const client = await fixture.connect();
      assert.ok(page.url() === start, 'BLOCKED: agreed login page reached');
      const submit = page.getByRole('button', { name: 'Continue', exact: true });
      const area = await submit.boundingBox();
      assert.ok(area, 'BLOCKED: native form submit button is visible');
      const click = () => page.mouse.click(area.x + area.width / 2, area.y + area.height / 2);
      await fixture.input();
      let hold: Promise<void> | undefined;
      if (heldMode)
        hold = browser.hold({
          binding: (type) => type === 'login-submit' || type === 'login-navigation',
        });
      if (targetMode) hold = browser.hold({ contextOrigin: source });
      try {
        if (mode === 'link')
          await page.getByRole('link', { name: 'Open account information' }).click();
        else await click();
        if (mode === 'cancel') {
          await until(
            () =>
              browser.bindings.some(
                ({ type, delivery }) => type === 'login-submit' && delivery !== undefined,
              ),
            'observer received the cancelled form event',
          );
          assert.equal(browser.requests.filter(({ url }) => url === finish).length, 0);
          await page.getByRole('link', { name: 'Open account information' }).click();
        }
        if (mode === 'next form' || mode === 'before commit deadline') {
          await until(
            () => browser.requests.some(({ url }) => url === finish),
            'the first form request reached Chrome',
          );
          assert.equal(
            browser.commits.some(({ url }) => url === account),
            false,
          );
          if (mode === 'next form') await click();
        }
        if (mode === 'before commit deadline') {
          await fixture.confirm();
          assert.deepEqual(outcomes, ['waiting-navigation']);
          assert.ok(fixture.expireNavigation);
          await fixture.expireNavigation();
          await fixture.ownerPage.getByText('Страница источника не загрузилась в срок.').waitFor();
          assert.equal(
            browser.commits.some(({ url }) => url === account),
            false,
          );
          t.diagnostic('checkpoint=before-commit-timeout-without-commit');
        } else if (mode === 'HTTP 503') {
          await fixture.ownerPage.getByText('source-http-error', { exact: true }).waitFor();
          assert.ok(
            browser.responses.some(({ status }) => status === 503),
            'BLOCKED: Chrome received the 503',
          );
        } else {
          await page.getByRole('heading', { name: 'Account information' }).waitFor();
          const commit = browser.commits.find(({ url }) => isAccount(url));
          assert.ok(commit, 'BLOCKED: returned document committed');
          const formRequests = browser.requests.filter(({ url }) => url === finish);
          if (mode === 'GET')
            assert.ok(
              browser.requests.some(
                ({ url, method, loader }) =>
                  isAccount(url) && method === 'GET' && loader === commit.loader,
              ),
            );
          if (mode === 'POST') {
            const first = formRequests[0];
            const redirect = browser.requests.find(
              ({ redirect, id, url }) => redirect === 303 && id === first?.id && url === account,
            );
            assert.ok(
              first?.method === 'POST' &&
                redirect?.method === 'GET' &&
                redirect.loader === commit.loader &&
                first.order < redirect.order &&
                redirect.order < commit.order,
              'BLOCKED: native POST, redirect and commit are distinct events on one loader',
            );
          }
          if (mode === 'next form')
            assert.ok(
              formRequests.length === 2 &&
                formRequests[0].id !== formRequests[1].id &&
                formRequests[1].loader === commit.loader,
              'BLOCKED: second form owns the commit',
            );
          if (hold)
            await bounded(
              hold,
              'collector received a notification eligible for fixture delivery hold',
            );
          if (heldMode) {
            const submit = browser.bindings.find(({ type }) => type === 'login-submit');
            assert.ok(
              submit && formRequests[0],
              'BLOCKED: form evidence and its request were observed',
            );
            if (mode === 'after request')
              assert.ok(
                (submit.delivery ?? 0) > formRequests[0].order &&
                  (submit.delivery ?? Infinity) < commit.order,
                'BLOCKED: form evidence delivered between request and commit',
              );
            else
              assert.equal(
                submit.delivery,
                undefined,
                'BLOCKED: form evidence remains held at commit',
              );
            if (mode === 'after commit') {
              browser.release();
              assert.ok(
                (submit.delivery ?? 0) > commit.order,
                'BLOCKED: form evidence delivered after commit',
              );
            }
          }
          if (mode !== 'after commit deadline')
            refused(await client.call('snapshot'), 'session-unavailable');
          assert.equal(fixture.launches.length, 0);
          if (targetMode || mode === 'after commit deadline' || mode === 'manual before cut') {
            const confirm = fixture.confirm(
              mode === 'after commit deadline' ? navigationDeadlineMs + 6_000 : undefined,
            );
            void confirm.catch(() => {});
            if (mode !== 'after commit deadline') {
              await until(
                async () =>
                  (await loginDiagnostics(fixture.paths.data)).some(
                    ({ reason }) => reason === 'confirmation-waiting',
                  ),
                'owner confirmation reached the waiting collector',
              );
              assert.deepEqual(outcomes, []);
              if (mode === 'replaced target') {
                await page.getByRole('link', { name: 'Next document' }).click();
                await page.getByRole('heading', { name: 'Account summary' }).waitFor();
              } else if (mode === 'manual before cut') {
                await page
                  .getByLabel('Verification name', { exact: true })
                  .fill('fixture-operator');
                await until(async () => {
                  const trace = await loginDiagnostics(fixture.paths.data);
                  const waiting = trace.find(({ reason }) => reason === 'confirmation-waiting');
                  return (
                    waiting !== undefined &&
                    trace.some(
                      ({ reason, sequence, document }) =>
                        reason === 'manual-accepted' &&
                        sequence > waiting.sequence &&
                        document === waiting.document,
                    )
                  );
                }, 'ordinary manual evidence reaches the target before the confirmation cut');
                browser.release();
              } else browser.release();
            }
            if (mode === 'after commit deadline') {
              await until(
                async () =>
                  (await loginDiagnostics(fixture.paths.data)).some(
                    ({ reason }) => reason === 'form-evidence-missing',
                  ),
                'committed navigation awaits form evidence',
              );
              await until(
                async () =>
                  (await loginDiagnostics(fixture.paths.data)).some(
                    ({ reason }) => reason === 'confirmation-waiting',
                  ),
                'owner confirmation reached the waiting collector',
              );
              assert.ok(fixture.expireNavigation);
              await fixture.expireNavigation();
            }
            await confirm;
          } else {
            if (mode === 'POST') {
              await page.getByRole('link', { name: 'Next document' }).click();
              await page.getByRole('heading', { name: 'Account summary' }).waitFor();
              const replacement = browser.commits.find(({ url }) => url === `${source}/next`);
              assert.ok(
                replacement && replacement.loader !== commit.loader,
                'BLOCKED: a new loader replaces the returned document',
              );
            }
            await fixture.confirm();
          }
          if (
            [
              'GET',
              'after request',
              'after commit',
              'late target',
              'manual before cut',
              'next form',
            ].includes(mode)
          ) {
            assert.deepEqual(outcomes, ['confirmed']);
            await until(
              () => fixture.launches.length === 1,
              'one worker after the ordinary confirmation',
            );
            content(await client.call('current_task'), 'current task after confirmation');
          } else {
            assert.deepEqual(outcomes, [
              targetMode || mode === 'after commit deadline'
                ? 'waiting-navigation'
                : 'manual-not-current',
            ]);
            await fixture.ownerPage
              .getByText('Завершите вход в окне источника и продолжите.')
              .waitFor();
            assert.equal(fixture.launches.length, 0);
          }
        }
        if (outcomes[0] !== 'confirmed') {
          refused(await client.call('snapshot'), 'session-unavailable');
          assert.equal(fixture.launches.length, 0);
        }
        t.diagnostic('checkpoint=ordinary-native-product-outcome');
        await fixture.close();
        saved = await loginDiagnostics(fixture.paths.data);
      } finally {
        browser.release();
      }
    },
  );
  return { saved, browser };
}

test(
  'traces native form matching across a document redirect and its terminal outcomes',
  { timeout: 240_000 },
  async (t) => {
    for (const [mode, expected] of [
      [
        'GET',
        [
          { reason: 'native-get' },
          { reason: 'document-request' },
          { reason: 'form-matched' },
          { reason: 'document-commit' },
          { reason: 'transfer-applied' },
        ],
      ],
      [
        'POST',
        [
          { reason: 'native-post' },
          { reason: 'document-request' },
          { reason: 'document-redirect', decision: 'http-3xx' },
          { reason: 'document-commit' },
          { reason: 'transfer-applied' },
          { reason: 'navigation-requested' },
          { reason: 'transfer-cleared', direct: 'none', transfer: 'lost' },
          { reason: 'document-commit', direct: 'none', transfer: 'none' },
        ],
      ],
      ['link', [{ reason: 'navigation-without-candidate' }, { reason: 'document-commit' }]],
      [
        'mismatch',
        [{ reason: 'native-post' }, { reason: 'attempt-refused', decision: 'form-mismatch' }],
      ],
      [
        'cancel',
        [
          { reason: 'native-post' },
          { reason: 'attempt-reset', decision: 'form-cancelled' },
          { reason: 'navigation-without-candidate' },
        ],
      ],
      [
        'HTTP 503',
        [{ reason: 'native-post' }, { reason: 'attempt-refused', decision: 'http-error' }],
      ],
      [
        'before commit deadline',
        [
          { reason: 'native-post' },
          { reason: 'document-request' },
          { reason: 'confirmation-result', decision: 'waiting-navigation' },
          { reason: 'attempt-expired', decision: 'before-commit' },
        ],
      ],
      [
        'after commit deadline',
        [
          { reason: 'native-post' },
          { reason: 'document-commit' },
          { reason: 'form-evidence-missing' },
          { reason: 'attempt-expired', decision: 'after-commit' },
          { reason: 'confirmation-result', decision: 'waiting-navigation' },
        ],
      ],
    ] as const)
      await t.test(mode, { timeout: 55_000 }, async (t) => {
        const { saved, browser } = await nativeDiagnostics(t, mode);
        const rows = findInOrder(saved, expected);
        const attempt = rows[0].attempt;
        if (mode !== 'link') assert.ok(attempt);
        for (const row of rows.filter(({ reason }) =>
          [
            'document-request',
            'document-redirect',
            'form-matched',
            'transfer-applied',
            'attempt-refused',
            'attempt-expired',
          ].includes(reason),
        ))
          assert.equal(row.attempt, attempt);
        if (mode === 'POST') {
          const applied = rows.find(({ reason }) => reason === 'transfer-applied')!;
          const cleared = rows.find(({ reason }) => reason === 'transfer-cleared')!;
          const replacement = rows.at(-1)!;
          assert.equal(cleared.document, applied.document);
          assert.equal(replacement.document, applied.document! + 1);
          const [first] = browser.requests.filter(
            ({ method, url }) => method === 'POST' && url === `${loginOrigin}/finish`,
          );
          const starts = browser.starts.filter(({ loader }) => loader === first?.loader);
          assert.ok(starts.length > 0, 'BLOCKED: Chrome reported the native navigation start');
          assert.equal(
            saved.filter(
              ({ reason, attempt: id }) => reason === 'navigation-start' && id === attempt,
            ).length,
            starts.length,
          );
          assert.equal(
            saved.filter(
              ({ reason, attempt: id }) => reason === 'document-commit' && id === attempt,
            ).length,
            1,
          );
        }
        if (mode === 'link')
          assert.ok(
            saved.every(({ reason }) => reason !== 'native-post' && reason !== 'native-get'),
          );
      });
  },
);

test(
  'traces delayed evidence and context readiness without joining different attempts',
  { timeout: 240_000 },
  async (t) => {
    for (const [mode, expected] of [
      [
        'after request',
        [
          'native-post',
          'document-request',
          'form-evidence-late',
          'form-matched',
          'document-commit',
          'transfer-applied',
        ],
      ],
      [
        'after commit',
        [
          'native-post',
          'document-request',
          'document-commit',
          'form-evidence-late',
          'form-matched',
          'transfer-applied',
        ],
      ],
      [
        'late target',
        [
          'native-post',
          'document-commit',
          'target-context-waiting',
          'confirmation-waiting',
          'observer-ready',
          'transfer-applied',
          'confirmation-slice',
          'confirmation-inputs',
          'confirmation-result',
        ],
      ],
      [
        'manual before cut',
        [
          'native-post',
          'document-commit',
          'confirmation-waiting',
          'manual-accepted',
          'form-evidence-late',
          'transfer-applied',
          'confirmation-slice',
          'confirmation-inputs',
          'confirmation-result',
        ],
      ],
      [
        'replaced target',
        [
          'native-post',
          'document-commit',
          'target-context-waiting',
          'confirmation-waiting',
          'attempt-reset',
          'confirmation-unavailable',
          'confirmation-inputs',
          'confirmation-result',
        ],
      ],
      [
        'next form',
        [
          'native-post',
          'document-request',
          'attempt-reset',
          'native-post',
          'document-request',
          'document-commit',
          'transfer-applied',
        ],
      ],
      [
        'after commit deadline',
        [
          'native-post',
          'document-commit',
          'form-evidence-missing',
          'confirmation-waiting',
          'attempt-expired',
          'confirmation-unavailable',
          'confirmation-inputs',
          'confirmation-result',
        ],
      ],
    ] as const)
      await t.test(mode, { timeout: 55_000 }, async (t) => {
        const { saved } = await nativeDiagnostics(t, mode);
        const rows = findInOrder(
          saved,
          expected.map((reason) => ({ reason })),
        );
        const first = rows[0];
        assert.ok(first.attempt && first.document);
        const attempts = rows.filter(({ reason }) => reason === 'native-post');
        if (mode === 'next form') {
          const [, second] = attempts;
          assert.equal(first.document, second.document);
          assert.equal(second.attempt, first.attempt + 1);
          assert.equal(
            rows.find(({ reason }) => reason === 'attempt-reset')?.attempt,
            first.attempt,
          );
          assert.equal(rows.at(-1)?.attempt, second.attempt);
        } else {
          assert.ok(
            rows.every(({ attempt }) => attempt === undefined || attempt === first.attempt),
          );
          if (mode === 'replaced target' || mode === 'after commit deadline') {
            const inputs = rows.find(({ reason }) => reason === 'confirmation-inputs')!;
            assert.deepEqual(
              [inputs.activeLogin, inputs.directCurrent, inputs.transferCurrent],
              ['unavailable', 'unavailable', 'unavailable'],
            );
            assert.ok(saved.every(({ reason }) => reason !== 'confirmation-slice'));
          }
          if (mode === 'manual before cut') {
            assert.equal(
              rows.find(({ reason }) => reason === 'confirmation-inputs')?.directCurrent,
              'yes',
            );
            assert.ok(saved.every(({ reason }) => reason !== 'manual-after-slice'));
          }
          if (mode === 'replaced target') {
            assert.equal(rows.at(-1)?.decision, 'waiting-navigation');
            assert.equal(
              rows.find(({ reason }) => reason === 'attempt-reset')?.decision,
              'navigation-replaced',
            );
            assert.ok(saved.every(({ reason }) => reason !== 'transfer-applied'));
          }
        }
      });
  },
);
