const assert = require('node:assert/strict');
const test = require('node:test');
const {
  executorStand,
  finishSyntheticLogin,
  ownerOrigin,
  privateMarker,
  waitUntil,
} = require('./support/executor-start.ts');

function unavailable(response: any) {
  assert.equal(response.result?.isError, true);
  assert.equal(response.result?.content?.[0]?.text, 'session-unavailable');
}

async function submitOwnerConfirmation(ownerPage: import('playwright-core').Page) {
  const [response] = await Promise.all([
    ownerPage.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url() === `${ownerOrigin}/preparation/login-complete`,
      { timeout: 10_000 },
    ),
    ownerPage
      .locator('form')
      .getByRole('button', { name: 'Вход завершён, продолжить', exact: true })
      .click({ timeout: 10_000 }),
  ]);
  assert.equal(response.status(), 200);
  const request = response.request();
  assert.equal((await request.allHeaders()).origin, ownerOrigin);
  assert.equal(request.frame(), ownerPage.mainFrame());
}

async function confirmOwner(kernel: any, calls: any[]) {
  await finishSyntheticLogin(kernel.sourcePage());
  const ownerPage = kernel.ownerPage();
  await ownerPage.goto(`${ownerOrigin}/`);
  assert.equal(calls.length, 0, 'executor must not start before the owner POST');
  await submitOwnerConfirmation(ownerPage);
}

async function openBeforeConfirmation(kernel: any, calls: any[], connect: any) {
  const page = kernel.ownerPage();
  const response = await page.goto(`${ownerOrigin}/`);
  assert.equal(response?.status(), 200);
  const csp = response.headers()['content-security-policy'];
  for (const directive of [
    "default-src 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ]) {
    assert.ok(
      csp?.split(';').some((part: string) => part.trim() === directive),
      `missing CSP directive: ${directive}`,
    );
  }
  const confirmations: any[] = [];
  page.on('request', (request: any) => {
    if (
      request.method() === 'POST' &&
      request.url() === `${ownerOrigin}/preparation/login-complete`
    )
      confirmations.push(request);
  });
  const openButton = page.getByRole('button', { name: 'Открыть подготовку', exact: true });
  assert.equal(await openButton.count(), 1, 'owner must be able to open preparation');
  const [opening] = await Promise.all([
    page.waitForResponse(
      (response: any) =>
        response.request().method() === 'POST' && response.request().frame() === page.mainFrame(),
      { timeout: 5_000 },
    ),
    openButton.click({ timeout: 5_000 }),
  ]);
  assert.equal(opening.status(), 200);
  const request = opening.request();
  assert.equal(new URL(request.url()).origin, ownerOrigin);
  assert.equal((await request.allHeaders()).origin, ownerOrigin);
  assert.equal(request.frame(), page.mainFrame());
  assert.equal(confirmations.length, 0, 'opening must not confirm login');
  const client = await connect();
  unavailable(await client.call('current_task'));
  assert.equal(calls.length, 0, 'executor must not start before the owner POST');
  return { client, confirmations };
}

async function shown(kernel: any, code: string) {
  const body = kernel.ownerPage().locator('body');
  await waitUntil(
    async () => (await body.innerText()).includes(code),
    `owner view must automatically show ${code}`,
  );
  assert.ok(!(await body.innerText()).includes(privateMarker));
}

async function technicalRows(data: string) {
  const { readdir, readFile } = require('node:fs/promises');
  const { join } = require('node:path');
  const directory = join(data, 'logs');
  const names: string[] = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return (await Promise.all(names.map((name: string) => readFile(join(directory, name), 'utf8'))))
    .join('')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line: string) => JSON.parse(line));
}

test(
  'закрытие источника до подтверждения запрещает допуск и сохраняет причину',
  { timeout: 60_000 },
  async () => {
    await executorStand({}, async ({ kernel, paths, calls, connect, stopCount }: any) => {
      const { client } = await openBeforeConfirmation(kernel, calls, connect);
      await kernel.sourcePage().close();
      const visible = await kernel
        .ownerPage()
        .getByText('source-window-closed', { exact: true })
        .waitFor({ state: 'visible', timeout: 5_000 })
        .then(
          () => true,
          () => false,
        );
      unavailable(await client.call('current_task'));
      assert.equal(calls.length, 0);
      assert.equal(stopCount(), 0);
      await kernel.close();
      const rows = await technicalRows(paths.data);
      assert.deepEqual(
        {
          visible,
          errors: rows.filter(
            (row: any) => row.code === 'source-window-closed' && row.level === 'error',
          ).length,
        },
        { visible: true, errors: 1 },
      );
    });
  },
);

test(
  'штатное завершение подготовки не записывает закрытие источника как ошибку',
  { timeout: 60_000 },
  async () => {
    await executorStand({}, async ({ kernel, paths, calls, connect }: any) => {
      await openBeforeConfirmation(kernel, calls, connect);
      await kernel.close();
      const rows = await technicalRows(paths.data);
      assert.equal(
        rows.some((row: any) => row.code === 'source-window-closed'),
        false,
      );
      assert.equal(calls.length, 0);
    });
  },
);

test(
  'установленное ядро допускает переходы входа только главного документа до завершения подготовки',
  { timeout: 60_000 },
  async () => {
    await executorStand(
      { loginRedirect: true },
      async ({ kernel, paths, calls, connect, syntheticRequests }: any) => {
        const { client } = await openBeforeConfirmation(kernel, calls, connect);
        const source = kernel.sourcePage();
        const childRequests: string[] = [];
        source.on('request', (request: import('playwright-core').Request) => {
          if (request.frame() !== source.mainFrame()) childRequests.push(request.url());
        });
        await Promise.all([
          source.waitForURL('https://sign-in.invalid/form'),
          source.getByRole('link', { name: 'Open sign in' }).click(),
        ]);
        assert.equal(source.url(), 'https://sign-in.invalid/form');
        await source.getByLabel('Synthetic password').fill('synthetic-password');
        await Promise.all([
          source.waitForURL(
            (url: URL) => url.origin === 'https://cabinet.invalid' && url.pathname === '/overview',
            { timeout: 5_000 },
          ),
          source.getByRole('button', { name: 'Sign in', exact: true }).click(),
        ]);
        await source.locator('iframe').waitFor();
        assert.ok(childRequests.includes('https://sign-in.invalid/form'));
        assert.equal(
          syntheticRequests.filter((value: string) => value === 'GET https://sign-in.invalid/form')
            .length,
          1,
        );
        assert.ok(syntheticRequests.includes('GET https://cabinet.invalid/entry'));
        assert.ok(
          syntheticRequests.some((value: string) =>
            value.startsWith('GET https://cabinet.invalid/overview'),
          ),
        );
        await submitOwnerConfirmation(kernel.ownerPage());
        await waitUntil(() => calls.length === 1, 'executor must start after confirmation');
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(paths.database, { readOnly: true });
        try {
          const events = db
            .prepare('SELECT kind, method, host, path FROM action_browser_events ORDER BY id')
            .all();
          assert.ok(events.some((event: any) => event.host === '…' && event.path === '/…'));
          assert.ok(!JSON.stringify(events).includes('sign-in.invalid'));
        } finally {
          db.close();
        }
        await source
          .getByRole('link', { name: 'Sign in again' })
          .click()
          .catch(() => {});
        assert.equal(
          syntheticRequests.filter((value: string) => value === 'GET https://sign-in.invalid/form')
            .length,
          1,
        );
        unavailable(await client.call('snapshot'));
      },
    );
  },
);

test(
  'занятый порт проверки PF закрывает запуск и показывает причину',
  { timeout: 60_000 },
  async () => {
    await executorStand(
      { observation: { canary: 'busy' } },
      async ({ kernel, calls, connect }: any) => {
        const { client } = await openBeforeConfirmation(kernel, calls, connect);
        await confirmOwner(kernel, calls);
        assert.equal(calls.length, 0, 'executor must not start when the PF port is busy');
        unavailable(await client.call('current_task'));
        await kernel
          .ownerPage()
          .getByText('Порт 49151 занят. Освободите его и повторите.', { exact: true })
          .waitFor({ state: 'visible', timeout: 10_000 });
      },
    );
  },
);

test('запускает без данных при исправной границе и показывает причину закрытого отказа', async (t: import('node:test').TestContext) => {
  for (const [name, observation, code] of [
    ...['home', 'app', 'data', 'channel', 'socket'].map(
      (key) =>
        [
          key,
          {
            permissions: {
              home: true,
              app: true,
              data: true,
              channel: true,
              socket: true,
              [key]: false,
            },
          },
          'boundary-permissions',
        ] as const,
    ),
    [
      'admin exact membership',
      { adminMembers: ['root', 'synthetic-owner', 'synthetic-extra'] },
      'boundary-admin',
    ],
    ['canary timeout', { canary: 'timeout' }, 'boundary-pf'],
  ] as const) {
    await t.test(name, { timeout: 120_000 }, async () =>
      executorStand({ observation }, async ({ kernel, calls, chromeLaunches, connect }: any) => {
        const { client, confirmations } = await openBeforeConfirmation(kernel, calls, connect);
        const before = chromeLaunches.length;
        await confirmOwner(kernel, calls);
        assert.equal(confirmations.length, 1);
        await shown(kernel, code);
        assert.equal(calls.length, 0);
        assert.equal(
          chromeLaunches.length,
          before,
          'blocked launch must not create an agent browser',
        );
        unavailable(await client.call('current_task'));
        unavailable(await (await connect()).call('current_task'));
      }),
    );
  }
  await t.test('spawn failure leaves the channel unavailable', { timeout: 120_000 }, async () =>
    executorStand({ spawnFails: true }, async ({ kernel, paths, calls, connect }: any) => {
      const { client, confirmations } = await openBeforeConfirmation(kernel, calls, connect);
      await confirmOwner(kernel, calls);
      assert.equal(confirmations.length, 1);
      await shown(kernel, 'executor-launch');
      assert.deepEqual(calls, [
        ['/usr/bin/ssh', ['-F', paths.sshConfig, 'executor-core'], { stdio: 'ignore', env: {} }],
      ]);
      unavailable(await client.call('current_task'));
      unavailable(await (await connect()).call('current_task'));
    }),
  );
  await t.test(
    'nonzero process result leaves the channel unavailable',
    { timeout: 120_000 },
    async () =>
      executorStand({ processResult: 255 }, async ({ kernel, paths, calls, connect }: any) => {
        const { client, confirmations } = await openBeforeConfirmation(kernel, calls, connect);
        await confirmOwner(kernel, calls);
        await shown(kernel, 'executor-launch');
        assert.equal(confirmations.length, 1);
        assert.deepEqual(calls, [
          ['/usr/bin/ssh', ['-F', paths.sshConfig, 'executor-core'], { stdio: 'ignore', env: {} }],
        ]);
        unavailable(await client.call('current_task'));
        unavailable(await (await connect()).call('current_task'));
      }),
  );
  await t.test(
    'owner can continue only after signing in to the source',
    { timeout: 120_000 },
    async () =>
      executorStand({}, async ({ kernel, calls, connect }: any) => {
        const { client, confirmations } = await openBeforeConfirmation(kernel, calls, connect);
        const ownerPage = kernel.ownerPage();
        const sourcePage = kernel.sourcePage();
        const password = sourcePage.getByLabel('Synthetic password');
        await password.waitFor({ state: 'visible', timeout: 5_000 });

        await submitOwnerConfirmation(ownerPage);
        assert.equal(confirmations.length, 1);
        assert.ok(
          await ownerPage
            .getByText('Завершите вход в окне источника и продолжите.', { exact: true })
            .isVisible(),
          'owner must be prompted to finish signing in',
        );
        unavailable(await client.call('current_task'));
        unavailable(await client.call('snapshot'));
        assert.ok(await password.isVisible(), 'source sign-in form must remain visible');
        assert.equal(calls.length, 0, 'executor must not start while sign-in is pending');

        await finishSyntheticLogin(sourcePage);
        assert.equal(confirmations.length, 1, 'source sign-in must not confirm on behalf of owner');
        assert.equal(calls.length, 0, 'executor must wait for the owner confirmation');
        await submitOwnerConfirmation(ownerPage);
        await waitUntil(async () => {
          const response = await client.call('current_task');
          if (response.result?.isError === true) {
            unavailable(response);
            return false;
          }
          assert.deepEqual(JSON.parse(response.result.content[0].text), {
            type: 'preparation',
            sourceId: 'synthetic-source',
            instruction: 'Inspect the synthetic overview',
          });
          return true;
        }, 'task must become available after the owner confirms the completed sign-in');
        assert.equal(confirmations.length, 2);
        assert.equal(calls.length, 1, 'one successful confirmation must start the executor once');
      }),
  );
  for (const closing of ['source', 'owner', 'stock home ACL'] as const) {
    await t.test(`success and ${closing} close revocation`, { timeout: 120_000 }, async () =>
      executorStand(
        { stockHomeAcl: closing === 'stock home ACL' },
        async ({ kernel, paths, calls, connect, stopCount }: any) => {
          const { client, confirmations } = await openBeforeConfirmation(kernel, calls, connect);
          await confirmOwner(kernel, calls);
          assert.equal(confirmations.length, 1);
          await waitUntil(async () => {
            if (closing === 'stock home ACL') {
              assert.ok(
                !(await kernel.ownerPage().locator('body').innerText()).includes(
                  'boundary-permissions',
                ),
                'boundary-permissions',
              );
            }
            return calls.length > 0;
          }, 'executor launch missing after owner POST');
          assert.deepEqual(calls, [
            [
              '/usr/bin/ssh',
              ['-F', paths.sshConfig, 'executor-core'],
              { stdio: 'ignore', env: {} },
            ],
          ]);
          await waitUntil(async () => {
            const response = await client.call('current_task');
            if (response.result?.isError === true) {
              unavailable(response);
              return false;
            }
            assert.equal(response.result?.content?.[0]?.type, 'text');
            assert.deepEqual(JSON.parse(response.result.content[0].text), {
              type: 'preparation',
              sourceId: 'synthetic-source',
              instruction: 'Inspect the synthetic overview',
            });
            return true;
          }, 'session did not become available');
          await kernel.ownerPage().goto(`${ownerOrigin}/`);
          assert.equal(
            await kernel.ownerPage().locator('form').count(),
            0,
            'confirmation is single-use',
          );
          assert.equal(calls.length, 1);
          assert.equal(confirmations.length, 1);
          if (closing === 'source' || closing === 'stock home ACL') {
            await kernel.sourcePage().close();
            await waitUntil(async () => {
              const response = await client.call('current_task');
              return (
                response.result?.isError === true &&
                response.result?.content?.[0]?.text === 'session-unavailable'
              );
            }, 'old connection was not revoked');
            unavailable(await (await connect()).call('current_task'));
          } else {
            await kernel.ownerPage().close();
            for (const getClient of [async () => client, connect]) {
              await waitUntil(async () => {
                try {
                  const response = await (await getClient()).call('current_task');
                  if (response.result?.isError !== true) return false;
                  unavailable(response);
                  return true;
                } catch (error: any) {
                  if (
                    ['channel closed', 'ECONNREFUSED', 'ENOENT', 'ECONNRESET', 'EPIPE'].some(
                      (value) => error.message.includes(value) || error.code === value,
                    )
                  )
                    return true;
                  throw error;
                }
              }, 'connection remained available after owner window closed');
            }
          }
          await kernel.close();
          assert.equal(stopCount(), 1, 'closing a live worker must request stop once');
        },
      ),
    );
  }
  await t.test(
    'finished worker revokes the task and close stops at most once',
    { timeout: 120_000 },
    async () =>
      executorStand({}, async ({ kernel, calls, connect, finishProcess, stopCount }: any) => {
        const { client, confirmations } = await openBeforeConfirmation(kernel, calls, connect);
        await confirmOwner(kernel, calls);
        await waitUntil(async () => {
          const response = await client.call('current_task');
          if (response.result?.isError === true) {
            unavailable(response);
            return false;
          }
          assert.deepEqual(JSON.parse(response.result.content[0].text), {
            type: 'preparation',
            sourceId: 'synthetic-source',
            instruction: 'Inspect the synthetic overview',
          });
          return true;
        }, 'task must become available before the worker finishes');
        assert.equal(confirmations.length, 1);
        assert.equal(stopCount(), 0);
        finishProcess(0);
        await waitUntil(async () => {
          const response = await client.call('current_task');
          return (
            response.result?.isError === true &&
            response.result?.content?.[0]?.text === 'session-unavailable'
          );
        }, 'finished worker did not revoke the task');
        unavailable(await (await connect()).call('current_task'));
        await kernel.close();
        await kernel.close();
        assert.ok(stopCount() <= 1, 'closing must request stop at most once');
      }),
  );
});

test(
  'установленное ядро удаляет только устаревшие заменённые тексты',
  { timeout: 60_000 },
  async () => {
    await executorStand({}, async ({ kernel, paths }: any) => {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(paths.database);
      try {
        const insert = db.prepare(
          'INSERT INTO text_snapshots (at_ms, session_id, source_id, access_id, snapshot_number, host, path, snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        );
        const old = 1;
        const recent = 4_102_444_800_000; // Fixed synthetic timestamp in 2100.
        for (const [n, at, path] of [
          [1, old, '/a'],
          [2, old, '/a'],
          [3, recent, '/a'],
          [4, old, '/b'],
          [5, recent, '/c'],
          [6, recent, '/c'],
        ] as [number, number, string][]) {
          insert.run(
            at,
            'synthetic-retention',
            'source',
            'access',
            n,
            'cabinet.invalid',
            path,
            '{}',
          );
        }
        await kernel.openSource();
        const rows = db
          .prepare(
            "SELECT snapshot_number FROM text_snapshots WHERE session_id = 'synthetic-retention' ORDER BY snapshot_number",
          )
          .all();
        assert.deepEqual(
          rows.map((row: any) => row.snapshot_number),
          [3, 4, 5, 6],
        );
      } finally {
        db.close();
      }
    });
  },
);
