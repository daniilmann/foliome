const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const { content, loginOrigin, noRaw, refused, source, until, workerStand } =
  require('./support/worker-preparation.ts') as typeof import('./support/worker-preparation.ts');

for (const action of ['click', 'enter', 'blur', 'input', 'script'] as const) {
  test(
    `binds ${action} to the browser's main login document and redirect`,
    { timeout: 35_000 },
    async (t) => {
      await workerStand(
        t,
        {
          response(request) {
            if (request.url === `${source}/overview`)
              return { status: 302, location: `${loginOrigin}/login` };
            if (request.url === `${loginOrigin}/login`)
              return {
                status: 200,
                html: `<form method="post" action="/finish">
                <label>Password <input type="password" name="password" required></label>
                ${action === 'click' ? '<button>Continue</button>' : ''}
              </form>
              ${
                action === 'blur'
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
            if (request.url === `${loginOrigin}/finish` && request.method === 'POST')
              return { status: 303, location: `${source}/account` };
            if (request.url === `${source}/account`)
              return { status: 200, html: '<h1 id="overview">Overview heading</h1>' };
          },
        },
        async (fixture) => {
          await fixture.open();
          const page = fixture.sourcePage();
          const returned = page.waitForURL(`${source}/account`);
          void returned.catch(() => {});
          await fixture.input();
          if (action === 'click') await page.getByRole('button', { name: 'Continue' }).click();
          if (action === 'enter') await page.getByLabel('Password').press('Enter');
          if (action === 'blur') await page.getByRole('link').click();
          if (action === 'script') await page.evaluate(() => document.forms[0].requestSubmit());
          await returned;
          assert.ok(
            fixture.requests.some(
              (request) =>
                request.url === `${loginOrigin}/finish` &&
                request.method === 'POST' &&
                request.accepted,
            ),
          );
          t.diagnostic('checkpoint=main-form-post-and-approved-return');
          const client = await fixture.connect();
          refused(await client.call('snapshot'), 'session-unavailable');
          await fixture.confirm();
          if (action === 'script') {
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
            assert.match(content(reply, 'snapshot after login')[0].text ?? '', /Overview heading/);
            noRaw(reply);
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
