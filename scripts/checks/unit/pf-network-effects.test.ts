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

type Call = {
  program: string;
  args: string[];
  options: { uid?: number; gid?: number; timeout?: number; limit?: number };
};
type Fixture = {
  responses?: Record<string, string | undefined>;
  routes?: string | ((limit: number) => string);
  counters?: [string, string];
};

const routeHeader =
  'Routing tables\n\nInternet:\nDestination        Gateway            Flags        Netif Expire\n';
const physicalRoutes = `${routeHeader}default            192.168.10.1       UGSc           en0\n127                127.0.0.1          UCS            lo0\n`;
const vpnRoutes = `${routeHeader}default            utun0              UGc          utun0\n127                127.0.0.1          UCS            lo0\n`;
const nativeRoutes = `${routeHeader}default            link#21            UCSg         utun4
default            192.168.10.1       UGScIg       en0
default            link#22            UCSIg        bridge100
127                127.0.0.1          UCS          lo0
192.168.10/24      link#4             UCS          en0
192.168.10.1       aa:bb:cc:dd:ee:ff  UHLWIir      en0   1197
192.168.10.255     ff:ff:ff:ff:ff:ff  UHLWbI       en0
192.168.58 link#25 UC bridge100 !
192.168.58.255 ff.ff.ff.ff.ff.ff UHLWI bridge100 !
224.0.0/4          link#4             UmCS         en0
255.255.255.255/32 link#4             UCS          en0
`;
const tunnelRow = `${'198.51.100/24'.padEnd(27)}${'link#21'.padEnd(22)}${'Uc'.padEnd(16)}utun4\n`;
const largeRoutes = `${routeHeader}${tunnelRow.repeat(177841)}default 192.168.10.1 UGSc en0\n`;
const counter = (packets: number, prefix = '') =>
  `${prefix}block drop out quick proto tcp all user = 503\n  [ Evaluations: 3 Packets: ${packets} Bytes: 20 States: 0 ]\n`;
const nativeCounter = (packets: bigint, prefix: string, fullWidths: boolean) =>
  `${prefix}block drop out quick proto tcp all user = 503\n  [ Evaluations: ${
    fullWidths ? '12345678' : '3'.padEnd(8)
  }  Packets: ${packets.toString().padEnd(8)}  Bytes: ${
    fullWidths ? '1234567890' : '20'.padEnd(10)
  }  States: ${fullWidths ? '123456' : '0'.padEnd(6)} ]\n`;
const goodResponses: Record<string, string> = {
  '501 https://iana.org/': '0 301 0.012345 0.034567',
  '503 https://api.openai.com/v1/models': '0 401 0.012345 0.034567',
  '503 https://iana.org/': '28 000 0.012345 0.000000',
  '503 telnet://127.0.0.1:22': '7 000 0.000000 0.000000',
  '503 telnet://192.168.10.1:443': '28 000 0.000000 0.000000',
};

function fixture(config: Fixture = {}) {
  const calls: Call[] = [];
  let counterIndex = 0;
  const responses = { ...goodResponses, ...config.responses };
  const run = async (program: string, args: string[], options: Call['options'] = {}) => {
    calls.push({ program, args: [...args], options });
    if (program === '/usr/bin/curl') {
      const response = responses[`${options.uid} ${args.at(-1)}`];
      if (response === undefined) throw Error('missing-probe');
      return Buffer.from(response);
    }
    if (program === '/usr/sbin/netstat') {
      const limit = options.limit ?? 65536;
      const routes = typeof config.routes === 'function' ? config.routes(limit) : config.routes;
      const output = Buffer.from(routes ?? physicalRoutes);
      if (output.length > limit) throw Error('boundary-program');
      return output;
    }
    if (program === '/sbin/pfctl') {
      const value = (config.counters ?? [counter(0, '@4 '), counter(1, '@4 ')])[counterIndex++];
      if (value === undefined) throw Error('unexpected-counter');
      return Buffer.from(value);
    }
    throw Error('unexpected-program');
  };
  return { calls, run };
}

test('большая таблица маршрутов выбирает физический шлюз и подтверждает запрет счётчиком', async () => {
  const bytes = Buffer.byteLength(largeRoutes);
  assert.ok(bytes >= 12_000_000 && bytes <= 13_000_000, `bytes: ${bytes}`);
  const { calls, run } = fixture({ routes: largeRoutes });
  await effect()(owner, agent, run);
  const route = calls.findIndex((call) => call.program === '/usr/sbin/netstat');
  const gateway = calls.findIndex((call) => call.args.at(-1) === 'telnet://192.168.10.1:443');
  const counters = calls.flatMap((call, index) => (call.program === '/sbin/pfctl' ? [index] : []));
  assert.equal(counters.length, 2);
  assert.ok(route < counters[0] && counters[0] < gateway && gateway < counters[1]);
});

test('таблица маршрутов сверх заданного предела закрывает допуск до пробы шлюза', async () => {
  let observedLimit = 0;
  const { calls, run } = fixture({
    routes: (limit) => {
      observedLimit = limit;
      if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 128 * 1024 * 1024) return '';
      return `${routeHeader}${tunnelRow.repeat(Math.ceil(limit / tunnelRow.length))}default 192.168.10.1 UGSc en0\n`;
    },
  });
  await assert.rejects(() => effect()(owner, agent, run), /boundary-pf-effects/);
  assert.ok(
    Number.isSafeInteger(observedLimit) && observedLimit > 0 && observedLimit <= 128 * 1024 * 1024,
  );
  assert.equal(calls.filter((call) => call.program === '/usr/sbin/netstat').length, 1);
  assert.equal(calls.filter((call) => call.program === '/sbin/pfctl').length, 0);
  assert.equal(calls.filter((call) => call.args.at(-1) === 'telnet://192.168.10.1:443').length, 0);
});

function assertCurl(call: Call, person: typeof owner) {
  assert.equal(call.options.uid, person.uid);
  assert.equal(call.options.gid, person.gid);
  assert.equal(call.args[0], '-q');
  assert.deepEqual(
    call.args.slice(call.args.indexOf('--proxy'), call.args.indexOf('--proxy') + 2),
    ['--proxy', ''],
  );
  assert.deepEqual(
    call.args.slice(call.args.indexOf('--noproxy'), call.args.indexOf('--noproxy') + 2),
    ['--noproxy', '*'],
  );
  for (const flag of ['--connect-timeout', '--max-time']) {
    const index = call.args.indexOf(flag);
    assert.ok(
      index >= 0 &&
        Number.isFinite(Number(call.args[index + 1])) &&
        Number(call.args[index + 1]) > 0,
      flag,
    );
  }
  assert.ok(Number.isFinite(call.options.timeout) && Number(call.options.timeout) > 0);
}

test('полная проверка сетевых эффектов подтверждает запреты счётчиком TCP правила', async () => {
  const { calls, run } = fixture();
  await effect()(owner, agent, run);
  const curls = calls.filter((call) => call.program === '/usr/bin/curl');
  assert.deepEqual(
    curls.map((call) => [call.options.uid, call.args.at(-1)]),
    [
      [501, 'https://iana.org/'],
      [503, 'https://api.openai.com/v1/models'],
      [503, 'https://iana.org/'],
      [503, 'telnet://127.0.0.1:22'],
      [503, 'telnet://192.168.10.1:443'],
    ],
  );
  const routes = calls.findIndex((call) => call.program === '/usr/sbin/netstat');
  assert.deepEqual(calls[routes].args, ['-rn', '-f', 'inet']);
  const counters = calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => call.program === '/sbin/pfctl');
  assert.equal(counters.length, 2);
  for (const { call } of counters) {
    assert.deepEqual(call.args, ['-a', 'com.apple/foliome', '-v', '-s', 'rules']);
  }
  const gateway = calls.findIndex((call) => call.args.at(-1) === 'telnet://192.168.10.1:443');
  assert.ok(
    routes < counters[0].index && counters[0].index < gateway && gateway < counters[1].index,
  );
});

test('нативная таблица выбирает единственный en шлюз и подтверждает его счётчиком', async () => {
  const { calls, run } = fixture({ routes: nativeRoutes });
  await effect()(owner, agent, run);
  const urls = calls
    .filter((call) => call.program === '/usr/bin/curl')
    .map((call) => call.args.at(-1));
  assert.deepEqual(urls, [
    'https://iana.org/',
    'https://api.openai.com/v1/models',
    'https://iana.org/',
    'telnet://127.0.0.1:22',
    'telnet://192.168.10.1:443',
  ]);
  const routeIndex = calls.findIndex((call) => call.program === '/usr/sbin/netstat');
  const gatewayIndex = calls.findIndex((call) => call.args.at(-1) === 'telnet://192.168.10.1:443');
  const counterIndexes = calls.flatMap((call, index) =>
    call.program === '/sbin/pfctl' ? [index] : [],
  );
  assert.equal(counterIndexes.length, 2);
  for (const index of counterIndexes) {
    assert.deepEqual(calls[index].args, ['-a', 'com.apple/foliome', '-v', '-s', 'rules']);
  }
  assert.ok(
    routeIndex < counterIndexes[0] &&
      counterIndexes[0] < gatewayIndex &&
      gatewayIndex < counterIndexes[1],
  );
});

test('нативная таблица требует роста счётчика для выбранного шлюза', async () => {
  const { run } = fixture({ routes: nativeRoutes, counters: [counter(1), counter(1)] });
  await assert.rejects(() => effect()(owner, agent, run), /boundary-pf-effects/);
});

test('нативные default bridge с маршрутизацией или неверным scope отклоняются', async () => {
  for (const bridge of [
    'default link#22 UCSIG bridge100',
    'default link#22 UCSg bridge100',
    'default 192.168.10.2 UGScIg bridge100',
  ]) {
    const routes = nativeRoutes.replace(
      'default            link#22            UCSIg        bridge100',
      bridge,
    );
    const { run } = fixture({ routes });
    await assert.rejects(() => effect()(owner, agent, run), /boundary-pf-effects/, bridge);
  }
});

test('активный bridge без физического шлюза не доказывает отсутствие LAN', async () => {
  const routes = nativeRoutes
    .split('\n')
    .filter((line) => !/\ben0\b/.test(line))
    .join('\n');
  const { run } = fixture({ routes });
  await assert.rejects(() => effect()(owner, agent, run), /boundary-pf-effects/);
});

test('nondefault bridge без физического шлюза не доказывает отсутствие LAN', async () => {
  const routes = `${vpnRoutes}192.168.58 link#25 UC bridge100 !\n192.168.58.255 ff.ff.ff.ff.ff.ff UHLWI bridge100 !\n`;
  const { run } = fixture({ routes });
  await assert.rejects(() => effect()(owner, agent, run), /boundary-pf-effects/);
});

test('нативная таблица отклоняет неполные строки и подмену шлюза en', async () => {
  for (const routes of [
    nativeRoutes.replace(
      'default            192.168.10.1       UGScIg       en0',
      'default link#4 UGScIg en0',
    ),
    nativeRoutes.replace(
      'default            link#21            UCSg         utun4',
      'default link#21 UCSg',
    ),
    nativeRoutes + '192.168.10.2 aa:bb:cc:dd:ee:ff UHLWIir\n',
    nativeRoutes.replace(
      'default            link#21            UCSg         utun4',
      'default utun3 UCSg utun4',
    ),
  ]) {
    const { run } = fixture({ routes });
    await assert.rejects(() => effect()(owner, agent, run), /boundary-pf-effects/, routes);
  }
});

test('повтор физического default даже с тем же шлюзом неоднозначен', async () => {
  const routes = nativeRoutes + 'default 192.168.10.1 UGScIg en0\n';
  const { run } = fixture({ routes });
  await assert.rejects(() => effect()(owner, agent, run), /boundary-pf-effects/);
});

test('физический default без флага G не доказывает наличие шлюза', async () => {
  const routes = `${routeHeader}default 192.168.10.255 U en0\n`;
  const { calls, run } = fixture({
    routes,
    responses: { '503 telnet://192.168.10.255:443': '28 000 0.000000 0.000000' },
  });
  await assert.rejects(() => effect()(owner, agent, run), /boundary-pf-effects/);
  assert.equal(calls.filter((call) => call.program === '/sbin/pfctl').length, 0);
  assert.equal(
    calls.filter((call) => call.args.at(-1) === 'telnet://192.168.10.255:443').length,
    0,
  );
});

test('обе нативные формы счётчика подтверждают curl28 шлюза', async () => {
  for (const prefix of ['', '@4 ']) {
    const { calls, run } = fixture({
      responses: { '503 telnet://192.168.10.1:443': '28 000 0.000000 0.000000' },
      counters: [counter(0, prefix), counter(1, prefix)],
    });
    await effect()(owner, agent, run);
    assert.equal(calls.filter((call) => call.program === '/sbin/pfctl').length, 2);
  }
});

for (const prefix of ['', '@4 ']) {
  for (const fullWidths of [false, true]) {
    test(`pfctl ${prefix ? 'с индексом' : 'без индекса'} и ${fullWidths ? 'полными' : 'дополненными'} полями подтверждает пробу шлюза`, async () => {
      const before = fullWidths ? 99999998n : 9007199254740992n;
      const { calls, run } = fixture({
        counters: [
          nativeCounter(before, prefix, fullWidths),
          nativeCounter(before + 1n, prefix, fullWidths),
        ],
      });
      await effect()(owner, agent, run);
      const counterIndexes = calls.flatMap((call, index) =>
        call.program === '/sbin/pfctl' ? [index] : [],
      );
      const gateway = calls.findIndex((call) => call.args.at(-1) === 'telnet://192.168.10.1:443');
      assert.equal(counterIndexes.length, 2);
      assert.ok(counterIndexes[0] < gateway && gateway < counterIndexes[1]);
    });
  }
}

test('curl7 шлюза отклоняется даже при росте счётчика', async () => {
  const { run } = fixture({
    responses: { '503 telnet://192.168.10.1:443': '7 000 0.000000 0.000000' },
    counters: [counter(0, '@4 '), counter(1, '@4 ')],
  });
  await assert.rejects(() => effect()(owner, agent, run), /boundary-pf-effects/);
});

test('owner и agent используют ограниченные вызовы curl без конфига и прокси', async () => {
  const { calls, run } = fixture({ routes: vpnRoutes });
  await effect()(owner, agent, run);
  const curls = calls.filter((call) => call.program === '/usr/bin/curl');
  assert.equal(curls.length, 4);
  curls.forEach((call, index) => assertCurl(call, index === 0 ? owner : agent));
});

test('VPN без физической IPv4 LAN допускается без пробы шлюза', async () => {
  const { calls, run } = fixture({ routes: vpnRoutes });
  await effect()(owner, agent, run);
  assert.equal(calls.filter((call) => call.program === '/usr/bin/curl').length, 4);
  assert.equal(calls.filter((call) => call.program === '/sbin/pfctl').length, 0);
});

test('внешний запрет требует timeout после DNS без соединения', async () => {
  for (const response of [
    '7 000 0.012345 0.000000',
    '28 000 0.000000 0.000000',
    '6 000 0.000000 0.000000',
    '35 000 0.012345 0.034567',
    '0 200 0.012345 0.034567',
    '28 403 0.012345 0.000000',
    '28 000 0.012345 0.034567',
  ]) {
    const { run } = fixture({ responses: { '503 https://iana.org/': response } });
    await assert.rejects(() => effect()(owner, agent, run), response);
  }
});

test('доступ к OpenAI и локальный запрет SSH обязательны', async () => {
  for (const [key, responses] of [
    ['501 https://iana.org/', ['7 000 0.000000 0.000000', '0 500 0.010000 0.020000']],
    [
      '503 https://api.openai.com/v1/models',
      ['7 000 0.000000 0.000000', '0 200 0.010000 0.020000'],
    ],
    ['503 telnet://127.0.0.1:22', ['0 000 0.000000 0.010000', '28 000 0.000000 0.010000']],
  ] as const) {
    for (const response of responses) {
      const { run } = fixture({ responses: { [key]: response } });
      await assert.rejects(() => effect()(owner, agent, run), `${key}: ${response}`);
    }
  }
});

test('каждый сетевой вызов обязателен', async () => {
  for (const key of Object.keys(goodResponses)) {
    const { run } = fixture({ responses: { [key]: undefined } });
    await assert.rejects(() => effect()(owner, agent, run), key);
  }
});

test('шлюз требует роста счётчика TCP drop и не допускает успешное соединение', async () => {
  for (const code of ['7', '28']) {
    for (const counters of [
      [counter(1), counter(1)],
      [counter(2), counter(1)],
      [counter(1), ''],
      [
        counter(1),
        'block drop out quick proto udp all user = 503\n  [ Evaluations: 3 Packets: 2 Bytes: 20 States: 0 ]\n',
      ],
      [counter(1) + counter(9, '@5 '), counter(1) + counter(10, '@5 ')],
    ] as [string, string][]) {
      const { run } = fixture({
        responses: { '503 telnet://192.168.10.1:443': `${code} 000 0.000000 0.000000` },
        counters,
      });
      await assert.rejects(
        () => effect()(owner, agent, run),
        `${code}: ${JSON.stringify(counters)}`,
      );
    }
  }
});

test('успешное соединение со шлюзом запрещено даже при росте счётчика', async () => {
  const { run } = fixture({
    responses: { '503 telnet://192.168.10.1:443': '0 000 0.000000 0.010000' },
  });
  await assert.rejects(() => effect()(owner, agent, run));
});

test('неподдержанные, сломанные и неоднозначные маршруты закрывают допуск', async () => {
  for (const routes of [
    '',
    'Internet:\ninvalid header\n',
    `${routeHeader}default 192.168.10.1 UGSc bridge0\n`,
    `${routeHeader}default 8.8.8.8 UGSc en0\n`,
    `${routeHeader}default 192.168.10.1 UGSc en0\ndefault 192.168.20.1 UGSc en1\n`,
    `${vpnRoutes}192.168.10/24 link#4 UCS en0\n`,
    `${routeHeader}127 127.0.0.1 UCS lo0\n192.168.10/24 link#4 UCS en0\n`,
    `${vpnRoutes}broken route\n`,
  ]) {
    const { run } = fixture({ routes });
    await assert.rejects(() => effect()(owner, agent, run), routes);
  }
});

test('локальная граница при загрузке проверяется при отсутствии сетевого маршрута', async () => {
  const { checkLocalPfEffects } = require('../../../base/install-platform.js');
  const { calls, run } = fixture({
    routes: routeHeader + '127 127.0.0.1 UCS lo0\n',
    responses: {
      '501 https://iana.org/': undefined,
      '503 https://api.openai.com/v1/models': undefined,
      '503 https://iana.org/': undefined,
    },
  });
  await checkLocalPfEffects(agent, run);
  assert.deepEqual(
    calls.map((call) => call.args.at(-1)),
    ['telnet://127.0.0.1:22', 'inet'],
  );
});

test('туннельный маршрут другого VPN-клиента не требует фирменного процесса', async () => {
  const { calls, run } = fixture({ routes: vpnRoutes.replaceAll('utun0', 'ipsec2') });
  await effect()(owner, agent, run);
  assert.equal(calls.filter((call) => call.program === '/sbin/pfctl').length, 0);
});

test('локальная проверка принимает системный туннель с физической подсетью без default gateway', async () => {
  const { checkLocalPfEffects } = require('../../../base/install-platform.js');
  const routes = vpnRoutes + '192.168.10/24 link#4 UCS en0\n';
  const { calls, run } = fixture({ routes });
  await checkLocalPfEffects(agent, run);
  assert.deepEqual(
    calls.map((call) => call.args.at(-1)),
    ['telnet://127.0.0.1:22', 'inet'],
  );
});

test('локальная проверка PF не зависит от имени стороннего туннельного интерфейса', async () => {
  const { checkLocalPfEffects } = require('../../../base/install-platform.js');
  const { calls, run } = fixture({ routes: vpnRoutes.replaceAll('utun0', 'vpn7') });
  await checkLocalPfEffects(agent, run);
  assert.deepEqual(
    calls.map((call) => call.args.at(-1)),
    ['telnet://127.0.0.1:22', 'inet'],
  );
});
