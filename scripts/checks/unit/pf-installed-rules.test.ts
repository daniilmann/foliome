const assert = require('node:assert/strict');
const { test } = require('node:test');

// Synthetic pfctl -n -v output: table declarations precede normalized rules.
const expected =
  [
    'table <foliome_cloudflare4> const { 192.0.2.0/24, 198.51.100.0/24 }',
    'table <foliome_cloudflare6> const { 2001:db8::/32 }',
    'block return-rst in quick on lo0 inet proto tcp from any to 127.0.0.1 port = 49151',
    'pass out quick inet proto tcp from any to <foliome_cloudflare4> port = 443 user 503 flags S/SA keep state',
    'pass out quick inet6 proto tcp from any to <foliome_cloudflare6> port = 443 user 503 flags S/SA keep state',
    'block drop out quick inet proto udp from any to any user 503',
  ].join('\n') + '\n';
const rules = expected.split('\n').slice(2).join('\n');
const good = () => ({
  enabled: true,
  rules,
  tables: {
    foliome_cloudflare4: ['192.0.2.0/24', '198.51.100.0/24'],
    foliome_cloudflare6: ['2001:db8::/32'],
  },
});

function verify(plan: unknown, live: unknown): boolean {
  const { verifyPfRules } = require('../../../base/install-platform.js');
  assert.equal(typeof verifyPfRules, 'function', 'export verifyPfRules(expected, live)');
  return verifyPfRules(plan, live);
}

test('нормализованный план и полный живой набор PF совпадают', () => {
  assert.equal(verify(expected, good()), true);
  const live = good();
  live.tables.foliome_cloudflare4.reverse();
  live.tables.foliome_cloudflare6 = ['2001:0db8:0:0:0:0:0:0/32'];
  assert.equal(verify(expected, live), true);
});

for (const [name, change] of [
  [
    'выключенный PF',
    (live: ReturnType<typeof good>) => {
      live.enabled = false;
    },
  ],
  [
    'отсутствующее правило при живом canary',
    (live: ReturnType<typeof good>) => {
      live.rules = live.rules
        .split('\n')
        .filter((line) => !line.startsWith('pass out quick inet proto'))
        .join('\n');
    },
  ],
  [
    'изменённое правило при живом canary',
    (live: ReturnType<typeof good>) => {
      live.rules = live.rules.replace('port = 443', 'port = 444');
    },
  ],
  [
    'перестановка правил',
    (live: ReturnType<typeof good>) => {
      const lines = live.rules.trimEnd().split('\n');
      [lines[1], lines[2]] = [lines[2], lines[1]];
      live.rules = lines.join('\n') + '\n';
    },
  ],
  [
    'лишнее правило',
    (live: ReturnType<typeof good>) => {
      live.rules += 'pass out all\n';
    },
  ],
  [
    'отсутствующая таблица',
    (live: ReturnType<typeof good>) => {
      delete (live.tables as Record<string, string[]>).foliome_cloudflare6;
    },
  ],
  [
    'лишняя таблица',
    (live: ReturnType<typeof good>) => {
      (live.tables as Record<string, string[]>).extra = [];
    },
  ],
  [
    'отсутствующий CIDR',
    (live: ReturnType<typeof good>) => {
      live.tables.foliome_cloudflare4.pop();
    },
  ],
  [
    'лишний CIDR',
    (live: ReturnType<typeof good>) => {
      live.tables.foliome_cloudflare4.push('203.0.113.0/24');
    },
  ],
  [
    'повреждённый CIDR',
    (live: ReturnType<typeof good>) => {
      live.tables.foliome_cloudflare4[0] = '192.0.2.0/99';
    },
  ],
] as const) {
  test(`отклоняет ${name}`, () => {
    const live = good();
    change(live);
    assert.equal(verify(expected, live), false);
  });
}

test('отклоняет повреждённые результаты PF', () => {
  for (const live of [
    null,
    {},
    { ...good(), rules: null },
    { ...good(), tables: null },
    { ...good(), enabled: 'Enabled' },
  ]) {
    assert.equal(verify(expected, live), false);
  }
  for (const plan of [null, '', 'not a pf rule\n', expected + 'garbage\n']) {
    assert.equal(verify(plan, good()), false);
  }
});
