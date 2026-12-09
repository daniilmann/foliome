import type {} from 'node:test';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const test = require('node:test') as typeof import('node:test');
const { spawn } = require('node:child_process') as typeof import('node:child_process');
const path = require('node:path') as typeof import('node:path');

async function windowStatus(result: { code: string; version?: string }): Promise<string[]> {
  const adapterPath = path.resolve(__dirname, '../../../core/adapters/update/install.ts');
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
      const { connectInstalledOwnerUpdates } = require(process.argv[1]);
      const adapter = connectInstalledOwnerUpdates(() => {}, (status) => {
        process.send({ type: 'window-status', status });
      });
      process.once('message', () => {
        try {
          process.send({ type: 'handled' });
        } finally {
          adapter.close();
          process.disconnect();
        }
      });
      `,
      adapterPath,
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  const statuses: string[] = [];
  let stderr = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (data: string) => {
    stderr += data;
  });
  return await new Promise((resolve, reject) => {
    let handled = false;
    child.on('error', reject);
    child.on('message', (message: { type?: string; status?: string }) => {
      if (message.type === 'release-ready') child.send({ type: 'release-result', ...result });
      if (message.type === 'window-status' && typeof message.status === 'string')
        statuses.push(message.status);
      if (message.type === 'handled') handled = true;
    });
    child.on('exit', (code) => {
      if (code !== 0 || !handled) reject(new Error(`child exit ${code}: ${stderr}`));
      else resolve(statuses);
    });
  });
}

test('при неизвестном результате восстановления окно сообщает, что он не подтверждён', async () => {
  assert.deepEqual(await windowStatus({ code: 'restore-failed' }), [
    'Результат восстановления пока не подтверждён. Код restore-failed.',
  ]);
});

test('успешное обновление показывает подтверждённую версию', async () => {
  assert.deepEqual(await windowStatus({ code: 'updated', version: '1.2.3' }), [
    'Обновлено до v1.2.3',
  ]);
});

test('cancels administrator confirmation without applying either update', async () => {
  assert.deepEqual(await windowStatus({ code: 'admin-canceled' }), [
    'Ввод пароля отменён. Изменения не применены. Код admin-canceled.',
  ]);
});

const updateCard = {
  kind: 'update',
  sha: 'a'.repeat(40),
  from: '1.0.0',
  to: '1.1.0',
  checks: 'pinned',
  boundary: false,
  password: true,
  notes: 'Synthetic release',
  node: ['26.13.1', '26.13.1'],
  codex: ['1.0.0', '1.0.0'],
  playwright: ['1.0.0', '1.0.0'],
};

async function windowCards(card: object): Promise<unknown[]> {
  const adapterPath = path.resolve(__dirname, '../../../core/adapters/update/install.ts');
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
      const { connectInstalledOwnerUpdates } = require(process.argv[1]);
      let cards = [];
      const adapter = connectInstalledOwnerUpdates((published) => { cards = published; }, () => {});
      process.once('message', () => {
        process.send({ type: 'observed', cards }, () => {
          adapter.close();
          process.disconnect();
        });
      });
      `,
      adapterPath,
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let stderr = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (data: string) => {
    stderr += data;
  });
  return await new Promise((resolve, reject) => {
    let observed: unknown[] | undefined;
    child.on('error', reject);
    child.on('message', (message: { type?: string; cards?: unknown[] }) => {
      if (message.type === 'release-ready') child.send({ type: 'release-card', card });
      if (message.type === 'observed') observed = message.cards;
    });
    child.on('exit', (code) => {
      if (code !== 0 || !observed) reject(new Error(`child exit ${code}: ${stderr}`));
      else resolve(observed);
    });
  });
}

test('retries only the exact pending pair and repeats committed state safely', async (t) => {
  await t.test('accepts a trusted retry marker on an ordinary update card', async () => {
    assert.deepEqual(await windowCards({ ...updateCard, retry: true }), [
      { ...updateCard, retry: true },
    ]);
  });
  await t.test('accepts an older card without claiming a retry', async () => {
    assert.deepEqual(await windowCards(updateCard), [updateCard]);
  });
  for (const retry of [false, null, 'true', 1, {}, []]) {
    await t.test(`ignores an invalid retry marker ${JSON.stringify(retry)}`, async () => {
      assert.deepEqual(await windowCards({ ...updateCard, retry }), [updateCard]);
    });
  }
  await t.test('does not claim retry eligibility for a previous release', async () => {
    const previous = { ...updateCard, kind: 'previous' };
    assert.deepEqual(await windowCards({ ...previous, retry: true }), [previous]);
  });
});
