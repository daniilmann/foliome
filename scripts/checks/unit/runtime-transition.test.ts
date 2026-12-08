const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');

const {
  assertNetworkRecoveryPfDelta,
  recoveryAuthorityPhase,
  recoveryPhase,
  recoveryPolicy,
  requireRecoveryHandoff,
}: {
  assertNetworkRecoveryPfDelta: (previous: string, next: string) => void;
  recoveryAuthorityPhase: (
    state: { sha: string; initialSha: string; version: string },
    sha: string,
    version: string,
    pending: boolean,
    from: string,
  ) => 'prepare' | 'resume' | 'complete';
  recoveryPhase: (
    state: { sha: string; initialSha: string; version: string },
    sha: string,
    version: string,
    pending: boolean,
    from?: string,
  ) => 'prepare' | 'resume' | 'complete';
  recoveryPolicy: (from: string) => Readonly<{
    initialSha: string;
    sourceSha: string;
    sourceVersion: string;
    activeSha: string;
    activeVersion: string;
  }>;
  requireRecoveryHandoff: (
    handoff: unknown,
    policy: ReturnType<typeof recoveryPolicy>,
    target: string,
    targetVersion: string,
  ) => void;
} = require('../../../base/installation-release.js');

const from = 'd9a712c05abf8f92f5824b61ef84b1764ef8b812';
const target = '7'.repeat(40);
const unrelated = '8'.repeat(40);
const current = { sha: from, initialSha: from, version: '1.0.16' };

test('разовый переход принимает только исходный выпуск и различает восстановление и завершение', () => {
  const complete = { ...current, sha: target, version: '1.0.17' };
  assert.equal(recoveryPhase(current, target, '1.0.17', false), 'prepare');
  assert.equal(recoveryPhase(current, target, '1.0.17', true), 'resume');
  assert.equal(recoveryPhase(complete, target, '1.0.17', true), 'resume');
  assert.equal(recoveryPhase(complete, target, '1.0.17', false), 'complete');
  for (const state of [
    { ...current, initialSha: unrelated },
    { ...current, sha: unrelated },
    { ...current, version: '1.0.15' },
    { ...complete, version: '1.0.18' },
  ]) {
    assert.throws(() => recoveryPhase(state, target, '1.0.17', false), /boundary-state/);
  }
  assert.throws(() => recoveryPhase(current, from, '1.0.17', true), /boundary-state/);
  assert.throws(() => recoveryPhase(current, target, '1.0.16', false), /boundary-state/);
  assert.throws(() => recoveryPhase(current, '../other', '1.0.17', false), /boundary-state/);
  assert.throws(() => recoveryPhase(current, target, '01.0.17', false), /boundary-state/);
});

const networkSource = '2899de2966a9f245eeebbbddab6171aea3c4cff6';
const networkActive = {
  initialSha: from,
  sha: 'c2563d379dc802c0fb3d0ec6bc34b6ba6659f36c',
  version: '1.0.23',
};
const networkVersion = '1.0.24';

test('сетевой переход регистрирует точный неизменяемый профиль доверия', () => {
  const policy = recoveryPolicy(networkSource);
  assert.deepEqual(policy, {
    initialSha: from,
    sourceSha: networkSource,
    sourceVersion: '1.0.17',
    activeSha: networkActive.sha,
    activeVersion: networkActive.version,
  });
  assert.ok(Object.isFrozen(policy));
  assert.throws(() => recoveryPolicy(unrelated));
});

test('сетевой переход различает подготовку, восстановление и завершение', () => {
  const complete = { ...networkActive, sha: target, version: networkVersion };
  assert.equal(
    recoveryPhase(networkActive, target, networkVersion, false, networkSource),
    'prepare',
  );
  assert.equal(recoveryPhase(networkActive, target, networkVersion, true, networkSource), 'resume');
  assert.equal(recoveryPhase(complete, target, networkVersion, true, networkSource), 'resume');
  assert.equal(recoveryPhase(complete, target, networkVersion, false, networkSource), 'complete');
});

test('сетевой переход отклоняет смешанную идентичность и другую версию назначения', () => {
  for (const [state, version, source] of [
    [current, networkVersion, networkSource],
    [{ ...networkActive, initialSha: networkSource }, networkVersion, networkSource],
    [{ ...networkActive, sha: networkSource }, networkVersion, networkSource],
    [{ ...networkActive, version: '1.0.17' }, networkVersion, networkSource],
    [networkActive, networkVersion, from],
    [networkActive, '1.0.25', networkSource],
  ] as const) {
    assert.throws(() => recoveryPhase(state, target, version, false, source), /boundary-state/);
  }
});

function pfAnchor(ipv4: string, ipv6 = '2001:db8::/32') {
  return [
    `table <foliome_cloudflare4> const { ${ipv4} }`,
    `table <foliome_cloudflare6> const { ${ipv6} }`,
    'block return in quick on ! lo0 proto tcp from any to any port 22',
    'block return in quick on lo0 inet proto tcp from ! 127.0.0.1 to any port 22',
    'block return in quick on lo0 inet proto tcp from any to ! 127.0.0.1 port 22',
    'block return in quick on lo0 inet6 proto tcp from any to any port 22',
    'block return-rst in quick on lo0 inet proto tcp from any to 127.0.0.1 port 49151',
    'pass out quick on lo0 inet proto tcp from 127.0.0.1 to 127.0.0.1 port 49151 user 503 no state',
    'pass out quick inet proto tcp from any to <foliome_cloudflare4> port 443 user 503 keep state',
    'pass out quick inet6 proto tcp from any to <foliome_cloudflare6> port 443 user 503 keep state',
    'block drop out quick proto { tcp, udp } all user 503',
    '',
  ].join('\n');
}

const previousIpv4 = '192.0.2.0/24, 198.51.100.0/24';
const nextIpv4 = `${previousIpv4}, 8.47.69.0/24, 8.6.112.0/24`;

test('сетевой переход принимает полный якорь PF с двумя разрешёнными префиксами', () => {
  assert.doesNotThrow(() =>
    assertNetworkRecoveryPfDelta(pfAnchor(previousIpv4), pfAnchor(nextIpv4)),
  );
});

test('сетевой переход отклоняет лишний префикс и изменение правила вне таблицы IPv4', () => {
  assert.equal(typeof assertNetworkRecoveryPfDelta, 'function');
  const previous = pfAnchor(previousIpv4);
  assert.throws(() =>
    assertNetworkRecoveryPfDelta(previous, pfAnchor(`${nextIpv4}, 203.0.113.0/24`)),
  );
  assert.throws(() =>
    assertNetworkRecoveryPfDelta(previous, pfAnchor(nextIpv4).replace('port 22', 'port 2222')),
  );
});

test('команда восстановления проверяет синтаксис владельца и первого root-входа', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
  const file = 'scripts/runtime-recovery.js';
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  const readme = readFileSync('README.md', 'utf8');
  const fence = String.fromCharCode(96).repeat(3);
  const section = readme.split('## Recover an installed v1.0.16')[1];
  const command = section.split(fence + 'sh\n')[1].split('\n' + fence)[0];
  const body = command.split("<<'FOLIOME'\n")[1].split('\nFOLIOME')[0];
  const root = body.split("<<'ROOT_CHECK'\n")[1].split('\nROOT_CHECK')[0];
  const bindings = "my ($source, $target, $version, $digest) = ('', '', '', '');\n";
  execFileSync('/usr/bin/perl', ['-c', '-e', bindings + root], { stdio: 'pipe' });

  for (const script of [command, body])
    execFileSync('/bin/sh', ['-n'], { input: script, stdio: 'pipe' });
});

test('журнал восстанавливает authority после остановки между переименованиями', async (t) => {
  const fs = require('node:fs/promises') as typeof import('node:fs/promises');
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs');
  const { join } = require('node:path') as typeof import('node:path');
  const { tmpdir } = require('node:os') as typeof import('node:os');
  const { installationJournal } = require('../../../base/install-transaction.js');
  const work = mkdtempSync(join(tmpdir(), 'foliome-recovery-journal-'));
  const authority = join(work, 'installation-release.json');
  const selection = { kind: 'update', current: from, sha: target };
  const original = JSON.stringify({ sha: from });
  try {
    await fs.writeFile(authority, original, { mode: 0o600 });
    const journal = installationJournal(work, async (candidate: string) => {
      assert.equal(candidate, authority);
    });
    const tx = await journal.begin(selection);
    const rename = fs.rename;
    const failure = t.mock.method(fs, 'rename', async (source: string, destination: string) => {
      if (destination === authority) throw Error('interrupted-before-publication');
      await rename(source, destination);
    });
    try {
      await assert.rejects(
        tx.replace(
          authority,
          async (temp: string) => {
            await fs.writeFile(temp, JSON.stringify({ sha: target }), { mode: 0o600 });
          },
          async () => {},
        ),
        /interrupted-before-publication/,
      );
    } finally {
      failure.mock.restore();
    }
    await assert.rejects(fs.lstat(authority), { code: 'ENOENT' });
    await journal.recover(undefined, async (pending: unknown) => {
      assert.deepEqual(pending, selection);
      return false;
    });
    assert.equal(await fs.readFile(authority, 'utf8'), original);
    assert.deepEqual(await fs.readdir(work), ['installation-release.json']);
  } finally {
    await fs.rm(work, { force: true, recursive: true });
  }
});

test('журнал сетевого перехода откатывает или сохраняет границу по маркеру SQLite', async (t) => {
  const fs = require('node:fs/promises') as typeof import('node:fs/promises');
  const { join } = require('node:path') as typeof import('node:path');
  const { tmpdir } = require('node:os') as typeof import('node:os');
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const {
    commitActivation,
    readMarker,
    sameSelection,
  } = require('../../../base/activation-state.js');
  const { installationJournal } = require('../../../base/install-transaction.js');
  const {
    activationCommitted,
    parseHandoff,
    sameRecoveryHandoff,
  } = require('../../../base/install-production.js');
  const { planInstalledSystemInstall } = require('../../../base/system-install-layout.js');

  const baseline = { sha: networkSource, initialSha: from, version: '1.0.17' };
  const candidate = { sha: target, initialSha: from, version: networkVersion };
  const policy = recoveryPolicy(networkSource);
  const originalMarker = { current: networkActive.sha, previous: unrelated };
  const committedMarker = { current: target, previous: networkActive.sha };
  const handoff = parseHandoff({
    kind: 'update',
    ...originalMarker,
    sha: target,
    fromVersion: networkActive.version,
    version: networkVersion,
    workflow: { id: 1, runId: 2, attempt: 1 },
    password: true,
  });
  requireRecoveryHandoff(handoff, policy, target, networkVersion);

  // Full anchor generated by the v1.0.17 planner with the same synthetic UID.
  const oldAnchor = pfAnchor(
    '173.245.48.0/20, 103.21.244.0/22, 103.22.200.0/22, 103.31.4.0/22, 141.101.64.0/18, 108.162.192.0/18, 190.93.240.0/20, 188.114.96.0/20, 197.234.240.0/22, 198.41.128.0/17, 162.158.0.0/15, 104.16.0.0/13, 104.24.0.0/14, 172.64.0.0/13, 131.0.72.0/22',
    '2400:cb00::/32, 2606:4700::/32, 2803:f800::/32, 2405:b500::/32, 2405:8100::/32, 2a06:98c0::/29, 2c0f:f248::/32',
  );
  const key = (byte: number) =>
    'ssh-ed25519 ' +
    Buffer.concat([
      Buffer.from('0000000b7373682d6564323535313900000020', 'hex'),
      Buffer.alloc(32, byte),
    ]).toString('base64');
  const layout = planInstalledSystemInstall({
    sha: target,
    owner: { uid: 501, home: '/fixture/owner' },
    agent: { uid: 503, name: 'executor', home: '/fixture/agent' },
    keys: { owner: key(1), launch: key(2), host: key(3), dev: key(4) },
  });
  assert.equal(layout.ok, true);
  const anchor = layout.plan.files.find(
    ({ path }: { path: string }) => path === '/private/etc/pf.anchors/foliome',
  );
  assert.ok(anchor);
  const newAnchor: string = anchor.content;
  assertNetworkRecoveryPfDelta(oldAnchor, newAnchor);
  assert.throws(() => assertNetworkRecoveryPfDelta(oldAnchor, newAnchor + '\n'), /boundary-pf/);

  const work = await fs.mkdtemp(join(tmpdir(), 'foliome-network-recovery-'));
  t.after(() => fs.rm(work, { force: true, recursive: true }));
  const authority = join(work, 'installation-release.json');
  const pfFile = join(work, 'anchor');
  const dbPath = join(work, 'core.db');
  const pendingFile = join(work, 'pending.json');
  await fs.writeFile(authority, JSON.stringify(baseline));
  await fs.writeFile(pfFile, oldAnchor);
  {
    using db = new DatabaseSync(dbPath);
    db.exec(
      'CREATE TABLE activation_state (id INTEGER PRIMARY KEY CHECK (id = 1), current_sha TEXT NOT NULL, previous_sha TEXT) STRICT',
    );
    db.prepare('INSERT INTO activation_state VALUES (1, ?, ?)').run(
      originalMarker.current,
      originalMarker.previous,
    );
  }

  const journal = () =>
    installationJournal(work, async (file: string) => {
      assert.ok(file === authority || file === pfFile);
    });
  async function stage() {
    const tx = await journal().begin(handoff);
    await tx.replace(
      authority,
      (file: string) => fs.writeFile(file, JSON.stringify(candidate)),
      () => {},
    );
    await tx.replace(
      pfFile,
      (file: string) => fs.writeFile(file, newAnchor),
      () => {},
    );
  }
  function decide(expectedHandoff: unknown) {
    return async (record: unknown) => {
      const selection = parseHandoff(record);
      requireRecoveryHandoff(selection, policy, target, networkVersion);
      if (!sameRecoveryHandoff(selection, expectedHandoff)) throw Error('boundary-state');
      const marker = readMarker(dbPath, true);
      if (sameSelection(marker, selection)) return false;
      if (activationCommitted(marker, selection)) return true;
      throw Error('restore-failed');
    };
  }
  async function verify(
    phase: 'prepare' | 'resume' | 'complete',
    pending: boolean,
    installed: typeof baseline,
    app: typeof networkActive,
    marker: typeof originalMarker,
    pf: string,
  ) {
    const state = JSON.parse(await fs.readFile(authority, 'utf8'));
    assert.deepEqual(state, installed);
    assert.equal(await fs.readFile(pfFile, 'utf8'), pf);
    const observed = readMarker(dbPath);
    assert.deepEqual(observed, marker);
    assert.equal(
      recoveryAuthorityPhase(state, target, networkVersion, pending, networkSource),
      phase,
    );
    assert.equal(
      recoveryPhase(
        { ...app, sha: observed.current },
        target,
        networkVersion,
        pending,
        networkSource,
      ),
      phase,
    );
  }

  await verify('prepare', false, baseline, networkActive, originalMarker, oldAnchor);
  await stage();
  await verify('resume', true, candidate, networkActive, originalMarker, newAnchor);
  const stale = parseHandoff({ ...handoff, workflow: { ...handoff.workflow, attempt: 2 } });
  const pending = await fs.readFile(pendingFile, 'utf8');
  await assert.rejects(journal().recover(undefined, decide(stale)), /boundary-state/);
  assert.equal(await fs.readFile(pendingFile, 'utf8'), pending);
  await verify('resume', true, candidate, networkActive, originalMarker, newAnchor);
  await journal().recover(undefined, decide(handoff));
  await verify('prepare', false, baseline, networkActive, originalMarker, oldAnchor);
  assert.deepEqual((await fs.readdir(work)).sort(), [
    'anchor',
    'core.db',
    'installation-release.json',
  ]);

  await stage();
  {
    using db = new DatabaseSync(dbPath);
    assert.throws(
      () => commitActivation(db, { ...handoff, current: networkSource }, target),
      /state/,
    );
    commitActivation(db, handoff, target);
  }
  // SQLite has committed and closed while the filesystem journal is still pending.
  assert.equal(JSON.parse(await fs.readFile(pendingFile, 'utf8')).committed, false);
  await verify('resume', true, candidate, candidate, committedMarker, newAnchor);
  await journal().recover(undefined, decide(handoff));
  assert.deepEqual((await fs.readdir(work)).sort(), [
    'anchor',
    'core.db',
    'installation-release.json',
  ]);
  // A late interruption can leave the fence even after the journal is gone.
  await verify('resume', true, candidate, candidate, committedMarker, newAnchor);
  await journal().recover(undefined, () =>
    assert.fail('completed journal selected activation again'),
  );
  await verify('complete', false, candidate, candidate, committedMarker, newAnchor);
});

test('только фиксированная внешняя команда выбирает аргументы системного вызова', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
  const readme = readFileSync('README.md', 'utf8');
  const recovery = readme.split('## Recover an installed v1.0.16')[1];
  const start = recovery.indexOf('case "$decision" in');
  assert.ok(start >= 0);
  const dispatch = recovery.slice(start, recovery.indexOf('esac', start) + 'esac'.length);
  assert.ok(dispatch.includes('/usr/bin/sudo --'));
  const shell = [
    'capture() { printf "%s\\n" "$@"; }',
    'decision=$1',
    "root_program='approved fixed code'",
    "script='/approved/private/recovery.js'",
    dispatch.replace('/usr/bin/sudo --', 'capture --'),
  ].join('\n');
  const authorized = spawnSync('/bin/sh', ['-se', '--', 'authorize'], { input: shell });
  assert.equal(authorized.status, 0);
  assert.deepEqual(authorized.stdout.toString().trimEnd().split('\n'), [
    '--',
    '/usr/bin/env',
    '-i',
    '/usr/bin/perl',
    '-e',
    'approved fixed code',
    '--',
    '/approved/private/recovery.js',
  ]);
  const complete = spawnSync('/bin/sh', ['-se', '--', 'complete'], { input: shell });
  assert.equal(complete.status, 0);
  assert.equal(complete.stdout.length, 0);
  for (const verdict of ['', 'authorize extra', 'authorize\ncomplete']) {
    const result = spawnSync('/bin/sh', ['-se', '--', verdict], { input: shell });
    assert.equal(result.status, 1);
    assert.equal(result.stdout.length, 0);
  }
});
