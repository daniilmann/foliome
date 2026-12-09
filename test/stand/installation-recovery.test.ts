const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { readFileSync }: typeof import('node:fs') = require('node:fs');
const { join }: typeof import('node:path') = require('node:path');
const { DatabaseSync }: typeof import('node:sqlite') = require('node:sqlite');
const { test }: typeof import('node:test') = require('node:test');
const { digest, final, interrupted, original, originalBase, prepared, put, rootStand, workerPath } =
  require('./support/worker-release-root.ts') as import('./support/worker-release-root.ts').RootStandSupport;
type Stand = import('./support/worker-release-root.ts').Stand;

const transitions = [
  { base: originalBase, source: original, previous: null, target: prepared, kind: 'update' },
  { base: prepared, source: prepared, previous: original, target: final, kind: 'update' },
  { base: prepared, source: prepared, previous: original, target: original, kind: 'previous' },
  { base: final, source: final, previous: prepared, target: prepared, kind: 'previous' },
] as const;

async function checkBoot(f: Stand, sha: string) {
  const { matchesBootEvidence } = require('../../base/install-platform.js');
  const evidence = await f.json(f.bootFile);
  assert.equal(evidence.bootId, f.bootId());
  assert.equal(evidence.sha, sha);
  assert.equal(matchesBootEvidence(evidence, await f.json(f.authority), f.bootId()), true);
  assert.equal(await f.exists(f.fence), false);
  assert.equal(await f.exists(f.pending), false);
}

test('the installed launcher instance stays locked while boot and recovery overlap', async (t) => {
  for (const [index, transition] of transitions.entries()) {
    for (const order of ['launcher first', 'boot first'] as const) {
      await t.test(`${transition.kind} ${index + 1}, ${order}`, { timeout: 20000 }, async (t) => {
        const f = await rootStand(t, true);
        const { base, source, previous, target, kind } = transition;
        await f.seeded(base, source, previous);
        const handoff = await f.handoff(target, kind);
        const committed = index % 2 === 1;
        await interrupted(f, handoff, committed ? 'after' : 'before');
        const priorBoot = await f.json(f.bootFile);
        f.reboot();
        const dialog = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<boolean>();
        const bootCheck = Promise.withResolvers<void>();
        const finishBoot = Promise.withResolvers<void>();
        const contended = Promise.withResolvers<void>();
        const cancelObserved = Promise.withResolvers<void>();
        let confirmations = 0;
        let passwords = 0;
        const cancelDuringBoot = order === 'boot first' && index === 2;
        let canceled = false;
        f.hooks({
          beforeBootCheck: async () => {
            bootCheck.resolve();
            await finishBoot.promise;
          },
          onSystemContention: contended.resolve,
          beforeOwnerFence: async () => {
            if (canceled) cancelObserved.resolve();
          },
        });
        const boot = () => f.installer.restoreBootBoundary();
        let loading = order === 'boot first' ? boot() : undefined;
        if (loading) await Promise.race([bootCheck.promise, loading]);
        f.logIn();
        const launched = f.launch(
          async () => {
            confirmations++;
            dialog.resolve();
            return answer.promise;
          },
          async (sha, confirmation) => {
            const { askAdministrator } = require('../../base/launcher.js');
            await askAdministrator(
              sha,
              async (tool: string, args: string[]) => {
                passwords++;
                assert.equal(tool, '/usr/bin/osascript');
                assert.match(args[1], /with timeout of 600 seconds/);
                assert.ok(args[1].includes(`${sha} --recover=${confirmation}`));
                await f.recover(sha, confirmation);
                return { stdout: 'ok' };
              },
              confirmation,
            );
          },
        );
        try {
          await Promise.race([dialog.promise, launched]);
          assert.equal(confirmations, 1);
          const activationLease = new DatabaseSync(join(f.data, 'activation.json.lease.sqlite'));
          try {
            activationLease.exec('BEGIN EXCLUSIVE');
          } finally {
            activationLease.close();
          }
          const launcherLease = new DatabaseSync(join(f.data, 'launcher.lease.sqlite'));
          try {
            assert.throws(() => launcherLease.exec('BEGIN EXCLUSIVE'), { errcode: 5 });
          } finally {
            launcherLease.close();
          }
          await assert.rejects(
            f.launch(
              async () => assert.fail(),
              async () => assert.fail(),
            ),
            /busy/,
          );
          loading ??= boot();
          await Promise.race([bootCheck.promise, loading]);
          assert.equal((await f.json(f.bootFile)).bootId, priorBoot.bootId);
          assert.equal(await f.exists(f.fence), true);
          assert.deepEqual(f.observe().recoveries, [handoff]);
          if (cancelDuringBoot) {
            canceled = true;
            answer.resolve(false);
            await Promise.race([cancelObserved.promise, launched]);
            assert.equal(await f.exists(f.fence), true);
          } else if (order === 'boot first') {
            answer.resolve(true);
            await Promise.race([contended.promise, launched]);
            assert.equal(f.observe().systemContentions, 1);
          }
        } finally {
          finishBoot.resolve();
          try {
            if (loading) await loading;
          } finally {
            // Both a cancellation and an acceptance after boot completed must reconcile.
            answer.resolve(committed);
          }
        }
        assert.equal(await launched, true);
        assert.equal(passwords, order === 'boot first' && !cancelDuringBoot ? 1 : 0);
        assert.equal(confirmations, 1);
        const outcome = await f.json(f.transitionResult);
        assert.deepEqual(outcome.handoff, handoff);
        assert.equal(outcome.phase, 'complete');
        assert.equal(outcome.committed, committed);
        assert.equal(f.state().current, committed ? target : source);
        assert.equal(f.observe().commits, Number(committed));
        await checkBoot(f, committed ? target : base);
      });
    }
  }
});

test('boot joins an administrative recovery that holds the system lock first', async (t) => {
  const f = await rootStand(t, true);
  await f.seeded(prepared, prepared, original);
  const handoff = await f.handoff(final);
  await interrupted(f, handoff, 'after');
  f.reboot();
  f.logIn();
  const dialog = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<boolean>();
  const applying = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const contended = Promise.withResolvers<void>();
  let passwords = 0;
  f.hooks({
    beforeBootCheck: async () => {
      applying.resolve();
      await finish.promise;
    },
    onSystemContention: contended.resolve,
  });
  const launched = f.launch(
    async () => {
      dialog.resolve();
      return answer.promise;
    },
    async (sha, confirmation) => {
      passwords++;
      await f.recover(sha, confirmation);
    },
  );
  const previous = f.observe().boundaries;
  let loading: Promise<void> | undefined;
  try {
    await Promise.race([dialog.promise, launched]);
    answer.resolve(true);
    await Promise.race([applying.promise, launched]);
    await assert.rejects(
      f.launch(
        async () => assert.fail(),
        async () => assert.fail(),
      ),
      /busy/,
    );
    loading = f.installer.restoreBootBoundary();
    await Promise.race([contended.promise, loading]);
    assert.equal(f.observe().systemContentions, 1);
    assert.equal(await f.exists(f.fence), true);
  } finally {
    answer.resolve(false);
    finish.resolve();
  }
  assert.equal(await launched, true);
  await loading;
  assert.equal(passwords, 1);
  assert.equal(f.observe().boundaries, previous + 1);
  assert.deepEqual(f.observe().recoveries, [handoff]);
  assert.equal(f.observe().commits, 1);
  assert.equal((await f.json(f.transitionResult)).phase, 'complete');
  await checkBoot(f, final);
});

test('launcher rechecks the completed pair if the fence is gone before confirmation', async (t) => {
  for (const completed of [true, false]) {
    await t.test(
      completed ? 'verified boot outcome' : 'missing fence with stale evidence',
      async (t) => {
        const f = await rootStand(t, true);
        await f.seeded(prepared, prepared, original);
        const handoff = await f.handoff(final);
        await interrupted(f, handoff, 'after');
        f.reboot();
        const atConfirmation = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        let reads = 0;
        let prompts = 0;
        f.hooks({
          beforeOwnerFence: async () => {
            if (++reads !== 2) return;
            atConfirmation.resolve();
            await resume.promise;
          },
        });
        f.logIn();
        const launched = f.launch(
          async () => {
            prompts++;
            return false;
          },
          async () => {
            prompts++;
          },
        );
        try {
          await Promise.race([atConfirmation.promise, launched]);
          assert.equal(reads, 2);
          if (completed) await f.installer.restoreBootBoundary();
          else await require('node:fs/promises').unlink(f.fence);
        } finally {
          resume.resolve();
        }
        if (completed) {
          assert.equal(await launched, true);
          await checkBoot(f, final);
        } else {
          await assert.rejects(launched, /restore-failed/);
          assert.equal(await f.exists(f.transitionResult), false);
          assert.notEqual((await f.json(f.bootFile)).bootId, f.bootId());
        }
        assert.equal(prompts, 0);
      },
    );
  }
});

async function inherit(f: Stand, committed: boolean) {
  if (committed) {
    const info = await f.json(f.authority);
    const evidence = await f.json(f.bootFile);
    delete info.workerDigest;
    delete info.transition;
    delete evidence.workerDigest;
    delete evidence.planner;
    await put(f.physical(f.authority), JSON.stringify(info), 0o644);
    await put(f.physical(f.bootFile), JSON.stringify(evidence), 0o644);
  }
  await put(f.physical(f.fence), '', 0o644);
}

test('legacy recovery verifies complete wrapper bytes for the restored system SHA', async (t) => {
  for (const [committed, changed] of [
    [false, false],
    [false, true],
    [true, true],
  ] as const) {
    await t.test(
      `${committed ? 'target' : 'source'}, ${changed ? 'changed' : 'matching'}`,
      async (t) => {
        const f = await rootStand(t);
        await f.seeded(originalBase, original, null);
        const handoff = await f.handoff(prepared);
        await interrupted(f, handoff, committed ? 'after' : 'before');
        await inherit(f, committed);
        const base = committed ? prepared : originalBase;
        const wrapper = Buffer.from(f.expectedPlan(base, false).worker.content);
        let changedInode: number | undefined;
        async function change() {
          changedInode = (await f.lstat(workerPath)).ino;
          await put(
            f.physical(workerPath),
            Buffer.concat([wrapper, Buffer.from('# fixture difference\n')]),
            0o755,
          );
          assert.equal((await f.lstat(workerPath)).ino, changedInode);
        }
        if (changed) {
          if (committed) await change();
          else f.hooks({ wrote: change });
        }
        f.reboot();
        const before = f.observe().boundaries;
        if (changed) {
          await assert.rejects(f.installer.restoreBootBoundary(), /restore-failed/);
          assert.ok(changedInode);
          assert.equal(await f.exists(f.transitionResult), false);
          assert.equal(await f.exists(f.fence), true);
          assert.equal(f.observe().boundaries, before);
        } else {
          await f.installer.restoreBootBoundary();
          assert.equal(f.state().current, original);
          assert.equal((await f.json(f.authority)).sha, originalBase);
          assert.deepEqual(await f.read(workerPath), wrapper);
          assert.equal((await f.json(f.transitionResult)).worker, digest(wrapper));
          assert.deepEqual((await f.json(f.transitionResult)).handoff, handoff);
          await checkBoot(f, originalBase);
        }
      },
    );
  }
});

test('the chosen application inventory is checked before completion', async (t) => {
  for (const committed of [false, true]) {
    await t.test(committed ? 'target inventory' : 'source inventory', async (t) => {
      const f = await rootStand(t, true);
      await f.seeded(originalBase, original, null);
      const handoff = await f.handoff(prepared);
      await interrupted(f, handoff, committed ? 'after' : 'before');
      const active = committed ? prepared : original;
      const entry = join(
        f.owner.home,
        'Library/Application Support/Foliome/app/releases',
        active,
        'core/system-entrypoint.ts',
      );
      const accepted = await f.read(join(f.data, 'accepted', active + '.json'));
      const bytes = await f.read(entry);
      await put(entry, '// synthetic file with different inventory bytes\n');
      f.reboot();
      const prior = f.observe().boundaries;
      const checks = f.observe().inventories.length;
      await assert.rejects(f.installer.restoreBootBoundary(), /restore-failed/);
      assert.deepEqual(f.observe().inventories.slice(checks), [active]);
      assert.deepEqual(await f.read(join(f.data, 'accepted', active + '.json')), accepted);
      assert.equal(await f.exists(f.transitionResult), false);
      assert.equal(await f.exists(f.fence), true);
      assert.equal(f.observe().boundaries, prior);
      assert.deepEqual(f.observe().finishes, []);
      await put(entry, bytes);
      await f.installer.restoreBootBoundary();
      assert.equal((await f.json(f.transitionResult)).phase, 'complete');
      await checkBoot(f, committed ? prepared : originalBase);
    });
  }
});

test('the first committed installation records its phase before journal cleanup', async (t) => {
  for (const loss of ['before fence', 'after fence', 'after cleanup', 'empty fence'] as const) {
    await t.test(loss, async (t) => {
      const f = await rootStand(t);
      await f.initializer(prepared);
      f.hooks({
        afterPublish(file) {
          if (file !== f.pending) return;
          const journal = JSON.parse(readFileSync(f.physical(file), 'utf8'));
          if (!journal.committed) return;
          f.hooks({ interrupted: true });
          throw Error('loss after initial commit');
        },
      });
      await assert.rejects(f.install(prepared, true), /restore-failed/);
      assert.deepEqual(f.state(), { current: prepared, previous: null });
      assert.equal((await f.json(f.pending)).committed, true);
      assert.equal((await f.lstat(f.fence)).size, 0);
      const receipt = digest(await f.read(f.authority));
      const priorBoot = (await f.json(f.bootFile)).bootId;
      const { boundaries } = f.observe();
      f.reboot();
      let reached = 0;
      const stop = () => {
        reached++;
        throw Error('loss during initial settlement');
      };
      f.hooks({
        beforePublish(file) {
          if (file === f.fence && loss === 'before fence') stop();
        },
        afterPublish(file) {
          if (file === f.fence && loss === 'after fence') stop();
        },
        afterUnlink(file) {
          if (file === f.pending && (loss === 'after cleanup' || loss === 'empty fence')) stop();
        },
      });
      await assert.rejects(f.installer.restoreBootBoundary(), /restore-failed/);
      assert.equal(reached, 1);
      assert.equal(await f.exists(f.pending), loss === 'before fence' || loss === 'after fence');
      if (loss === 'before fence') assert.equal((await f.lstat(f.fence)).size, 0);
      else assert.deepEqual(await f.json(f.fence), { boot: true, initialReceipt: receipt });
      assert.equal((await f.json(f.bootFile)).bootId, priorBoot);
      assert.equal(f.observe().boundaries, boundaries);
      f.hooks({});
      f.reboot();
      if (loss === 'empty fence') {
        await put(f.physical(f.fence), '', 0o644);
        await assert.rejects(f.installer.restoreBootBoundary(), /restore-failed/);
        f.logIn();
        await assert.rejects(f.install(prepared, true), /restore-failed/);
        assert.equal(await f.exists(f.pending), false);
        assert.equal((await f.lstat(f.fence)).size, 0);
        assert.equal((await f.json(f.bootFile)).bootId, priorBoot);
        assert.equal(f.observe().boundaries, boundaries);
        return;
      }
      await f.installer.restoreBootBoundary();
      await checkBoot(f, prepared);
      assert.equal(f.observe().boundaries, boundaries + 1);
      assert.equal(f.observe().initialFinishes, loss === 'before fence' ? 2 : 1);
      assert.equal(digest(await f.read(f.authority)), receipt);
    });
  }
});

export type {};
