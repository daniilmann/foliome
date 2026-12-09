const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const { DatabaseSync }: typeof import('node:sqlite') = require('node:sqlite');
const {
  content,
  loginOrigin,
  rawMarker,
  reads,
  refused,
  savedSnapshot,
  savedSnapshots,
  source,
  until,
  workerStand,
}: typeof import('./support/worker-preparation.ts') = require('./support/worker-preparation.ts');

const loginText = 'Sign-in waiting room';
const cabinetText = 'Cabinet overview is ready';

test(
  'сохраняет подготовку на отдельном origin входа и после ручного ввода выдаёт исполнителю снимок только исходного кабинета',
  { timeout: 35_000 },
  async (t) => {
    let submittedValue = '';
    await workerStand(
      t,
      {
        response(request) {
          if (request.url === `${source}/overview`)
            return { status: 302, location: `${loginOrigin}/login` };
          if (request.url === `${loginOrigin}/login`)
            return {
              status: 200,
              html: `<title>${loginText}</title><p>${loginText}</p>
                <form method="post" action="/finish"><label>Password <input type="password" name="password" required></label><button>Continue</button></form>`,
            };
          if (request.url === `${loginOrigin}/finish` && request.method === 'POST') {
            const postData = (request as { postData?: string }).postData;
            submittedValue = new URLSearchParams(postData).get('password') ?? '';
            return { status: 303, location: `${source}/account` };
          }
          if (request.url === `${source}/account`)
            return {
              status: 200,
              html: `<h1>${cabinetText}</h1><p>${submittedValue.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)}</p>`,
            };
        },
      },
      async (fixture) => {
        await fixture.open();
        const page = fixture.sourcePage();
        assert.equal(page.url(), `${loginOrigin}/login`);
        const client = await fixture.connect();
        const closed = async () => {
          refused(await client.call('snapshot'), 'session-unavailable');
          refused(
            await client.call('readText', { snapshotNumber: 1, nodeNumber: 1 }),
            'session-unavailable',
          );
          assert.equal(fixture.launches.length, 0);
          assert.deepEqual(fixture.events, []);
          assert.deepEqual(reads(fixture.paths.database), []);
          assert.deepEqual(savedSnapshots(fixture.paths.database), []);
        };
        await fixture.confirm();
        await fixture.ownerPage
          .getByText('Завершите вход в окне источника и продолжите.', { exact: true })
          .waitFor();
        await closed();
        await fixture.input();
        await fixture.confirm();
        await fixture.ownerPage
          .getByText('Завершите вход в окне источника и продолжите.', { exact: true })
          .waitFor();
        await closed();
        await Promise.all([
          page.waitForURL(`${source}/account`),
          page.getByRole('button', { name: 'Continue', exact: true }).click(),
        ]);
        assert.ok(
          fixture.requests.some(
            (request) =>
              request.method === 'POST' &&
              request.url === `${loginOrigin}/finish` &&
              request.accepted,
          ),
        );
        assert.ok(submittedValue === rawMarker, 'synthetic input reached the form POST');
        assert.ok((await page.locator('body').innerText()) === `${cabinetText}\n\n${rawMarker}`);
        await closed();
        await fixture.confirm();
        await until(() => fixture.launches.length === 1, 'launch after current returned document');
        const reply = await client.call('snapshot');
        const text = content(reply, 'snapshot after confirmation')[0]?.text;
        assert.ok(text);
        const published = JSON.parse(text) as { page: { host: string; path: string } };
        assert.equal(published.page.host, new URL(source).host);
        assert.equal(published.page.path, '/account');
        assert.ok(text.includes(cabinetText));
        assert.ok(text.includes('[секрет]'));
        savedSnapshot(fixture.paths.database, text);
        const persisted = savedSnapshots(fixture.paths.database);
        assert.equal(persisted.length, 1);
        using db = new DatabaseSync(fixture.paths.database, { readOnly: true });
        const protocol = [
          'action_verdicts',
          'action_outcomes',
          'action_browser_events',
          'action_snapshot_deviations',
          'channel_denials',
          'action_log_events',
        ].flatMap((table) => db.prepare(`SELECT * FROM ${table}`).all());
        for (const marker of [new URL(loginOrigin).host, loginText, rawMarker]) {
          assert.ok(
            !JSON.stringify(protocol).includes(marker),
            'protocol contains protected marker',
          );
          assert.ok(
            !JSON.stringify(persisted).includes(marker),
            'stored snapshot contains protected marker',
          );
          assert.ok(!text.includes(marker), 'snapshot contains protected marker');
        }
      },
    );
  },
);
