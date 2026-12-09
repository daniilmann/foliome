const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const { join }: typeof import('node:path') = require('node:path');
const { DatabaseSync }: typeof import('node:sqlite') = require('node:sqlite');
const {
  baselineManifest,
  digest,
  foreign,
  interrupted,
  oldPlanner,
  planner,
  put,
  root,
  releaseStand,
  setting,
  workerPath,
} =
  require('./support/worker-release-root.ts') as import('./support/worker-release-root.ts').RootStandSupport;
const { originalBase, original, prepared, final, rootStand } = releaseStand();
type TestContext = import('node:test').TestContext;
type Stand = import('./support/worker-release-root.ts').Stand;
type DatabaseSync = import('node:sqlite').DatabaseSync;

const { verifyNativeArchives } = require('./support/worker-release-transition.ts') as {
  verifyNativeArchives: import('./support/worker-release-transition.ts').VerifyNativeArchives;
};
type ArchivePaths = import('./support/worker-release-transition.ts').ArchivePaths;
const { test }: typeof import('node:test') = require('node:test');
const steps = [
  { label: 'preparation', base: originalBase, from: original, to: prepared, previous: null },
  { label: 'final', base: prepared, from: prepared, to: final, previous: original },
] as const;

async function fresh(t: TestContext, step: (typeof steps)[number], realOwner = false) {
  const f = await rootStand(t, realOwner);
  await f.seeded(step.base, step.from, step.previous);
  assert.equal((await f.read(join(f.directory, 'base-origin'))).toString(), step.base);
  assert.deepEqual(f.state(), { current: step.from, previous: step.previous });
  assert.equal(digest(await f.read(join(root, planner))), digest(oldPlanner));
  await f.installer.installedRuntime(await f.json(f.authority));
  return f;
}

async function pair(
  f: Stand,
  current: string,
  previous: string | null,
  basePlanner: Buffer,
  rootSha = current,
) {
  assert.deepEqual(f.state(), { current, previous });
  const authority = await f.json(f.authority);
  assert.equal(authority.sha, rootSha);
  assert.equal(authority.runtime.planner, digest(basePlanner));
  const { matchesBootEvidence } = require('../../base/install-platform.js');
  assert.equal(matchesBootEvidence(await f.json(f.bootFile), authority, f.bootId()), true);
  await f.installer.installedRuntime(authority);
  assert.deepEqual(await f.read(join(root, planner)), basePlanner);
  assert.deepEqual(
    await f.read(workerPath),
    Buffer.from(f.expectedPlan(rootSha, current === final).worker.content),
  );
  assert.equal((await f.lstat(workerPath)).mode & 0o7777, 0o755);
  assert.equal(await f.exists(f.fence), false);
  assert.equal(await f.exists(f.pending), false);
}

test('updates the exact predecessor pair without changing the old planner', async (t) => {
  const f = await fresh(t, steps[0]);
  const before = await f.read(join(root, 'base/install-production.js'));
  const historical = await f.json(f.authority);
  const selected = await f.handoff(prepared);
  let decisions = 0;
  f.hooks({
    before: async () => {
      decisions++;
      assert.deepEqual((await f.json(f.pending)).activation, selected);
      assert.equal(await f.exists(f.fence), true);
      assert.equal(f.state().current, original);
      assert.deepEqual(
        await f.read(workerPath),
        Buffer.from(f.expectedPlan(prepared, false).worker.content),
      );
      assert.deepEqual(await f.read(join(root, planner)), oldPlanner);
      assert.notDeepEqual(await f.read(join(root, 'base/install-production.js')), before);
      const receipt = await f.json(f.authority);
      assert.equal(receipt.initialSha, historical.initialSha);
      assert.deepEqual(receipt.initialWorkflow, historical.initialWorkflow);
      assert.deepEqual(receipt.pinnedCheckBlobs, historical.pinnedCheckBlobs);
    },
  });
  await f.install(prepared);
  assert.equal(decisions, 1);
  assert.equal(f.observe().boundaries, 1);
  await pair(f, prepared, original, oldPlanner);
});

test('installs and repeats each candidate on clean synthetic state', async (t) => {
  const selection = process.env.FOLIOME_GATE_TRANSITION_FIXTURE
    ? process.env.FOLIOME_GATE_INSTALL_STEP
    : undefined;
  for (const [role, sha] of [
    ['prepare', prepared],
    ['target', final],
  ] as const) {
    if (selection && selection !== role) continue;
    await t.test(sha === prepared ? 'prepared' : 'final', async (t) => {
      const f = await rootStand(t);
      await f.initializer(sha);
      assert.equal(await f.exists(f.dbPath), false);
      assert.equal(await f.exists(f.authority), false);
      let initialDecision = 0;
      f.hooks({
        initial: async () => {
          initialDecision++;
          assert.equal(await f.exists(f.dbPath), false);
          assert.equal((await f.json(f.pending)).initial.sha, sha);
          assert.equal((await f.json(f.authority)).sha, sha);
          assert.equal(await f.exists(f.fence), true);
        },
      });
      await f.install(sha, true);
      const target = f.stages.get(sha)!;
      const installed = await f.read(f.authority);
      const data = f.dataState();
      await f.install(sha, true);
      assert.equal(initialDecision, 1);
      assert.equal(f.observe().boundaries, 2);
      assert.deepEqual(f.dataState(), data);
      assert.deepEqual(await f.read(f.authority), installed);
      await pair(f, sha, null, target.files[planner]);
    });
  }
});

test('generates and verifies the installed worker bytes before commit including a changed file', async (t) => {
  for (const tamper of [false, true]) {
    await t.test(
      tamper ? 'post-write change with an intact target' : 'matching installed bytes',
      async (t) => {
        const f = await fresh(t, steps[1]);
        const oldAuthority = await f.read(f.authority);
        const oldBoot = await f.read(f.bootFile);
        const oldInstaller = await f.read(join(root, 'base/install-production.js'));
        const oldWorker = await f.read(workerPath);
        const target = f.stages.get(final)!;
        const expected = f.expectedPlan(final, true);
        const selected = await f.handoff(final);
        let writes = 0;
        let changes = 0;
        let readsAtChange = 0;
        let restorations = 0;
        let decisions = 0;
        const productionPlanner = expected.plan.files.find(({ path }) => path === workerPath)!;
        assert.ok(productionPlanner.content.includes(setting));
        assert.deepEqual(productionPlanner, expected.worker);
        const planSnapshot = structuredClone(expected.plan);
        f.hooks({
          wrote: async () => {
            if (changes > 0) {
              restorations++;
              assert.ok(f.observe().reads > readsAtChange);
              assert.deepEqual(await f.read(workerPath), oldWorker);
              return;
            }
            writes++;
            assert.equal(await f.exists(f.fence), true);
            assert.equal(f.state().current, prepared);
            assert.deepEqual(await f.read(f.authority), oldAuthority);
            assert.deepEqual(await f.read(join(root, planner)), oldPlanner);
            assert.deepEqual(await f.read(workerPath), Buffer.from(expected.worker.content));
            if (tamper) {
              changes++;
              await fs.appendFile(f.physical(workerPath), '\n# synthetic change after write\n');
              assert.notDeepEqual(await f.read(workerPath), Buffer.from(expected.worker.content));
              readsAtChange = f.observe().reads;
            }
          },
          before: async () => {
            decisions++;
            assert.equal(tamper, false, 'changed worker must never reach the decision');
            assert.deepEqual((await f.json(f.pending)).activation, selected);
            assert.equal(f.state().current, prepared);
            assert.ok(
              productionPlanner.content.includes(setting),
              'final planner must independently produce direct bytes',
            );
            assert.deepEqual(productionPlanner, expected.worker);
            await f.verifyInstalledFiles(expected.plan);
            assert.deepEqual(await f.read(workerPath), Buffer.from(productionPlanner.content));
            assert.equal((await f.lstat(workerPath)).mode & 0o7777, productionPlanner.mode);
            assert.deepEqual(await f.read(join(root, planner)), target.files[planner]);
            const receipt = await f.json(f.authority);
            assert.equal(receipt.sha, final);
            assert.equal(receipt.version, target.manifest.version);
            assert.equal(selected.workflow.runId, target.workflow.runId);
            assert.deepEqual(
              await f.read(join(target.stagingDir, 'release/manifest.json')),
              target.files['release/manifest.json'],
            );
            assert.equal(receipt.runtime.planner, digest(target.files[planner]));
            assert.equal((await f.json(f.bootFile)).bootId, f.bootId());
          },
        });
        if (tamper) {
          const refused = await f.install(final).then(
            () => null,
            (error: Error) => error,
          );
          assert.equal(f.observe().commits, 0);
          await pair(f, prepared, original, oldPlanner);
          assert.deepEqual(await f.read(f.authority), oldAuthority);
          assert.deepEqual(await f.read(f.bootFile), oldBoot);
          assert.ok(!f.observe().bootWrites.includes(final));
          assert.equal(await f.exists(join(root, 'executor/share', final, 'codex')), false);
          assert.deepEqual(await f.read(workerPath), oldWorker);
          assert.deepEqual(await f.read(join(root, 'base/install-production.js')), oldInstaller);
          assert.deepEqual(expected.plan, planSnapshot);
          assert.deepEqual(await f.read(join(target.stagingDir, planner)), target.files[planner]);
          assert.equal(writes, 1, 'tamper must run after production wrote the correct worker');
          assert.equal(changes, 1);
          assert.equal(restorations, 1);
          assert.equal(refused?.message, 'boundary-refused');
          t.diagnostic('checkpoint=installed-worker-readback-refused-and-compensated');
          assert.equal(decisions, 0);
        } else {
          await f.install(final);
          assert.equal(writes, 1);
          assert.equal(decisions, 1);
          await pair(f, final, prepared, target.files[planner]);
          t.diagnostic('checkpoint=installed-worker-readback-and-decision');
        }
      },
    );
  }
  await t.test(
    'rejects separately changed installed bytes at the production read-back port',
    async (t) => {
      const f = await fresh(t, steps[1]);
      const file = f.physical(workerPath);
      const sourceBytes = await f.read(workerPath);
      const oldReceipt = await f.read(f.authority);
      const { plan, worker } = f.expectedPlan(final, true);
      const direct = {
        ...plan,
        files: plan.files.map((item) => (item.path === workerPath ? worker : item)),
      };
      const installedBytes = Buffer.from(worker.content);
      const { installationJournal } = require('../../base/install-transaction.js');
      const journal = installationJournal(f.directory, async (path: string) =>
        assert.equal(path, file),
      );
      const transaction = await journal.begin();
      await transaction.replace(
        file,
        (temp: string) => fs.writeFile(temp, installedBytes, { mode: 0o755 }),
        () => {},
      );
      assert.deepEqual(await f.read(workerPath), installedBytes);
      await fs.appendFile(file, '\n# changed after successful installation\n');
      assert.notDeepEqual(await f.read(workerPath), installedBytes);
      const { verifyInstalledWorkerAndCommit } = require('../../base/install-production.js') as {
        verifyInstalledWorkerAndCommit?: (
          plan: object,
          ports: {
            readSystemFile(path: string): Promise<Buffer>;
            commit(): Promise<void>;
          },
        ) => Promise<void>;
      };
      try {
        assert.equal(
          typeof verifyInstalledWorkerAndCommit,
          'function',
          'production read-back port is unavailable',
        );
        let readBack = 0;
        await assert.rejects(
          verifyInstalledWorkerAndCommit!(direct, {
            readSystemFile(path) {
              assert.equal(path, workerPath);
              readBack++;
              return f.read(path);
            },
            commit: () => transaction.commit(),
          }),
          { message: 'boundary-refused' },
        );
        assert.equal(readBack, 1);
        assert.equal((await f.json(join(f.directory, 'pending.json'))).committed, false);
      } finally {
        await journal.recover();
        assert.deepEqual(await f.read(workerPath), sourceBytes);
        assert.deepEqual(await f.read(f.authority), oldReceipt);
        await pair(f, prepared, original, oldPlanner);
      }
    },
  );
});

test('cancels administrator confirmation without applying either update', async (t) => {
  for (const step of steps) {
    await t.test(step.label, async (t) => {
      const f = await fresh(t, step);
      const before = await f.read(f.authority);
      await f.handoff(step.to, 'update', false);
      await assert.rejects(f.install(step.to), { message: 'boundary-state' });
      await pair(f, step.from, step.previous, oldPlanner, step.base);
      assert.deepEqual(await f.read(f.authority), before);
      assert.equal(f.observe().observedTarget, undefined);
      assert.deepEqual(f.dataState(), { values: ['synthetic'], marks: [] });
      const { askAdministrator } = require('../../base/launcher.js') as {
        askAdministrator?: (
          sha: string,
          run: (command: string, args: string[]) => Promise<{ stdout: string }>,
        ) => Promise<void>;
      };
      assert.equal(
        typeof askAdministrator,
        'function',
        'launcher administrator confirmation port is unavailable',
      );
      let prompts = 0;
      await assert.rejects(
        askAdministrator!(step.to, async (program, args) => {
          assert.equal(program, '/usr/bin/osascript');
          assert.ok(args[1].includes(step.to + '" with administrator privileges'));
          assert.equal(args[1].match(/with administrator privileges/g)?.length, 1);
          prompts++;
          return { stdout: 'admin-canceled\n' };
        }),
        { message: 'admin-canceled' },
      );
      assert.equal(prompts, 1);
      assert.equal(f.observe().commits, 0);
      await pair(f, step.from, step.previous, oldPlanner, step.base);
    });
  }
});

test('restores the original pair when interrupted before the decision', async (t) => {
  for (const step of steps) {
    await t.test(step.label, async (t) => {
      const f = await fresh(t, step);
      const sourceReceipt = await f.read(f.authority);
      const sourceBase = await f.read(join(root, 'base/install-production.js'));
      const selected = await f.handoff(step.to);
      await interrupted(f, selected, 'before');
      await f.recover(step.to, await f.installer.recoveryConfirmation(selected));
      await pair(f, step.from, step.previous, oldPlanner, step.base);
      assert.deepEqual(await f.read(f.authority), sourceReceipt);
      assert.deepEqual(await f.read(join(root, 'base/install-production.js')), sourceBase);
      assert.equal(f.observe().commits, 0);
      assert.deepEqual(f.dataState(), { values: ['synthetic'], marks: [] });
    });
  }
});

test('recovers each update after the decision and applies any required migration exactly once', async (t) => {
  for (const step of steps) {
    await t.test(step.label + ' without migration', async (t) => {
      const f = await fresh(t, step, true);
      const selected = await f.handoff(step.to);
      await interrupted(f, selected, 'after');
      assert.deepEqual(f.dataState(), { values: ['synthetic'], marks: [] });
      await f.recover(step.to, await f.installer.recoveryConfirmation(selected));
      await pair(f, step.to, step.from, f.stages.get(step.to)!.files[planner]);
      assert.equal(f.observe().commits, 1);
      assert.deepEqual(f.observe().ownerAttempts, [{ selection: selected, ready: true }]);
      assert.deepEqual(f.observe().recoveries, [selected]);
      assert.deepEqual(f.dataState(), { values: ['synthetic'], marks: [] });
    });
    await t.test(step.label + ' with migration', async (t) => {
      const f = await fresh(t, step, true);
      const selected = await f.handoff(step.to);
      const originalData = f.dataState();
      const migrated = { values: ['synthetic', 'migrated'], marks: [step.to] };
      const interruption = 'synthetic interruption after the durable activation';
      const checks: boolean[] = [];
      let applied = 0;
      let marked = 0;
      f.useMigration({
        applied(db, selection) {
          assert.deepEqual(selection, selected);
          assert.equal(db.prepare('PRAGMA database_list').get()!.file, f.dbPath);
          assert.equal(db.isTransaction, true);
          assert.deepEqual(f.state(), { current: step.to, previous: step.from });
          const exists = !!db
            .prepare('SELECT target FROM migration_marks WHERE target = ?')
            .get(step.to);
          checks.push(exists);
          if (checks.length === 1) {
            assert.deepEqual(f.dataState(), originalData);
            throw Error(interruption);
          }
          return exists;
        },
        apply(db) {
          applied++;
          assert.equal(db.isTransaction, true);
          db.exec("INSERT INTO fixture_data VALUES ('migrated')");
          assert.deepEqual(f.dataState(), originalData);
        },
        mark(db) {
          marked++;
          assert.equal(db.isTransaction, true);
          assert.ok(db.prepare("SELECT value FROM fixture_data WHERE value = 'migrated'").get());
          db.prepare('INSERT INTO migration_marks VALUES (?)').run(step.to);
          assert.deepEqual(f.dataState(), originalData);
        },
      });
      f.hooks({ interrupted: true });
      await assert.rejects(f.install(step.to), { message: 'restore-failed' });
      assert.deepEqual(f.observe().ownerAttempts, [
        { selection: selected, ready: true, error: interruption },
      ]);
      assert.deepEqual(f.observe().ownerOperations, ['commit']);
      assert.deepEqual(f.state(), { current: step.to, previous: step.from });
      assert.deepEqual(f.dataState(), originalData);
      assert.deepEqual([applied, marked], [0, 0]);
      assert.equal(await f.exists(f.fence), true);
      assert.deepEqual((await f.json(f.pending)).activation, selected);

      const confirmation = await f.installer.recoveryConfirmation(selected);
      f.hooks({
        beforePublish(file) {
          if (file === f.transitionResult && checks.length === 3) {
            assert.deepEqual(f.dataState(), migrated);
            throw Error('synthetic interruption before recording completion');
          }
        },
      });
      await assert.rejects(f.recover(step.to, confirmation), /synthetic interruption/);
      assert.equal(await f.exists(f.fence), true);
      assert.equal(await f.exists(f.pending), false);
      assert.deepEqual(f.dataState(), migrated);
      assert.deepEqual([applied, marked], [1, 1]);

      f.hooks({});
      await f.recover(step.to, confirmation);
      await pair(f, step.to, step.from, f.stages.get(step.to)!.files[planner]);
      await f.recover(step.to, confirmation);
      await pair(f, step.to, step.from, f.stages.get(step.to)!.files[planner]);
      assert.deepEqual(f.observe().recoveries, [selected, selected]);
      assert.deepEqual(f.observe().ownerOperations, ['commit']);
      assert.deepEqual(checks, [false, false, true, true]);
      assert.deepEqual([applied, marked], [1, 1]);
      assert.equal(f.observe().commits, 1);
      assert.deepEqual(f.dataState(), migrated);
    });
  }
});

test('retries only the exact pending pair and repeats committed state safely', async (t) => {
  for (const step of steps) {
    for (const phase of ['before', 'after'] as const) {
      for (const mismatch of ['target', 'source', 'none'] as const) {
        await t.test(step.label + ' ' + phase + ' ' + mismatch, async (t) => {
          const f = await fresh(t, step);
          const selected = await f.handoff(step.to);
          await interrupted(f, selected, phase);
          const confirmation = await f.installer.recoveryConfirmation(selected);
          if (mismatch !== 'none') {
            const wrong = { ...selected, current: foreign };
            if (mismatch === 'source')
              await assert.rejects(f.installer.recoveryConfirmation(wrong), /restore-failed/);
            else await assert.rejects(f.recover(foreign, confirmation), /restore-failed/);
            assert.equal(await f.exists(f.fence), true);
            assert.deepEqual((await f.json(f.pending)).activation, selected);
          }
          await assert.rejects(f.install(step.to), /restore-failed/);
          await f.recover(step.to, confirmation);
          if (phase === 'before') {
            await pair(f, step.from, step.previous, oldPlanner, step.base);
            await f.recover(step.to, confirmation);
            await pair(f, step.from, step.previous, oldPlanner, step.base);
            await f.handoff(step.to);
            await f.install(step.to);
            await assert.rejects(f.recover(step.to, confirmation), /restore-failed/);
          } else {
            await f.recover(step.to, confirmation);
          }
          const targetPlanner = f.stages.get(step.to)!.files[planner];
          await pair(f, step.to, step.from, targetPlanner);
          const receipt = await f.read(f.authority);
          await f.install(step.to);
          await pair(f, step.to, step.from, targetPlanner);
          assert.deepEqual(await f.read(f.authority), receipt);
          assert.equal(f.observe().commits, 1);
          assert.deepEqual(f.dataState(), { values: ['synthetic'], marks: [] });
        });
      }
    }
  }
});

test('recovers both rollbacks without migrating or changing their installed base and data', async (t) => {
  const selection = process.env.FOLIOME_GATE_TRANSITION_FIXTURE
    ? process.env.FOLIOME_GATE_INSTALL_STEP
    : undefined;
  for (const step of steps) {
    if (selection && selection !== (step.label === 'preparation' ? 'prepare' : 'target')) continue;
    for (const phase of ['normal', 'before', 'after'] as const) {
      await t.test(step.label + ' ' + phase, async (t) => {
        const f = await rootStand(t, true);
        await f.seeded(step.to, step.to, step.from);
        let applied = 0;
        let marked = 0;
        f.useMigration({
          applied: () => false,
          apply: () => {
            applied++;
          },
          mark: () => {
            marked++;
          },
        });
        const savedBase = await f.read(join(root, planner));
        const tools = await f.read(join(root, 'base/install-production.js'));
        const originalReceipt = await f.json(f.authority);
        const db = new DatabaseSync(f.dbPath);
        try {
          db.prepare('INSERT INTO migration_marks VALUES (?)').run(step.to);
        } finally {
          db.close();
        }
        const baselineData = f.dataState();
        const devKey = await f.read('/private/etc/ssh/authorized_keys/dev');
        const selected = await f.handoff(step.from, 'previous');
        if (phase !== 'normal') {
          await interrupted(f, selected, phase);
          await f.recover(step.from, await f.installer.recoveryConfirmation(selected));
          assert.deepEqual([applied, marked], [0, 0]);
        }
        if (phase === 'before') await pair(f, step.to, step.from, savedBase);
        if (phase !== 'after') await f.install(step.from);
        await pair(f, step.from, null, savedBase);
        const receipt = await f.json(f.authority);
        assert.equal(receipt.executorGuid, originalReceipt.executorGuid);
        assert.equal(receipt.executorUid, originalReceipt.executorUid);
        assert.equal(receipt.keySetSha256, originalReceipt.keySetSha256);
        assert.deepEqual(await f.read('/private/etc/ssh/authorized_keys/dev'), devKey);
        assert.deepEqual(await f.read(join(root, 'base/install-production.js')), tools);
        assert.deepEqual(f.dataState(), baselineData);
        assert.equal(f.observe().commits, 1);
        assert.deepEqual([applied, marked], [0, 0]);
        await f.install(step.from);
        await pair(f, step.from, null, savedBase);
        assert.deepEqual(await f.read('/private/etc/ssh/authorized_keys/dev'), devKey);
        assert.deepEqual(await f.read(join(root, 'base/install-production.js')), tools);
        assert.deepEqual(f.dataState(), baselineData);
        assert.equal(f.observe().commits, 1);
        assert.deepEqual([applied, marked], [0, 0]);
        t.diagnostic('checkpoint=rollback-migration-effects apply=0 mark=0');
        t.diagnostic('checkpoint=rollback-exact-repeat-preserved-base-and-data');
        await f.handoff(step.to);
        await assert.rejects(
          f.install(step.to),
          /boundary-state|incompatible|release-verification/,
        );
        await pair(f, step.from, null, savedBase);
      });
    }
  }
});

test('recovers each accepted transition across a cold boot in either lock order', async (t) => {
  for (const step of steps) {
    for (const kind of ['update', 'previous'] as const) {
      for (const cut of ['before receipt', 'between publications', 'after decision'] as const) {
        for (const first of ['boot', 'launcher'] as const) {
          await t.test([step.label, kind, cut, first].join(' / '), async (t) => {
            const f = await rootStand(t);
            const update = kind === 'update';
            const source = update ? step.from : step.to;
            const sourceRoot = update ? step.base : step.to;
            const previous = update ? step.previous : step.from;
            const target = update ? step.to : step.from;
            await f.seeded(sourceRoot, source, previous);
            const selected = await f.handoff(target, kind);
            const sourceReceipt = await f.read(f.authority);
            const sourcePlanner = await f.read(join(root, planner));
            const committed = cut === 'after decision';
            if (committed) await interrupted(f, selected, 'after');
            else {
              f.hooks({
                beforePublish(file) {
                  if (cut === 'before receipt' && file === f.authority) throw Error(cut);
                },
                afterPublish(file) {
                  if (cut === 'between publications' && file === f.authority) throw Error(cut);
                },
                interrupted: true,
              });
              await assert.rejects(f.install(target), /restore-failed/);
              assert.equal(await f.exists(f.authority), cut === 'between publications');
              assert.equal(f.state().current, source);
              f.hooks({});
            }
            assert.deepEqual((await f.json(f.pending)).activation, selected);
            const confirmation = await f.installer.recoveryConfirmation(selected);
            const beforeRecovery = f.observe().boundaries;
            f.reboot();
            if (first === 'boot') {
              await f.installer.restoreBootBoundary();
              f.logIn();
            } else {
              f.logIn();
              await f.recover(target, confirmation);
              await f.installer.restoreBootBoundary();
            }
            const result = await f.json(f.transitionResult);
            assert.deepEqual(result.handoff, selected);
            assert.equal(result.phase, 'complete');
            assert.equal(result.committed, committed);
            const files = [f.authority, f.bootFile, workerPath, f.transitionResult];
            const identities = await Promise.all(files.map((file) => f.lstat(file)));
            await f.recover(target, confirmation);
            for (const [index, file] of files.entries()) {
              const { ino, ctimeMs } = await f.lstat(file);
              assert.deepEqual([ino, ctimeMs], [identities[index].ino, identities[index].ctimeMs]);
            }
            const expectedPlanner =
              committed && update ? f.stages.get(target)!.files[planner] : sourcePlanner;
            await pair(
              f,
              committed ? target : source,
              committed ? (update ? source : null) : previous,
              expectedPlanner,
              committed ? target : sourceRoot,
            );
            if (!committed) assert.deepEqual(await f.read(f.authority), sourceReceipt);
            assert.equal(f.observe().boundaries, beforeRecovery + 1);
            assert.equal(f.observe().commits, Number(committed));
            assert.deepEqual(f.observe().finishes, committed && update ? [selected] : []);
          });
        }
      }
    }
  }
});

test('retains the inherited full handoff across loss after deleting the legacy journal', async (t) => {
  const f = await fresh(t, steps[0]);
  const selected = await f.handoff(prepared);
  await interrupted(f, selected, 'after');
  const inherited = await f.json(f.authority);
  const evidence = await f.json(f.bootFile);
  delete inherited.workerDigest;
  delete inherited.transition;
  delete evidence.workerDigest;
  delete evidence.planner;
  // Keep the journaled inodes while supplying the inherited receipt format.
  await put(f.physical(f.authority), JSON.stringify(inherited), 0o644);
  await put(f.physical(f.bootFile), JSON.stringify(evidence), 0o644);
  await put(f.physical(f.fence), '', 0o644);
  const confirmation = await f.installer.recoveryConfirmation(selected);
  f.reboot();
  f.hooks({
    afterUnlink(file) {
      if (file === f.pending) throw Error('loss after journal removal');
    },
  });
  await assert.rejects(f.installer.restoreBootBoundary(), /restore-failed/);
  assert.equal(await f.exists(f.pending), false);
  const settled = await f.json(f.transitionResult);
  assert.deepEqual(settled.handoff, selected);
  assert.notEqual(settled.handoff.workflow.runId, inherited.initialWorkflow.runId);
  assert.equal(settled.phase, 'settled');
  assert.equal(settled.receipt, digest(await f.read(f.authority)));
  assert.deepEqual((await f.json(f.fence)).handoff, selected);
  assert.notEqual((await f.json(f.bootFile)).bootId, f.bootId());

  f.hooks({});
  f.liveEvidence(false);
  await assert.rejects(f.installer.restoreBootBoundary(), /boundary-pf-effects/);
  assert.equal(await f.exists(f.fence), true);
  assert.equal((await f.json(f.transitionResult)).phase, 'settled');
  assert.notEqual((await f.json(f.bootFile)).bootId, f.bootId());
  f.liveEvidence(true);
  await f.installer.restoreBootBoundary();
  f.logIn();
  await f.recover(prepared, confirmation);
  await pair(f, prepared, original, oldPlanner);
  assert.deepEqual((await f.json(f.transitionResult)).handoff, selected);
  assert.equal(f.observe().commits, 1);
  assert.deepEqual(f.observe().finishes, [selected]);

  await put(f.physical(f.fence), '', 0o644);
  await assert.rejects(f.installer.restoreBootBoundary(), /restore-failed/);
  await assert.rejects(f.recover(prepared, confirmation), /restore-failed/);
});

test('requires the preparation receipt and observed parent to identify the accepted stage', async (t) => {
  for (const change of ['none', 'parent', 'origin'] as const) {
    await t.test(change, async (t) => {
      const f = await rootStand(t);
      await f.seeded(prepared, prepared, original, true);
      await f.handoff(final);
      if (change === 'parent') f.stages.get(final)!.parent = original;
      if (change === 'origin') f.stages.get(prepared)!.workflow = f.stages.get(foreign)!.workflow;
      if (change === 'none') {
        await f.install(final);
        await pair(f, final, prepared, f.stages.get(final)!.files[planner]);
        assert.equal(f.observe().boundaries, 1);
        assert.equal(f.observe().commits, 1);
        assert.deepEqual(f.observe().finishes, []);
      } else {
        await assert.rejects(f.install(final), /incompatible/);
        await pair(f, prepared, original, oldPlanner);
        assert.equal(f.observe().commits, 0);
        assert.equal(f.observe().boundaries, 0);
      }
    });
  }
});

test('keeps the recovery fence for an inconsistent protected pair', async (t) => {
  for (const mismatch of ['ROOT', 'APP', 'boot evidence'] as const) {
    await t.test(mismatch, async (t) => {
      const f = await fresh(t, steps[1]);
      const selected = await f.handoff(final);
      await interrupted(f, selected, 'after');
      const confirmation = await f.installer.recoveryConfirmation(selected);
      f.reboot();
      if (mismatch === 'ROOT') {
        const info = await f.json(f.authority);
        info.transition.workflow.attempt++;
        await put(f.physical(f.authority), JSON.stringify(info), 0o644);
      } else if (mismatch === 'APP') {
        const db = new DatabaseSync(f.dbPath);
        try {
          db.prepare('UPDATE activation_state SET previous_sha = ?').run(foreign);
        } finally {
          db.close();
        }
      } else {
        const evidence = await f.json(f.bootFile);
        evidence.sha = prepared;
        await put(f.physical(f.bootFile), JSON.stringify(evidence), 0o644);
      }
      const checks = f.observe().boundaries;
      await assert.rejects(f.installer.restoreBootBoundary(), /restore-failed|boundary-pf/);
      f.logIn();
      await assert.rejects(f.recover(final, confirmation), /restore-failed|boundary-pf/);
      assert.equal(await f.exists(f.fence), true);
      assert.equal(f.observe().boundaries, checks);
      assert.equal(f.observe().commits, 1);
      assert.deepEqual(f.observe().finishes, []);
    });
  }
});

test('rejects incompatible accepted source history before update or rollback', async (t) => {
  for (const kind of ['update', 'previous'] as const) {
    await t.test(kind, async (t) => {
      const f = await rootStand(t, true);
      const source = kind === 'update' ? original : prepared;
      const target = kind === 'update' ? prepared : original;
      const previous = kind === 'update' ? foreign : original;
      const base = kind === 'update' ? originalBase : prepared;
      await f.seeded(base, source, previous);
      const saved = await f.read(f.authority);
      const savedBoot = await f.read(f.bootFile);
      const savedData = f.dataState();
      const savedInventory = await f.read(join(f.data, 'accepted', source + '.json'));
      const proofFile = join(f.updates, source + '.json');
      const proof = await f.json(proofFile);
      const { savedCurrentMetadata } = require('../../base/launcher.js') as {
        savedCurrentMetadata(
          paths: object,
          updates: string,
          state: object,
          authority: object,
        ): Promise<unknown>;
      };
      const paths = { uid: f.owner.uid, data: f.data, accepted: join(f.data, 'accepted') };
      await savedCurrentMetadata(paths, f.updates, f.state(), await f.json(f.authority));
      await put(proofFile, JSON.stringify({ ...proof, initialSha: foreign }));
      const selected = await f.handoff(target, kind);
      const handoff = join(f.updates, 'handoff.json');
      const selectedBytes = await f.read(handoff);
      const sourceProof = await f.read(proofFile);
      const ownerFailure = await savedCurrentMetadata(
        paths,
        f.updates,
        f.state(),
        JSON.parse(saved.toString()),
      ).then(
        () => null,
        (error: Error) => error,
      );
      let writes = 0;
      f.hooks({
        wrote: async () => {
          writes++;
        },
      });
      const rootFailure = await f.install(target).then(
        () => null,
        (error: Error) => error,
      );
      assert.equal(ownerFailure?.message, 'receipt');
      assert.equal(rootFailure?.message, 'boundary-state');
      assert.deepEqual(f.observe().ownerAttempts, [
        { selection: selected, ready: false, error: ownerFailure.message },
      ]);
      assert.deepEqual(f.observe().ownerOperations, []);
      assert.equal(f.observe().commits, 0);
      assert.equal(f.observe().boundaries, 0);
      assert.equal(writes, 0);
      assert.deepEqual(f.observe().bootWrites, []);
      await pair(f, source, previous, oldPlanner, base);
      assert.deepEqual(await f.read(f.authority), saved);
      assert.deepEqual(await f.read(f.bootFile), savedBoot);
      assert.deepEqual(await f.read(handoff), selectedBytes);
      assert.deepEqual(await f.read(proofFile), sourceProof);
      assert.deepEqual(await f.read(join(f.data, 'accepted', source + '.json')), savedInventory);
      assert.deepEqual(f.dataState(), savedData);
    });
  }
});

const archiveLimit = 256 * 1024 * 1024;
const executableLimit = 512 * 1024 * 1024;
const archivePaths = {
  nodeArchive: 'FOLIOME_NODE_ARCHIVE',
  codexArchive: 'FOLIOME_CODEX_ARCHIVE',
  playwrightArchive: 'FOLIOME_PLAYWRIGHT_ARCHIVE',
  playwrightRegistry: 'FOLIOME_PLAYWRIGHT_REGISTRY',
  pfHelper: 'FOLIOME_PF_HELPER',
};
async function nativePaths(): Promise<ArchivePaths | undefined> {
  const values = process.env.FOLIOME_RELEASE_FIXTURES
    ? JSON.parse(await fs.readFile(process.env.FOLIOME_RELEASE_FIXTURES, 'utf8'))
    : Object.fromEntries(
        Object.entries(archivePaths).map(([field, env]) => [field, process.env[env]]),
      );
  if (
    !Object.values(archivePaths).some((env) => process.env[env]) &&
    !process.env.FOLIOME_RELEASE_FIXTURES
  )
    return undefined;
  for (const field of Object.keys(archivePaths)) {
    assert.equal(typeof values?.[field], 'string', 'BLOCKED: missing fixture path ' + field);
    assert.ok(values[field].startsWith('/'), 'fixture paths must be absolute');
  }
  return values;
}

test('verifies signed arm64 archives and unpacks the verified executable under separate limits', async (t) => {
  await t.test('archive observation and a detached signature at the test port', async (t) => {
    const { mkdtemp, rm, truncate } = fs;
    const { tmpdir } = require('node:os') as typeof import('node:os');
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const crypto: typeof import('node:crypto') = require('node:crypto');
    const { observeRelease } = require('../../base/release-observation.js') as {
      observeRelease(input: object): Promise<{ ok: boolean; code?: string }>;
    };
    const dir = await mkdtemp(join(tmpdir(), 'worker-archive-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      execFileSync(
        '/usr/bin/git',
        [
          '-C',
          dir,
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          ...args,
        ],
        { encoding: 'utf8' },
      ).trim();
    git('init', '-q');
    const bytes = Buffer.from('synthetic signed archive bytes\n');
    await put(join(dir, 'marker'), bytes);
    git('add', 'marker');
    git('commit', '-qm', 'Fixture');
    const commit = git('rev-parse', 'HEAD');
    const stagingRoot = join(dir, 'stage');
    await fs.mkdir(stagingRoot, { mode: 0o700 });
    const archivePath = join(dir, 'archive');
    const signaturePath = join(dir, 'signature');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    await put(archivePath, bytes);
    const signature = crypto.sign('sha256', bytes, privateKey);
    await put(signaturePath, signature);
    let observations = 0;
    const input = {
      repository: dir,
      commit,
      stagingRoot,
      allowedPaths: ['marker'],
      manifest: {
        commit,
        files: {
          marker: {
            mode: '100644',
            sha256: digest(bytes),
            blobSha: crypto
              .createHash('sha1')
              .update('blob ' + bytes.length + '\0')
              .update(bytes)
              .digest('hex'),
          },
        },
      },
      artifacts: ['codex', 'node', 'playwrightCore'].map((name) => ({
        name,
        archivePath,
        signaturePath,
        sha256: digest(bytes),
      })),
      verifyPublisher(packet: { name: string; bytes: Buffer; signature: Buffer }) {
        assert.ok(input.artifacts.some(({ name }) => name === packet.name));
        assert.deepEqual(packet.bytes, bytes);
        observations++;
        return crypto.verify('sha256', packet.bytes, publicKey, packet.signature);
      },
    };
    assert.equal((await observeRelease(input)).ok, true);
    await put(signaturePath, Buffer.alloc(signature.length, 1));
    assert.deepEqual(await observeRelease(input), { ok: false, code: 'signature' });
    assert.equal(observations, 4);
    await put(signaturePath, signature);
    await truncate(archivePath, archiveLimit + 1);
    assert.deepEqual(await observeRelease(input), { ok: false, code: 'artifact' });
    assert.equal(observations, 4, 'oversize archive must never reach signature verification');
  });
  await t.test('installed executable has a separate upper bound', async (t) => {
    const { tmpdir } = require('node:os') as typeof import('node:os');
    const child: typeof import('node:child_process') = require('node:child_process');
    const dir = await fs.mkdtemp(join(tmpdir(), 'worker-executable-'));
    const binary = join(dir, 'codex');
    await put(binary, '', 0o755);
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    await fs.truncate(binary, executableLimit + 1);
    const target = join(root, 'executor/share', final, 'codex');
    const translated = (name: string) => {
      assert.ok(name === target || target.startsWith(name === '/' ? name : name + '/'));
      return name === target ? binary : dir;
    };
    const { lstat, open } = fs;
    const spawn = child.spawn;
    t.mock.method(fs, 'lstat', async (file: string) =>
      Object.assign(await lstat(translated(file)), { uid: 0, gid: 0 }),
    );
    t.mock.method(fs, 'open', (file: string, flags: number) => open(translated(file), flags));
    t.mock.method(
      child,
      'spawn',
      (program: string, args: string[], options: import('node:child_process').SpawnOptions) => {
        assert.equal(program, '/bin/ls');
        assert.equal(args[0], '-lde');
        return spawn(
          program,
          [process.platform === 'darwin' ? '-lde' : '-ld', translated(args[1])],
          options,
        );
      },
    );
    const modulePath = require.resolve('../../base/install-platform.js');
    const saved = require.cache[modulePath];
    delete require.cache[modulePath];
    try {
      const { installedCodexDigest } = require(modulePath);
      await assert.rejects(installedCodexDigest(final, '0'.repeat(64)), {
        message: 'boundary-permissions',
      });
    } finally {
      t.mock.restoreAll();
      delete require.cache[modulePath];
      if (saved) require.cache[modulePath] = saved;
    }
  });
  await t.test('native publisher and executable on the pinned arm64 release', async (t) => {
    const paths = await nativePaths();
    if (process.platform !== 'darwin' || process.arch !== 'arm64' || !paths) {
      const reason =
        'BLOCKED: local Darwin arm64 and five explicit archive fixture paths are required';
      if (process.env.FOLIOME_REQUIRE_NATIVE_RELEASE === '1') assert.fail(reason);
      t.skip(reason);
      return;
    }
    await verifyNativeArchives(t, {
      original,
      baselineManifest,
      paths,
      archiveLimit,
      executableLimit,
    });
  });
});
