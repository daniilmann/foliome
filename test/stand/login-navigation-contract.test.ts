import type { CDPSession } from 'playwright-core';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const {
  setTimeout: sleep,
}: typeof import('node:timers/promises') = require('node:timers/promises');
const { content, loginOrigin, noRaw, refused, signal, source, until, workerStand } =
  require('./support/worker-preparation.ts') as typeof import('./support/worker-preparation.ts');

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
      const deliveryHeld = signal<void>();
      const queued: (() => void)[] = [];
      let held = false;
      let posts = 0;
      const release = () => {
        held = false;
        for (const deliver of queued.splice(0)) deliver();
      };
      await workerStand(
        t,
        {
          document(cdp) {
            if (!delayContext && !delayEvidence) return;
            const on = cdp.on.bind(cdp);
            let heldContext: number | undefined;
            cdp.on = ((event: string, listener: (value: never) => void) => {
              if (event === 'Runtime.executionContextCreated')
                return on(event, (value) => {
                  const { context } = value;
                  if (
                    held &&
                    delayContext &&
                    heldContext === undefined &&
                    context.origin === source &&
                    context.name === 'foliome-dom-collector'
                  ) {
                    heldContext = context.id;
                    queued.push(() => listener(value as never));
                    deliveryHeld.resolve();
                  } else listener(value as never);
                });
              if (event === 'Runtime.bindingCalled')
                return on(event, (value) => {
                  const facts: { type?: string } = JSON.parse(value.payload);
                  if (
                    held &&
                    (value.executionContextId === heldContext ||
                      (delayEvidence &&
                        ['login-submit', 'login-navigation'].includes(facts.type ?? '')))
                  ) {
                    queued.push(() => listener(value as never));
                    deliveryHeld.resolve();
                  } else listener(value as never);
                });
              return Reflect.apply(on, cdp, [event, listener]);
            }) as CDPSession['on'];
          },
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
          held = delayContext || delayEvidence;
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
            if (held) {
              await deliveryHeld.promise;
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
              else release();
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
            release();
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
