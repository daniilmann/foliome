const assert = require('node:assert/strict');
const fs = require('node:fs/promises') as typeof import('node:fs/promises');
const { writeSync } = require('node:fs') as typeof import('node:fs');
const os = require('node:os') as typeof import('node:os');
const path = require('node:path') as typeof import('node:path');
const { createHash } = require('node:crypto') as typeof import('node:crypto');
const { test } = require('node:test') as typeof import('node:test');
const { native, pfReference } = require('../../../base/pf-reference.js');
const { applyBootBoundary, installationJournal } = require('../../../base/install-transaction.js');

const boot = 'bc61641e-a638-4d80-8c66-da0c20c137c6';
const newBoot = 'cc61641e-a638-4d80-8c66-da0c20c137c6';
const helper = Buffer.from('fixture helper');
const sha = 'a'.repeat(40);
const token = '1234567812345678\n';
const different = '8765432187654321\n';

async function fixture(t: import('node:test').TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const calls: string[] = [];
  const references = new Map([['foreign', different]]);
  const flag = { interrupt: '', gone: true, lookup: token };
  const record = () => fs.readFile(path.join(directory, 'record.json'), 'utf8').then(JSON.parse);
  const make = (currentBoot = boot) =>
    pfReference({
      directory,
      boot: currentBoot,
      sha,
      helperSha: createHash('sha256').update(helper).digest('hex'),
      async call(
        _binary: string,
        args: string[],
        opts: { witness?: number; grant?: (line: string, pid: number) => Promise<string> } = {},
      ) {
        const [action, operation] = args;
        calls.push(action);
        const result = (code: number) => ({ code, stdout: '' });
        if (action === 'process-gone') {
          assert.match(operation, /^(601|602)$/);
          return result(flag.gone ? 0 : 75);
        }
        if (action === 'find-reference') {
          assert.equal(args[2], '601');
          assert.equal(args[3], '1760000000');
          if (!references.has(operation)) return result(66);
          if (opts.witness === undefined) throw Error('missing fixture witness');
          writeSync(opts.witness, flag.lookup, 0, 'latin1');
          return result(0);
        }
        if (opts.grant === undefined) throw Error('missing fixture grant');
        assert.match(operation, /^f[0-9a-f]{14}$/);
        if (action === 'acquire') {
          assert.equal((await record()).phase, 'reserved');
          if (flag.interrupt === 'before-grant') return result(75);
          assert.equal(await opts.grant(operation + ' 601 1760000000 0 ' + boot + '\n', 601), 'G');
          const intent = await record();
          assert.equal(intent.phase, 'acquire');
          assert.equal(intent.acquirer.pid, 601);
          assert.equal(intent.sha, sha);
          references.set(operation, token);
          if (flag.interrupt === 'after-grant') return result(75);
          if (opts.witness === undefined) throw Error('missing fixture witness');
          writeSync(opts.witness, token, null, 'latin1');
          return result(0);
        }
        assert.equal(action, 'release');
        assert.equal(await opts.grant(operation + ' 602 1760000001 1 ' + boot + '\n', 602), token);
        assert.equal((await record()).phase, 'release');
        assert.equal(references.get(operation), token);
        references.delete(operation);
        return result(flag.interrupt === 'after-release' ? 75 : 0);
      },
    });
  return { make, calls, flag, references, record, directory };
}

test('записывает намерение до разрешения и удерживает ровно одну свою ссылку', async (t) => {
  const { make, calls, references, record } = await fixture(t);
  await make().ensure(helper);
  assert.equal((await record()).phase, 'active');
  assert.equal(JSON.stringify(await record()).includes(token.trim()), false);
  assert.equal(await make().observe(), true);
  await make().ensure(helper);
  assert.equal(calls.filter((name) => name === 'acquire').length, 1);
  await make().release();
  await make().release();
  assert.equal(calls.filter((name) => name === 'release').length, 1);
  assert.deepEqual([...references], [['foreign', different]]);
});

test('при обрыве до разрешения завершает восстановление без обращения к PF', async (t) => {
  const { make, calls, flag, record } = await fixture(t);
  flag.interrupt = 'before-grant';
  await assert.rejects(() => make().ensure(helper), /restore-failed/);
  assert.equal((await record()).phase, 'reserved');
  await make().release();
  assert.deepEqual(calls, ['acquire']);
});

test('при обрыве после разрешения проверяет завершение процесса и восстанавливает ссылку', async (t) => {
  const { make, calls, flag, record } = await fixture(t);
  flag.interrupt = 'after-grant';
  await assert.rejects(() => make().ensure(helper), /restore-failed/);
  assert.equal((await record()).phase, 'acquire');
  flag.gone = false;
  await assert.rejects(() => make().release(), /restore-failed/);
  assert.deepEqual(calls, ['acquire', 'process-gone']);
  flag.gone = true;
  await make().release();
  assert.equal(calls.filter((name) => name === 'release').length, 1);
});

test('обрыв после снятия ссылки не вызывает повторное снятие', async (t) => {
  const { make, calls, flag, references, record } = await fixture(t);
  await make().ensure(helper);
  flag.interrupt = 'after-release';
  await assert.rejects(() => make().release(), /restore-failed/);
  assert.equal((await record()).phase, 'release');
  assert.deepEqual([...references], [['foreign', different]]);
  await make().release();
  assert.equal(calls.filter((name) => name === 'release').length, 1);
});

test('не снимает подставленный токен и запись прошлой загрузки', async (t) => {
  const { make, calls, flag, references } = await fixture(t);
  await make().ensure(helper);
  flag.lookup = different;
  await assert.rejects(() => make().release(), /restore-failed/);
  const count = calls.length;
  assert.equal(await make(newBoot).observe(), false);
  await make(newBoot).release();
  assert.equal(calls.length, count);
  assert.equal(references.size, 2);
  assert.equal(references.get('foreign'), different);
  assert.equal(calls.includes('release'), false);
});

test('журнал сохраняет откат PF до восстановления системных файлов', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-tx-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'managed');
  await fs.writeFile(target, 'before');
  const journal = installationJournal(directory, async (file: string) =>
    assert.equal(file, target),
  );
  const tx = await journal.begin();
  await tx.external({ operation: 'pf' });
  await tx.replace(
    target,
    (file: string) => fs.writeFile(file, 'after'),
    () => {},
  );
  await assert.rejects(
    () =>
      journal.recover(
        () => {},
        undefined,
        async () => {
          assert.equal(await fs.readFile(target, 'utf8'), 'after');
          throw Error('PF uncertain');
        },
      ),
    /PF uncertain/,
  );
  assert.equal(await fs.readFile(target, 'utf8'), 'after');
  await journal.recover(
    async () => {
      assert.equal(await fs.readFile(target, 'utf8'), 'before');
    },
    undefined,
    async (expected: unknown) => {
      assert.deepEqual(expected, { operation: 'pf' });
      assert.equal(await fs.readFile(target, 'utf8'), 'after');
    },
  );
  assert.equal(await fs.readFile(target, 'utf8'), 'before');
});

test('системный откат завершён, пока компенсация владельца ждёт повтора', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-owner-tx-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'managed');
  const initial = { sha, ownerUid: 501, preexisting: false };
  await fs.writeFile(target, 'before');
  const journal = installationJournal(directory, async (file: string) =>
    assert.equal(file, target),
  );
  const tx = await journal.begin(undefined, initial);
  await tx.replace(
    target,
    (file: string) => fs.writeFile(file, 'after'),
    () => {},
  );
  await assert.rejects(() => journal.recover(() => {}), /restore-failed/);
  assert.equal(await fs.readFile(target, 'utf8'), 'after');
  await assert.rejects(
    () =>
      journal.recover(
        () => {},
        undefined,
        async () => {},
        async (saved: unknown, committed: boolean) => {
          assert.deepEqual(saved, initial);
          assert.equal(committed, false);
          assert.equal(await fs.readFile(target, 'utf8'), 'before');
          throw Error('owner unavailable');
        },
      ),
    /owner unavailable/,
  );
  await fs.stat(path.join(directory, 'pending.json'));
  await journal.recover(
    () => {},
    undefined,
    async () => {
      throw Error('completed system rollback was repeated');
    },
    async () => assert.equal(await fs.readFile(target, 'utf8'), 'before'),
  );
  await assert.rejects(() => fs.stat(path.join(directory, 'pending.json')), { code: 'ENOENT' });
});

test('загрузка отзывает старую квитанцию и сохраняет новую только после локальной проверки', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-boot-tx-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'boot.json');
  const fence = path.join(directory, 'fence');
  const journal = installationJournal(directory, async (file: string) =>
    assert.equal(file, target),
  );
  const installed = {
    fence: () => fs.writeFile(fence, '', { flag: 'wx' }),
    revoke: () => fs.rm(target, { force: true }),
    journal,
    async settle() {
      await journal.recover(() => {});
      await fs.unlink(fence);
    },
  };
  await fs.writeFile(target, 'old receipt');
  await assert.rejects(
    () =>
      applyBootBoundary(installed, async () => {
        await fs.stat(fence);
        await assert.rejects(() => fs.stat(target), { code: 'ENOENT' });
        throw Error('local check');
      }),
    /local check/,
  );
  await assert.rejects(() => fs.stat(target), { code: 'ENOENT' });
  await applyBootBoundary(
    installed,
    async (tx: Awaited<ReturnType<ReturnType<typeof installationJournal>['begin']>>) => {
      await fs.stat(fence);
      await tx.replace(
        target,
        (name: string) => fs.writeFile(name, 'verified local boundary'),
        () => {},
      );
    },
  );
  assert.equal(await fs.readFile(target, 'utf8'), 'verified local boundary');
  await assert.rejects(() => fs.stat(fence), { code: 'ENOENT' });
});

test('обрыв после удаления бинарника оставляет допустимую завершённую фазу', async (t) => {
  const { make, calls, record, directory, references } = await fixture(t);
  await make().ensure(helper);
  const previous = await record();
  assert.equal(previous.phase, 'active');
  references.delete(previous.operation);
  await fs.writeFile(
    path.join(directory, 'record.json'),
    JSON.stringify({ ...previous, phase: 'empty' }),
  );
  await fs.unlink(path.join(directory, previous.operation));
  const before = calls.length;
  await make().release();
  assert.equal(calls.length, before);
  await assert.rejects(record, { code: 'ENOENT' });
  assert.deepEqual([...references], [['foreign', different]]);
});

test('реальный дочерний процесс без рукопожатия теряет допуск по watchdog', async () => {
  let granted = false;
  await assert.rejects(
    () =>
      native('/bin/sleep', ['20'], {
        timeoutMs: 25,
        grant: async () => {
          granted = true;
          return 'G';
        },
      }),
    /restore-failed/,
  );
  assert.equal(granted, false);
});

test('принимает подтверждённый legacy executor без смены пароля или домашней папки', async (t) => {
  const { executorInstaller } = require('../../../base/install-platform.js');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-executor-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const home = path.join(directory, 'executor');
  await fs.mkdir(home, { mode: 0o700 });
  const info = await fs.stat(home, { bigint: true });
  const identity = {
    uid: 778,
    guid: '11111111-2222-4333-8444-555555555555',
    home: { dev: String(info.dev), ino: String(info.ino) },
  };
  const agent = { ...identity, home, gid: 20, name: 'executor', shell: '/bin/sh' };
  const mutate = () => {
    throw Error('existing account was modified');
  };
  const ports = {
    exists: async () => true,
    validate: async () => agent,
    identity: async () => agent,
    checkParents: async () => {},
    checkAcl: async () => {},
    available: mutate,
    create: mutate,
    password: mutate,
    publishHome: mutate,
    ownHome: mutate,
  };
  const install = executorInstaller(directory, {
    home,
    uid: process.getuid?.(),
    // The receipt inherits its group from the temporary parent directory on macOS.
    gid: (await fs.stat(directory)).gid,
    effects: ports,
  });
  const owner = { uid: 501 };
  await assert.rejects(() => install.prepare(sha, owner), /boundary-account/);
  await assert.rejects(
    () =>
      install.prepare(sha, owner, { ...identity, guid: '22222222-2222-4333-8444-555555555555' }),
    /boundary-account/,
  );
  await assert.rejects(
    () => install.prepare(sha, owner, { ...identity, home: { ...identity.home, ino: '1' } }),
    /boundary-account/,
  );
  assert.deepEqual(await install.prepare(sha, owner, identity), agent);
  const receipt = path.join(directory, 'executor-progress.json');
  const progress = JSON.parse(await fs.readFile(receipt, 'utf8'));
  assert.deepEqual(progress, { ...identity, sha, ownerUid: owner.uid, passwordSet: true });
  assert.deepEqual(await install.prepare(sha, owner, identity), agent);
  assert.deepEqual(await fs.readFile(receipt, 'utf8').then(JSON.parse), progress);
  await install.finish({ initialSha: sha, ownerUid: owner.uid }, agent);
  await assert.rejects(() => fs.stat(receipt), { code: 'ENOENT' });
  assert.deepEqual(await fs.stat(home, { bigint: true }).then((s) => s.ino), info.ino);
});
