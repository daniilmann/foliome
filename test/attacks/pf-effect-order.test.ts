const assert = require('node:assert/strict');
const { test } = require('node:test');

test('недоступный маршрут после сверки PF закрывает допуск до canary', async () => {
  const { checkLiveBoundary, checkPfEffects } = require('../../base/install-platform.js');
  const expected =
    'table <foliome_cloudflare4> const { 192.0.2.0/24 }\n' +
    'table <foliome_cloudflare6> const { 2001:db8::/32 }\n' +
    'block return-rst in quick on lo0 inet proto tcp from any to 127.0.0.1 port = 49151\n' +
    'pass out quick inet proto tcp from any to <foliome_cloudflare4> port = 443 user 503 flags S/SA keep state\n' +
    'pass out quick inet6 proto tcp from any to <foliome_cloudflare6> port = 443 user 503 flags S/SA keep state\n' +
    'block drop out quick inet proto udp from any to any user 503\n';
  const calls: string[] = [];
  await assert.rejects(() =>
    checkLiveBoundary(
      'synthetic-key',
      { name: 'synthetic', uid: 503, gid: 20 },
      { uid: 501, gid: 20 },
      {
        output: async () => expected,
        livePfPolicy: async () => ({
          enabled: true,
          rules: expected.split('\n').slice(2).join('\n'),
          tables: { foliome_cloudflare4: ['192.0.2.0/24'], foliome_cloudflare6: ['2001:db8::/32'] },
        }),
        checkPfEffects: async (owner: unknown, agent: unknown) => {
          calls.push('effects');
          assert.equal(typeof checkPfEffects, 'function');
          return checkPfEffects(owner, agent, async () => {
            calls.push('unreachable');
            throw Object.assign(new Error('synthetic-unreachable'), { code: 'ENETUNREACH' });
          });
        },
        probeAsOwner: async () => {
          calls.push('canary');
          return 'busy';
        },
      },
    ),
  );
  assert.deepEqual(calls, ['effects', 'unreachable']);
});
