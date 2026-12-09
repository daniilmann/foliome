const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const { join }: typeof import('node:path') = require('node:path');
const { test }: typeof import('node:test') = require('node:test');
const {
  boot,
  digest,
  foreign,
  interrupted,
  oldPlanner,
  planner,
  put,
  root,
  releaseStand,
  workerPath,
} =
  require('../stand/support/worker-release-root.ts') as import('../stand/support/worker-release-root.ts').RootStandSupport;
const { originalBase, original, prepared, final, rootStand } = releaseStand();
type Stand = import('../stand/support/worker-release-root.ts').Stand;
type Planner = import('../stand/support/worker-release-root.ts').Planner;
type TestContext = import('node:test').TestContext;

const layout = require('../../base/system-install-layout.js') as {
  planInstalledSystemInstall: Planner;
};
const { matchesBootEvidence } = require('../../base/install-platform.js') as {
  matchesBootEvidence(evidence: unknown, authority: unknown, bootId: string): boolean;
};

async function snapshot(f: Stand, target: string) {
  const receipt = await f.read(f.authority);
  const evidence = await f.read(f.bootFile);
  const authority = JSON.parse(receipt.toString());
  return {
    activation: f.state(),
    data: f.dataState(),
    receipt,
    evidence,
    worker: await f.read(workerPath),
    workerMode: (await f.lstat(workerPath)).mode,
    planner: await f.read(join(root, planner)),
    targetRuntime: await f.exists(join(root, 'executor/share', target, 'codex')),
    targetBootEvidence:
      authority.sha === target &&
      matchesBootEvidence(JSON.parse(evidence.toString()), authority, boot),
    fence: await f.exists(f.fence),
    journal: (await f.exists(f.pending)) ? await f.read(f.pending) : null,
  };
}

async function confirmedPair(t: TestContext, target = final) {
  const f = await rootStand(t);
  const [base, current, previous] =
    target === final ? [prepared, prepared, original] : [originalBase, original, null];
  await f.seeded(base, current, previous);
  assert.equal((await f.read(join(f.directory, 'base-origin'))).toString(), base);
  assert.deepEqual(f.state(), { current, previous });
  assert.deepEqual(await f.read(join(root, planner)), oldPlanner);
  const authority = await f.json(f.authority);
  assert.equal(authority.sha, base);
  await f.installer.installedRuntime(authority);
  assert.equal(matchesBootEvidence(await f.json(f.bootFile), authority, boot), true);
  assert.equal(await f.exists(f.fence), false);
  assert.equal(await f.exists(f.pending), false);
  assert.equal(await f.exists(join(root, 'executor/share', target, 'codex')), false);
  await f.handoff(target);
  return f;
}

async function attempt(t: TestContext, f: Stand, target: string) {
  const before = await snapshot(f, target);
  const rename = fs.rename;
  const published: string[] = [];
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    await rename(from, to);
    if ((to === f.authority || to === f.bootFile) && (await f.json(to)).sha === target)
      published.push(to);
  });
  let refusal: string | null = null;
  try {
    await f.install(target);
  } catch (error) {
    if (!(error instanceof Error) || error instanceof assert.AssertionError) throw error;
    refusal = error.message;
  }
  const after = await snapshot(f, target);
  const { commits } = f.observe();
  t.diagnostic(
    JSON.stringify({
      result: refusal ?? 'success',
      commits,
      published: published.length,
      activatedTarget: after.activation.current === target,
      targetBootEvidence: after.targetBootEvidence,
      fence: after.fence,
      journal: after.journal !== null,
    }),
  );
  return {
    refusal,
    unchanged() {
      assert.equal(commits, 0);
      assert.deepEqual(published, []);
      assert.deepEqual(after, before);
    },
  };
}

function observeWorkerWrites(f: Stand) {
  const writes: Buffer[] = [];
  f.hooks({ wrote: async () => void writes.push(await f.read(workerPath)) });
  return writes;
}

test('rejects changed origin receipt archive plan or worker bytes replaced after writing', async (t) => {
  await t.test('foreign origin workflow', async (t) => {
    const f = await confirmedPair(t);
    const selected = f.stages.get(final)!;
    const handoff = await f.json(join(f.updates, 'handoff.json'));
    assert.deepEqual(selected.workflow, handoff.workflow);
    selected.workflow = f.stages.get(foreign)!.workflow;
    assert.notEqual(selected.workflow.runId, handoff.workflow.runId);
    const writes = observeWorkerWrites(f);

    const result = await attempt(t, f, final);

    assert.equal(f.observe().observedTarget, final);
    assert.equal(result.refusal, 'release-verification');
    assert.deepEqual(writes, []);
    result.unchanged();
  });

  await t.test('protected receipt with a different planner digest', async (t) => {
    const f = await confirmedPair(t);
    const receipt = await f.json(f.authority);
    const installed = digest(await f.read(join(root, planner)));
    assert.equal(receipt.runtime.planner, installed);
    receipt.runtime.planner = digest(f.stages.get(final)!.files[planner]);
    assert.notEqual(receipt.runtime.planner, installed);
    await put(f.physical(f.authority), JSON.stringify(receipt), 0o644);
    const writes = observeWorkerWrites(f);

    const result = await attempt(t, f, final);

    assert.equal(result.refusal, 'boundary-base');
    assert.deepEqual(writes, []);
    result.unchanged();
  });

  await t.test('staged archive differs from the observed release archive', async (t) => {
    const f = await confirmedPair(t);
    const selected = f.stages.get(final)!;
    const ownerStage = selected.stagingDir;
    const publisherStage = join(f.directory, 'observed-release');
    const archive = '.release-artifacts/codex';
    await fs.cp(ownerStage, publisherStage, { recursive: true });
    selected.stagingDir = publisherStage;
    const verifiedBytes = await f.read(join(publisherStage, archive));
    assert.deepEqual(await f.read(join(ownerStage, archive)), verifiedBytes);
    assert.equal(digest(verifiedBytes), selected.manifest.codex.sha256);
    await fs.appendFile(join(ownerStage, archive), 'synthetic archive difference');
    assert.notDeepEqual(await f.read(join(ownerStage, archive)), verifiedBytes);
    const writes = observeWorkerWrites(f);

    const result = await attempt(t, f, final);

    assert.equal(f.observe().observedTarget, final);
    assert.equal(result.refusal, 'release-stage');
    assert.deepEqual(writes, []);
    result.unchanged();
  });

  await t.test('unexpected worker bytes in the generated plan', async (t) => {
    const generatePlan = layout.planInstalledSystemInstall;
    let injected = false;
    t.mock.method(layout, 'planInstalledSystemInstall', (input: { sha: string }) => {
      const result = generatePlan(input);
      if (!result.ok || input.sha !== final || injected) return result;
      const worker = result.plan.files.find(({ path }) => path === workerPath);
      assert.ok(worker);
      injected = true;
      return {
        ok: true,
        plan: {
          ...result.plan,
          files: result.plan.files.map((file) =>
            file === worker
              ? { ...file, content: file.content + '\n# synthetic plan difference\n' }
              : file,
          ),
        },
      };
    });
    const f = await confirmedPair(t);
    const writes = observeWorkerWrites(f);

    const result = await attempt(t, f, final);

    assert.equal(injected, true, 'the final transition must reach the plan port');
    assert.match(result.refusal ?? '', /^boundary-(?:config|refused)$/);
    assert.deepEqual(writes, []);
    result.unchanged();
  });

  await t.test('installed worker differs after a correct write', async (t) => {
    const f = await confirmedPair(t);
    const expected = f.expectedPlan(final, true);
    const expectedBytes = Buffer.from(expected.worker.content);
    const correctPlan = structuredClone(expected);
    const target = f.stages.get(final)!;
    const artifacts = [planner, 'release/manifest.json', '.release-artifacts/codex'].map((name) =>
      join(target.stagingDir, name),
    );
    const readArtifacts = () => Promise.all(artifacts.map((file) => f.read(file)));
    const verifiedArtifacts = await readArtifacts();
    let readsBeforeChange: number | undefined;
    let decisions = 0;
    f.hooks({
      wrote: async () => {
        if (readsBeforeChange !== undefined) return;
        assert.deepEqual(await f.read(workerPath), expectedBytes);
        assert.equal((await f.lstat(workerPath)).mode & 0o7777, expected.worker.mode);
        assert.equal(f.state().current, prepared);
        assert.equal(await f.exists(f.fence), true);
        assert.equal((await f.json(f.pending)).committed, false);
        assert.deepEqual(await readArtifacts(), verifiedArtifacts);
        readsBeforeChange = f.observe().reads;
        await fs.appendFile(f.physical(workerPath), '\n# synthetic difference after write\n');
        assert.notDeepEqual(await f.read(workerPath), expectedBytes);
      },
      before: async () => void decisions++,
    });

    const result = await attempt(t, f, final);

    assert.notEqual(
      readsBeforeChange,
      undefined,
      'the correct worker must be written before the change',
    );
    assert.ok(f.observe().reads > readsBeforeChange!, 'the installer must read the changed worker');
    assert.equal(result.refusal, 'boundary-refused');
    assert.equal(decisions, 0);
    assert.deepEqual(expected, correctPlan);
    assert.deepEqual(await readArtifacts(), verifiedArtifacts);
    result.unchanged();
    t.diagnostic('checkpoint=installed-worker-readback-refused-and-compensated');
  });
});

test('keeps admission closed for stale boot evidence or a mismatched recovery pair', async (t) => {
  await t.test('boot evidence from the previous boot', async (t) => {
    const f = await confirmedPair(t, prepared);
    const authority = await f.json(f.authority);
    const stale = {
      ...(await f.json(f.bootFile)),
      bootId: '00000000-0000-0000-0000-000000000002',
    };
    assert.equal(matchesBootEvidence(stale, authority, stale.bootId), true);
    assert.equal(matchesBootEvidence(stale, authority, boot), false);
    await put(f.physical(f.bootFile), JSON.stringify(stale), 0o644);
    const writes = observeWorkerWrites(f);

    const result = await attempt(t, f, prepared);

    assert.match(result.refusal ?? '', /^boundary-(?:entry|pf)$/);
    assert.deepEqual(writes, []);
    result.unchanged();
  });

  await t.test('another target while an exact pair is pending', async (t) => {
    const f = await confirmedPair(t, prepared);
    const pending = await f.handoff(prepared);
    await interrupted(f, pending, 'before');
    const other = await f.handoff(foreign);
    assert.equal(other.current, pending.current);
    assert.notEqual(other.sha, pending.sha);
    assert.deepEqual((await f.json(f.pending)).activation, pending);
    assert.equal((await f.json(f.pending)).committed, false);
    assert.equal(await f.exists(f.fence), true);
    const writes = observeWorkerWrites(f);

    const result = await attempt(t, f, foreign);

    assert.match(result.refusal ?? '', /^(?:boundary-state|restore-failed)$/);
    assert.deepEqual(writes, []);
    result.unchanged();
  });
});
