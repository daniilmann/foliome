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
