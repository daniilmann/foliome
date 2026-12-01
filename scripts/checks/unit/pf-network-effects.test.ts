const assert = require('node:assert/strict');
const { test } = require('node:test');

const owner = { uid: 501, gid: 20 };
const agent = { name: 'synthetic', uid: 503, gid: 20 };

function effect() {
  const { checkPfEffects } = require('../../../base/install-platform.js');
  assert.equal(
    typeof checkPfEffects,
    'function',
    'export checkPfEffects(owner, agent, runImpl = run)',
  );
  return checkPfEffects;
}

test('сетевые эффекты отклоняют ошибочные uid и gid до системных вызовов', async () => {
  const checkPfEffects = effect();
  for (const invalid of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1, '503', null]) {
    for (const [subject, field] of [
      ['owner', 'uid'],
      ['owner', 'gid'],
      ['agent', 'uid'],
      ['agent', 'gid'],
    ] as const) {
      let calls = 0;
      const changedOwner = { ...owner, ...(subject === 'owner' ? { [field]: invalid } : {}) };
      const changedAgent = { ...agent, ...(subject === 'agent' ? { [field]: invalid } : {}) };
      await assert.rejects(() =>
        checkPfEffects(changedOwner, changedAgent, async () => {
          calls++;
          throw Error('unexpected-call');
        }),
      );
      assert.equal(calls, 0, `${subject}.${field}=${invalid}`);
    }
  }
});

test('недоступность системной проверки закрывает допуск без root-сети', async () => {
  const checkPfEffects = effect();
  const calls: Array<{ program: string; args: string[]; uid: number; gid: number }> = [];
  await assert.rejects(() =>
    checkPfEffects(
      owner,
      agent,
      async (program: string, args: string[], options: { uid: number; gid: number }) => {
        calls.push({ program, args, uid: options?.uid, gid: options?.gid });
        throw Error('synthetic-unavailable');
      },
    ),
  );
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.ok([owner.uid, agent.uid].includes(call.uid));
    assert.equal(call.gid, 20);
    assert.notEqual(call.program, '/bin/sh');
    assert.notEqual(call.program, '/bin/bash');
  }
});

test('неожиданное разрешение всех соединений не подтверждает сетевую границу', async () => {
  const checkPfEffects = effect();
  const calls: Array<{ program: string; uid: number; gid: number }> = [];
  await assert.rejects(() =>
    checkPfEffects(
      owner,
      agent,
      async (program: string, _args: string[], options: { uid: number; gid: number }) => {
        calls.push({ program, uid: options?.uid, gid: options?.gid });
        return Buffer.from('200\n');
      },
    ),
  );
  assert.ok(calls.length > 0);
  assert.ok(calls.every(({ uid, gid }) => (uid === owner.uid || uid === agent.uid) && gid === 20));
});
