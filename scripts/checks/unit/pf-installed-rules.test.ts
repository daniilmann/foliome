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

// The listing is obtained with pfctl -v -a com.apple/foliome -s Tables.
function parseTables(listing: string): string[] {
  const { parsePfTables } = require('../../../base/install-platform.js');
  assert.equal(typeof parsePfTables, 'function', 'B: export parsePfTables(listing)');
  return parsePfTables(listing);
}

test('разбирает точный нативный вывод таблиц PF', () => {
  const listing =
    'c-a-r-\tfoliome_cloudflare4\tcom.apple/foliome\n' +
    'c-a-r-\tfoliome_cloudflare6\tcom.apple/foliome\n';
  assert.deepEqual(parseTables(listing), ['foliome_cloudflare4', 'foliome_cloudflare6']);
});

test('разбирает старый двухполевой вывод в точно scoped якоре', () => {
  assert.deepEqual(parseTables('c-a-r-\tfoliome_cloudflare4\nc-a-r-\tfoliome_cloudflare6\n'), [
    'foliome_cloudflare4',
    'foliome_cloudflare6',
  ]);
});

for (const [name, listing] of [
  ['чужой якорь', 'c-a-r-\tfoliome_cloudflare4\tcom.apple/other\n'],
  ['дочерний якорь', 'c-a-r-\tfoliome_cloudflare4\tcom.apple/foliome/other\n'],
  ['изменённый флаг', 'c-a---\tfoliome_cloudflare4\tcom.apple/foliome\n'],
  ['лишнее поле', 'c-a-r-\tfoliome_cloudflare4\tcom.apple/foliome\textra\n'],
  ['пробелы вместо табуляции', 'c-a-r- foliome_cloudflare4 com.apple/foliome\n'],
  ['имя с разделителем пути', 'c-a-r-\t../other\tcom.apple/foliome\n'],
  ['пустое имя', 'c-a-r-\t\tcom.apple/foliome\n'],
  [
    'дубликат таблицы',
    'c-a-r-\tfoliome_cloudflare4\tcom.apple/foliome\n' +
      'c-a-r-\tfoliome_cloudflare4\tcom.apple/foliome\n',
  ],
  [
    'дубликат в разных форматах',
    'c-a-r-\tfoliome_cloudflare4\tcom.apple/foliome\n' + 'c-a-r-\tfoliome_cloudflare4\n',
  ],
] as const) {
  test(`разбор таблиц PF отклоняет ${name}`, () => {
    assert.throws(() => parseTables(listing), { message: 'boundary-pf' });
  });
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

// B seam: checkLiveBoundary(key, agent, owner, { output, livePfPolicy, probeAsOwner }).
// B child entry: trusted base/node runs base/install-platform.js pf-probe without a shell.
test('установочная проба исполняется дочерним процессом от owner и сообщает busy', async () => {
  const { spawn } = require('node:child_process') as typeof import('node:child_process');
  const net = require('node:net') as typeof import('node:net');
  const path = require('node:path') as typeof import('node:path');
  const { base, probeAsOwner } = require('../../../base/install-platform.js');
  assert.equal(typeof probeAsOwner, 'function', 'B: export probeAsOwner(owner, runImpl = run)');
  const owner = { uid: process.getuid!(), gid: process.getgid!() };
  assert.notEqual(owner.uid, 0, 'test must run without root');
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 49151, exclusive: true }, resolve);
  });
  try {
    let calls = 0;
    const runImpl = async (
      program: string,
      args: string[],
      options: { uid: number; gid: number; denied?: unknown },
    ) => {
      calls++;
      assert.equal(program, path.join(base, 'node'));
      assert.deepEqual(args, [path.join(base, 'install-platform.js'), 'pf-probe']);
      assert.equal(options.uid, owner.uid);
      assert.equal(options.gid, owner.gid);
      assert.equal(options.denied, undefined, 'run must use its empty environment');
      // Substitute only the trusted installation paths; run the actual child entry in this checkout.
      const child = spawn(
        process.execPath,
        [path.resolve('base/install-platform.js'), 'pf-probe'],
        {
          cwd: '/',
          env: {},
          uid: options.uid,
          gid: options.gid,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const chunks: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      if (code !== 0) throw Error('boundary-program');
      return Buffer.concat(chunks);
    };
    assert.equal(await probeAsOwner(owner, runImpl), 'busy');
    assert.equal(calls, 1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('установочная проба закрывает допуск при ошибке процесса и неизвестном ответе', async () => {
  const { probeAsOwner } = require('../../../base/install-platform.js');
  assert.equal(typeof probeAsOwner, 'function', 'B: export probeAsOwner(owner, runImpl = run)');
  const owner = { uid: 501, gid: 20 };
  await assert.rejects(() =>
    probeAsOwner(owner, async () => {
      throw Error('boundary-program');
    }),
  );
  for (const response of [
    Buffer.alloc(0),
    Buffer.from('refused\nextra'),
    Buffer.from('unknown'),
    null,
  ]) {
    await assert.rejects(() => probeAsOwner(owner, async () => response));
  }
});

test('несовпадение установленных правил останавливает проверку до пробы owner', async () => {
  const { checkLiveBoundary } = require('../../../base/install-platform.js');
  const owner = { uid: 501, gid: 20 };
  const live = good();
  live.rules += 'pass out all\n';
  const calls: string[] = [];
  const deps = {
    output: async () => {
      calls.push('output');
      return expected;
    },
    livePfPolicy: async () => {
      calls.push('livePfPolicy');
      return live;
    },
    probeAsOwner: async () => {
      calls.push('probeAsOwner');
      return 'refused';
    },
  };
  await assert.rejects(
    () => checkLiveBoundary('synthetic-key', { name: 'synthetic' }, owner, deps),
    { message: 'boundary-pf' },
  );
  assert.deepEqual(calls, ['output', 'livePfPolicy']);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test('полная сверка завершается до эффектов, эффекты завершаются до пробы owner', async () => {
  const { checkLiveBoundary } = require('../../../base/install-platform.js');
  const owner = { uid: 501, gid: 20 };
  const agent = { name: 'synthetic', uid: 503, gid: 20 };
  const policy = deferred<ReturnType<typeof good>>();
  const effects = deferred<void>();
  const calls: string[] = [];
  const pending = checkLiveBoundary('synthetic-key', agent, owner, {
    output: async () => {
      calls.push('output');
      return expected;
    },
    livePfPolicy: async () => {
      calls.push('policy');
      return policy.promise;
    },
    checkPfEffects: async (actualOwner: unknown, actualAgent: unknown) => {
      assert.deepEqual(actualOwner, owner);
      assert.deepEqual(actualAgent, agent);
      calls.push('effects');
      return effects.promise;
    },
    probeAsOwner: async () => {
      calls.push('probe');
      return 'busy';
    },
  });
  void pending.catch(() => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['output', 'policy']);
  policy.resolve(good());
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['output', 'policy', 'effects']);
  effects.resolve();
  await assert.rejects(pending, { message: 'boundary-pf-busy' });
  assert.deepEqual(calls, ['output', 'policy', 'effects', 'probe']);
});

test('ошибка эффектов закрывает допуск до пробы owner', async () => {
  const { checkLiveBoundary } = require('../../../base/install-platform.js');
  const effects = deferred<void>();
  const calls: string[] = [];
  const pending = checkLiveBoundary(
    'synthetic-key',
    { name: 'synthetic', uid: 503, gid: 20 },
    { uid: 501, gid: 20 },
    {
      output: async () => expected,
      livePfPolicy: async () => good(),
      checkPfEffects: async () => {
        calls.push('effects');
        return effects.promise;
      },
      probeAsOwner: async () => {
        calls.push('probe');
        return 'busy';
      },
    },
  );
  void pending.catch(() => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['effects']);
  effects.reject(Error('boundary-pf'));
  await assert.rejects(pending);
  assert.deepEqual(calls, ['effects']);
});

test('неполный набор PF не запускает сетевые эффекты', async () => {
  const { checkLiveBoundary } = require('../../../base/install-platform.js');
  const calls: string[] = [];
  const live = good();
  live.tables.foliome_cloudflare4.pop();
  await assert.rejects(() =>
    checkLiveBoundary(
      'synthetic-key',
      { name: 'synthetic', uid: 503, gid: 20 },
      { uid: 501, gid: 20 },
      {
        output: async () => expected,
        livePfPolicy: async () => live,
        checkPfEffects: async () => {
          calls.push('effects');
        },
        probeAsOwner: async () => {
          calls.push('probe');
          return 'refused';
        },
      },
    ),
  );
  assert.deepEqual(calls, []);
});

const sshProfile = [
  'listenaddress 127.0.0.1:22',
  'authenticationmethods publickey',
  'authorizedkeysfile /etc/ssh/authorized_keys/%u',
  'authorizedkeyscommand none',
  'permitrootlogin no',
  'passwordauthentication no',
  'kbdinteractiveauthentication no',
  'disableforwarding yes',
  'permituserenvironment no',
  'permituserrc no',
  'hostkey /etc/ssh/ssh_host_ed25519_key',
  'hostkeyalgorithms ssh-ed25519',
  'allowusers synthetic@127.0.0.1 dev@127.0.0.1',
].join('\n');

for (const [name, scannedKey, accepted] of [
  ['совпадающий ключ', 'ssh-ed25519 synthetic-key', true],
  ['другой ключ', 'ssh-ed25519 wrong-key', false],
  ['дубликат ключа', 'ssh-ed25519 synthetic-key\n127.0.0.1 ssh-ed25519 synthetic-key', false],
] as const) {
  test(`живая проверка SSH: ${name}`, async () => {
    // Capture a spawn guard at module load so an unmocked SSH command cannot run.
    const childProcess = require('node:child_process') as typeof import('node:child_process');
    const modulePath = require.resolve('../../../base/install-platform.js');
    const previous = require.cache[modulePath];
    const spawn = childProcess.spawn;
    delete require.cache[modulePath];
    let checkLiveBoundary;
    try {
      childProcess.spawn = (() => {
        throw Error('unexpected external command');
      }) as typeof childProcess.spawn;
      ({ checkLiveBoundary } = require(modulePath));
    } finally {
      childProcess.spawn = spawn;
      if (previous) require.cache[modulePath] = previous;
      else delete require.cache[modulePath];
    }

    const calls: Array<{ program: string; args: string[] }> = [];
    const deps = {
      output: async (program: string, args: string[]) => {
        calls.push({ program, args });
        if (program === '/sbin/pfctl') return expected;
        if (program === '/usr/sbin/sshd') return sshProfile;
        if (program === '/usr/bin/ssh-keyscan') {
          const banner = args.includes('-q') ? '' : '# 127.0.0.1:22 SSH-2.0-synthetic\n';
          return banner + '127.0.0.1 ' + scannedKey;
        }
        throw Error('unexpected command');
      },
      livePfPolicy: async () => good(),
      checkPfEffects: async () => {},
      probeAsOwner: async () => 'refused',
    };
    const result = checkLiveBoundary(
      'ssh-ed25519 synthetic-key',
      { name: 'synthetic', uid: 503, gid: 20 },
      { uid: 501, gid: 20 },
      deps,
    );
    if (accepted) assert.deepEqual(await result, good());
    else await assert.rejects(result, { message: 'boundary-refused' });
    assert.deepEqual(calls.slice(1), [
      { program: '/usr/sbin/sshd', args: ['-T', '-f', '/private/etc/ssh/sshd_config'] },
      {
        program: '/usr/bin/ssh-keyscan',
        args: ['-q', '-T', '3', '-t', 'ed25519', '127.0.0.1'],
      },
    ]);
  });
}
