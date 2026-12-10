const assert = require('node:assert/strict');
const test = require('node:test');
const {
  executorStand,
  finishSyntheticLogin,
  ownerOrigin,
  privateMarker,
  waitUntil,
} = require('./support/executor-start.ts');
const {
  hasClosedSavedLoginDiagnosticFields,
}: typeof import('./support/login-diagnostics.ts') = require('./support/login-diagnostics.ts');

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
      const { mkdir } = require('node:fs/promises');
      await mkdir(paths.data, { mode: 0o700 });
      const { client } = await openBeforeConfirmation(kernel, calls, connect);
      await kernel.sourcePage().close();
      const code = await kernel
        .ownerPage()
        .getByText(/^source-(window|session)-closed$/)
        .textContent({ timeout: 5_000 });
      unavailable(await client.call('current_task'));
      assert.equal(calls.length, 0);
      assert.equal(stopCount(), 0);
      await kernel.close();
      const rows = await technicalRows(paths.data);
      assert.ok(code);
      assert.deepEqual(
        rows.filter((row: any) => row.level === 'error').map((row: any) => row.code),
        [code],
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
        await shown(kernel, 'worker-exit-failed');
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

async function traceRows(data: string) {
  const { readdir, stat } = require('node:fs/promises');
  const { join } = require('node:path');
  const directory = join(data, 'logs');
  const files: string[] = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  assert.ok(
    files.length > 0 && files.every((name) => name.endsWith('.jsonl')),
    'private JSONL missing',
  );
  assert.equal((await stat(directory)).mode & 0o077, 0);
  for (const name of files) assert.equal((await stat(join(directory, name))).mode & 0o077, 0);
  const rows = (await technicalRows(data)).filter((row: any) => row.code === 'preparation-trace');
  const text = JSON.stringify(rows);
  for (const forbidden of [
    'synthetic-password',
    'cabinet.invalid',
    'synthetic-query-marker',
    'synthetic-body-marker',
    'Synthetic visible text',
    privateMarker,
  ])
    assert.ok(!text.includes(forbidden), 'trace contains fixture data');
  for (const row of rows) {
    const incomplete =
      row.operation === 'worker-exit' &&
      row.outcome === 'failed' &&
      row.exitCode === 0 &&
      ['exit-before-call', 'exit-only-denied', 'exit-before-read'].includes(row.reason);
    const closed =
      row.operation === 'login-diagnostic'
        ? hasClosedSavedLoginDiagnosticFields(row)
        : Object.keys(row).every((key) =>
            [
              'at',
              'sessionId',
              'level',
              'code',
              'operation',
              'outcome',
              'reason',
              'elapsedMs',
              'exitCode',
              ...(incomplete ? ['attempted', 'denied', 'delivered'] : []),
            ].includes(key),
          );
    assert.ok(closed, 'closed preparation trace fields');
    if (incomplete) {
      assert.ok(Number.isSafeInteger(row.attempted) && row.attempted >= 0);
      assert.ok(Number.isSafeInteger(row.denied) && row.denied >= 0 && row.denied <= row.attempted);
      assert.equal(row.delivered, 0);
      if (row.reason === 'exit-before-call') assert.equal(row.attempted, 0);
      else if (row.reason === 'exit-only-denied') {
        assert.ok(row.attempted > 0);
        assert.equal(row.denied, row.attempted);
      } else assert.ok(row.attempted > row.denied);
    }
    assert.ok(['start', 'ok', 'pending', 'refused', 'failed', 'closed'].includes(row.outcome));
    if (row.elapsedMs !== undefined)
      assert.ok(Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0);
    if (row.exitCode !== undefined)
      assert.ok(
        row.operation === 'worker-exit' &&
          Number.isInteger(row.exitCode) &&
          row.exitCode >= 0 &&
          row.exitCode <= 255,
      );
    assert.equal(row.sessionId, 'synthetic-session');
  }
  return rows;
}

function traceContains(rows: any[], operation: string, outcome: string, after = -1) {
  const index = rows.findIndex(
    (row, i) => i > after && row.operation === operation && row.outcome === outcome,
  );
  assert.ok(index >= 0, `missing trace ${operation}:${outcome}`);
  return index;
}

async function createLogParent(data: string) {
  const { mkdir } = require('node:fs/promises');
  await mkdir(data, { mode: 0o700 });
}

async function openTraceSource(kernel: any) {
  const owner = kernel.ownerPage();
  await owner.goto(`${ownerOrigin}/`);
  await owner.getByRole('button', { name: 'Открыть подготовку', exact: true }).click();
}

async function traceReady(client: any) {
  await waitUntil(
    async () => !(await client.call('current_task')).result?.isError,
    'channel did not become ready',
  );
}

test(
  'записывает безопасную трассу подготовки и первого чтения установленной композиции',
  { timeout: 90_000 },
  async () => {
    await executorStand({}, async ({ kernel, paths, calls, connect }: any) => {
      await createLogParent(paths.data);
      const owner = kernel.ownerPage();
      await owner.goto(`${ownerOrigin}/`);
      await owner.getByRole('link', { name: 'Технический журнал', exact: true }).click();
      await owner.getByLabel('Уровень журнала').selectOption('debug');
      await owner.getByRole('button', { name: 'Установить уровень' }).click();
      await openTraceSource(kernel);
      await finishSyntheticLogin(kernel.sourcePage());
      await submitOwnerConfirmation(owner);
      const client = await connect();
      await traceReady(client);
      assert.equal(calls.length, 1);
      const task = await client.call('current_task');
      assert.equal(JSON.parse(task.result.content[0].text).sourceId, 'synthetic-source');
      const response = await client.call('snapshot');
      assert.notEqual(response.result?.isError, true);
      const snapshot = response.result.content
        .filter((part: any) => part.type === 'text')
        .map((part: any) => {
          try {
            return JSON.parse(part.text);
          } catch {
            return null;
          }
        })
        .find((value: any) => Number.isSafeInteger(value?.snapshot));
      const target = snapshot.elements.find((element: any) =>
        element.text.includes('Synthetic visible text'),
      );
      assert.ok(target?.n > 0);
      const read = await client.call('readText', {
        snapshotNumber: snapshot.snapshot,
        nodeNumber: target.n,
      });
      assert.notEqual(read.result?.isError, true);
      assert.ok(read.result.content.some((part: any) => part.text === 'Synthetic visible text'));
      await kernel.close();
      const rows = await traceRows(paths.data);
      traceContains(rows, 'login-diagnostic', 'ok');
      const chrome = traceContains(rows, 'source-chrome', 'ok');
      const confirmation = traceContains(rows, 'login-confirmation', 'ok', chrome);
      for (const operation of ['source-network', 'source-collector', 'source-navigation']) {
        const source = traceContains(rows, operation, 'ok', chrome);
        assert.ok(source < confirmation, `${operation} must precede confirmation`);
      }
      let index = traceContains(rows, 'boundary-observation', 'ok', confirmation);
      index = traceContains(rows, 'worker-launch', 'ok', index);
      index = traceContains(rows, 'channel-open', 'ok', index);
      index = traceContains(rows, 'current_task', 'ok', index);
      index = traceContains(rows, 'snapshot', 'ok', index);
      traceContains(rows, 'readText', 'ok', index);
      const timedOperations = [
        'source-chrome',
        'source-network',
        'source-collector',
        'source-navigation',
        'login-confirmation',
        'login-document',
        'boundary-observation',
        'worker-launch',
        'readText',
      ];
      const invalidTimings = timedOperations.filter((operation) => {
        const completion = traceContains(rows, operation, 'ok');
        const start = rows.findIndex(
          (row: any, i: number) =>
            i < completion && row.operation === operation && row.outcome === 'start',
        );
        const elapsed = rows[completion].elapsedMs;
        return start < 0 || !Number.isSafeInteger(elapsed) || elapsed < 0;
      });
      assert.deepEqual(invalidTimings, [], 'completed stages must report nonnegative elapsedMs');
    });
  },
);

test(
  'на обычном уровне сохраняет причины до неуспешного завершения работника',
  { timeout: 90_000 },
  async () => {
    await executorStand({}, async ({ kernel, paths, calls, connect, finishProcess }: any) => {
      await createLogParent(paths.data);
      await openTraceSource(kernel);
      await confirmOwner(kernel, calls);
      const client = await connect();
      await traceReady(client);
      finishProcess(7);
      await waitUntil(
        async () => (await client.call('current_task')).result?.isError === true,
        'worker exit did not revoke channel',
      );
      await kernel.close();
      const rows = await traceRows(paths.data);
      traceContains(rows, 'source-chrome', 'ok');
      traceContains(rows, 'source-navigation', 'ok');
      traceContains(rows, 'boundary-observation', 'ok');
      const exit = rows[traceContains(rows, 'worker-exit', 'failed')];
      assert.equal(exit.exitCode, 7);
    });
  },
);

test(
  'штатный выход после запроса задачи до чтения сохраняет причину в трассе',
  { timeout: 90_000 },
  async () => {
    await executorStand({}, async ({ kernel, paths, calls, connect, finishProcess }: any) => {
      await createLogParent(paths.data);
      await openTraceSource(kernel);
      await confirmOwner(kernel, calls);
      const client = await connect();
      await traceReady(client);
      assert.equal(calls.length, 1);
      assert.notEqual((await client.call('current_task')).result?.isError, true);
      finishProcess(0);
      await waitUntil(
        async () => (await client.call('current_task')).result?.isError === true,
        'worker exit did not revoke channel',
      );
      await waitUntil(
        async () =>
          (await technicalRows(paths.data)).some(
            (row: any) => row.code === 'preparation-trace' && row.operation === 'worker-exit',
          ),
        'worker exit did not flush trace',
      );
      const rows = await traceRows(paths.data);
      const task = traceContains(rows, 'current_task', 'ok');
      const exit = rows[traceContains(rows, 'worker-exit', 'failed', task)];
      assert.equal(exit.exitCode, 0);
      assert.equal(exit.reason, 'exit-before-read');
      assert.equal(exit.denied, 0);
      assert.equal(exit.delivered, 0);
      assert.equal(
        rows.some((row: any) => row.operation === 'readText'),
        false,
      );
    });
  },
);

test('закрытие окна источника сохраняет предшествующую трассу', { timeout: 90_000 }, async () => {
  await executorStand({}, async ({ kernel, paths }: any) => {
    await createLogParent(paths.data);
    await openTraceSource(kernel);
    await kernel.sourcePage().close();
    await kernel
      .ownerPage()
      .getByText(/^source-(window|session)-closed$/)
      .waitFor({ timeout: 10_000 });
    await kernel.close();
    const rows = await traceRows(paths.data);
    const chrome = traceContains(rows, 'source-chrome', 'ok');
    traceContains(rows, 'source-navigation', 'ok', chrome);
  });
});

test(
  'различает ожидающий вход и ошибку подлинного подтверждения в трассе',
  { timeout: 90_000 },
  async () => {
    await executorStand({}, async ({ kernel, paths, calls, failLoginSnapshot }: any) => {
      await createLogParent(paths.data);
      const owner = kernel.ownerPage();
      await owner.goto(`${ownerOrigin}/`);
      await owner.getByRole('link', { name: 'Технический журнал', exact: true }).click();
      await owner.getByLabel('Уровень журнала').selectOption('debug');
      await owner.getByRole('button', { name: 'Установить уровень' }).click();
      await openTraceSource(kernel);
      await submitOwnerConfirmation(owner);
      assert.equal(calls.length, 0);
      await finishSyntheticLogin(kernel.sourcePage());
      failLoginSnapshot();
      await Promise.all([
        owner.waitForEvent('requestfailed', {
          predicate: (request: any) =>
            request.url() === `${ownerOrigin}/preparation/login-complete`,
          timeout: 10_000,
        }),
        owner.getByRole('button', { name: 'Вход завершён, продолжить', exact: true }).click(),
      ]);
      assert.equal(calls.length, 0);
      await kernel.close();
      const rows = await traceRows(paths.data);
      traceContains(rows, 'login-diagnostic', 'ok');
      const pending = traceContains(rows, 'login-confirmation', 'pending');
      traceContains(rows, 'login-confirmation', 'failed', pending);
    });
  },
);
