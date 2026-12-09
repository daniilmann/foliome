const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const { readFileSync }: typeof import('node:fs') = require('node:fs');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const { createHash }: typeof import('node:crypto') = require('node:crypto');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');

type Context = import('node:test').TestContext;
type PlannedFile = { path: string; uid: number; gid: number; mode: number; content: string };
type Plan = { paths: { root: string }; files: PlannedFile[] };
type WorkerMode = 'legacy' | 'direct';

const { planInstalledSystemInstall } = require('../../../base/system-install-layout.js') as {
  planInstalledSystemInstall(input: unknown): { ok: true; plan: Plan } | { ok: false };
};
const { receiptDigest } = require('../../../base/installation-release.js') as {
  receiptDigest(files: Record<string, string>): string;
};

const root = '/Library/Application Support/Foliome';
const plannerPath = 'base/system-install-layout.js';
const workerPath = join(root, 'executor/root/launch');
const pfPath = '/private/etc/pf.anchors/foliome';
const original = 'c8f7a2674a6abcba01dea13912c0b9bc70c05493';
const prepare = '2'.repeat(40);
const target = '3'.repeat(40);
const digest = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');
const originalPlanner = 'cc6bcdd5252602c79d5f6ecdc070ccb7a77ee471d71f9b9604e14875c2994476';
const checkedInPlanner = digest(readFileSync(join(__dirname, '../../..', plannerPath)));
const finalPlanner =
  checkedInPlanner === originalPlanner
    ? '2bbe5ac75c6e979905310e0e46a2989d5ba052eca24f2a46b9505c9d7c5357c8'
    : checkedInPlanner;
const workflow = { id: 11, runId: 22, attempt: 1 };
const unchangedRuntime = {
  node: digest('synthetic Node'),
  codex: digest('synthetic Codex'),
  pfHelper: digest('synthetic PF helper'),
};
const pfBytes = Buffer.from('# synthetic anchor\n');

function publicKey(byte: number) {
  return (
    'ssh-ed25519 ' +
    Buffer.concat([
      Buffer.from('0000000b7373682d6564323535313900000020', 'hex'),
      Buffer.alloc(32, byte),
    ]).toString('base64')
  );
}

function worker(plan: Plan) {
  const file = plan.files.find(({ path }) => path === workerPath);
  assert.ok(file, 'fixture must contain the planned root worker');
  return file;
}

function withWorker(plan: Plan, content: string): Plan {
  return {
    ...plan,
    files: plan.files.map((file) => (file.path === workerPath ? { ...file, content } : file)),
  };
}

function plansFor(sha: string) {
  const result = planInstalledSystemInstall({
    sha,
    owner: { uid: 501, home: '/fixture/owner' },
    agent: { uid: 503, name: 'executor', home: '/fixture/agent' },
    keys: { owner: publicKey(1), launch: publicKey(2), host: publicKey(3), dev: publicKey(4) },
    runtime: { node: '26.13.1', codex: '0.167.0' },
  });
  assert.equal(result.ok, true, 'the real planner must accept the synthetic input');
  const native = result.plan;
  const { content, uid, gid, mode } = worker(native);
  assert.deepEqual({ uid, gid, mode }, { uid: 0, gid: 0, mode: 0o755 });
  assert.ok(content.includes(sha));
  const setting = 'enabled_tools = ["current_task","snapshot","readText"], required = true';
  const directFlag = ', omit_tools_from=["code_mode","deferred"]';
  assert.equal(content.split(setting).length, 2, 'fixture requires one Foliome server setting');
  const legacyBytes = content.replace(setting + directFlag, setting);
  assert.ok(!legacyBytes.includes('omit_tools_from'), 'fixture requires the exact Foliome delta');
  return {
    legacy: withWorker(native, legacyBytes),
    direct: withWorker(native, legacyBytes.replace(setting, setting + directFlag)),
  };
}

test('delimits the verified worker plan change in both directions', () => {
  const { legacy, direct } = plansFor(target);
  const { transitionWorkerPlan } = require('../../../base/install-production.js') as {
    transitionWorkerPlan?: (plan: Plan, from: WorkerMode, to: WorkerMode) => Plan;
  };
  assert.ok(
    typeof transitionWorkerPlan === 'function',
    'trusted worker plan transition is missing',
  );
  const fromLegacy = structuredClone(legacy);
  const fromDirect = structuredClone(direct);
  assert.deepEqual(transitionWorkerPlan(fromLegacy, 'legacy', 'direct'), direct);
  assert.deepEqual(transitionWorkerPlan(fromDirect, 'direct', 'legacy'), legacy);
  assert.deepEqual(fromLegacy, legacy);
  assert.deepEqual(fromDirect, direct);

  const bytes = worker(legacy).content;
  const command = bytes.split('\n').find((line) => line.includes('mcp_servers={ foliome'));
  assert.ok(command);
  for (const invalid of [
    withWorker(legacy, bytes.replace(command, '')),
    withWorker(legacy, bytes.replace(command, command + '\n' + command)),
    withWorker(legacy, bytes.replace('required = true', 'required = false')),
    { ...legacy, files: [...legacy.files, worker(legacy)] },
  ]) {
    assert.throws(() => transitionWorkerPlan(invalid, 'legacy', 'direct'), {
      message: 'boundary-config',
    });
  }
});

type Runtime = typeof unchangedRuntime & { planner: string };
type Authority = {
  sha: string;
  initialSha: string;
  initialWorkflow: typeof workflow;
  version: string;
  runtime: Runtime;
  pfDigest: string;
};

function authority(sha: string, version: string, planner: string): Authority {
  return {
    sha,
    initialSha: original,
    initialWorkflow: workflow,
    version,
    runtime: { ...unchangedRuntime, planner },
    pfDigest: digest(pfBytes.toString()),
  };
}

function candidate(sha: string, version: string, runtime: Runtime, kind: 'update' | 'previous') {
  return {
    stage: {
      sha,
      tree: [{ path: plannerPath, mode: '100644', sha256: runtime.planner }],
      checks: 'pinned',
      workflow: { ...workflow, runId: workflow.runId + 1 },
    },
    manifest: {
      schema: 'foliome-release/1',
      version,
      baseChange: kind === 'update',
      rootChange: kind === 'update',
      node: { version: '26.13.1' },
      codex: { version: '0.167.0' },
      pfHelper: { sha256: runtime.pfHelper },
    },
    runtime,
    kind,
  };
}

function withInstalledObservations(t: Context, installed: Authority, afterRollback?: string) {
  const platform = require('../../../base/install-platform.js');
  const installerPath = require.resolve('../../../base/install-production.js');
  const previous = require.cache[installerPath];
  t.after(() => {
    t.mock.restoreAll();
    delete require.cache[installerPath];
    if (previous) require.cache[installerPath] = previous;
  });
  t.mock.method(platform, 'protectedDigest', (file: string, mode: number) => {
    if (file === join(root, 'base/node') && mode === 0o755) return installed.runtime.node;
    assert.equal(file, join(root, plannerPath));
    assert.equal(mode, 0o644);
    return installed.runtime.planner;
  });
  t.mock.method(platform, 'installedCodexDigest', (sha: string, expected: string) => {
    assert.ok(sha === installed.sha || sha === afterRollback);
    assert.equal(expected, installed.runtime.codex);
    return expected;
  });
  t.mock.method(platform, 'openProtectedFile', (file: string, mode: number) => {
    assert.equal(file, join(root, 'base/bin/foliome-pf-arm64'));
    assert.equal(mode, 0o755);
    const bytes = Buffer.from('synthetic PF helper');
    return {
      stat: () => ({ size: bytes.length, ctimeMs: 1 }),
      read: (buffer: Buffer, offset: number, length: number, position: number) => ({
        bytesRead: bytes.copy(buffer, offset, position, position + length),
      }),
      close: () => {},
    };
  });
  t.mock.method(platform, 'rootParents', (file: string) => {
    assert.equal(file, '/private/etc/pf.anchors');
  });
  t.mock.method(platform, 'requireAcl', (file: string, entries: string[]) => {
    assert.equal(file, pfPath);
    assert.deepEqual(entries, []);
  });
  const { readFile, lstat } = fs;
  t.mock.method(fs, 'readFile', (file: string, options?: BufferEncoding) => {
    if (file === pfPath) return Buffer.from(pfBytes);
    assert.ok(!file.startsWith(root) && !file.startsWith('/private/etc/'));
    return options ? readFile(file, options) : readFile(file);
  });
  t.mock.method(fs, 'lstat', (file: string) => {
    if (file === pfPath)
      return { isFile: () => true, nlink: 1, uid: 0, gid: 0, mode: 0o644, size: pfBytes.length };
    assert.ok(!file.startsWith(root) && !file.startsWith('/private/etc/'));
    return lstat(file);
  });
  delete require.cache[installerPath];
  return require(installerPath) as {
    installedRuntime(current: Authority): Promise<Runtime>;
    needsRoot(offer: ReturnType<typeof candidate>, current: Authority): Promise<boolean>;
  };
}

test('rejects a changed planner on the original base even with both flags', async (t) => {
  const current = authority(original, '1.0.25', originalPlanner);
  const { installedRuntime, needsRoot } = withInstalledObservations(t, current);
  assert.deepEqual(await installedRuntime(current), current.runtime);
  const offer = candidate(
    target,
    '1.0.27',
    { ...current.runtime, planner: finalPlanner },
    'update',
  );
  await assert.rejects(needsRoot(offer, current), { message: 'incompatible' });
});

test('keeps release proof separate from the effective planner after rollback', async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'foliome-rollback-proof-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const previous = authority(prepare, '1.0.26', originalPlanner);
  const current = {
    ...authority(target, '1.0.27', finalPlanner),
    transition: {
      kind: 'update',
      current: prepare,
      previous: original,
      fromVersion: previous.version,
    },
  };
  const accepted = join(directory, 'accepted');
  const updates = join(directory, 'updates');
  const manifestDir = join(directory, 'install-staging', prepare, 'release');
  for (const path of [accepted, updates, manifestDir])
    await fs.mkdir(path, { mode: 0o700, recursive: true });
  const manifest = { schema: 'foliome-release/1', version: previous.version };
  const manifestBytes = JSON.stringify(manifest);
  const files = {
    'core/system-entrypoint.ts': digest('synthetic entrypoint'),
    'release/manifest.json': digest(manifestBytes),
    [plannerPath]: originalPlanner,
  };
  const proof = {
    checks: 'pinned',
    workflow: { ...workflow, runId: workflow.runId + 1 },
    previous: original,
    runtime: previous.runtime,
    receipt: receiptDigest(files),
  };
  const proofFile = join(updates, prepare + '.json');
  const storeProof = (record: typeof proof) =>
    fs.writeFile(proofFile, JSON.stringify(record), { mode: 0o600 });
  await storeProof(proof);
  await fs.writeFile(join(accepted, prepare + '.json'), JSON.stringify({ sha: prepare, files }), {
    mode: 0o600,
  });
  await fs.writeFile(join(manifestDir, 'manifest.json'), manifestBytes, { mode: 0o600 });

  const rolledBack = { ...previous, runtime: current.runtime };
  const { installedRuntime, needsRoot } = withInstalledObservations(t, current, prepare);
  assert.deepEqual(await installedRuntime(rolledBack), current.runtime);
  await assert.rejects(installedRuntime(previous), { message: 'boundary-base' });

  const { savedCurrentMetadata } = require('../../../base/launcher.js') as {
    savedCurrentMetadata(
      paths: { data: string; accepted: string; uid: number },
      updates: string,
      selection: { current: string },
      state: Authority,
    ): Promise<unknown>;
  };
  const readMetadata = () =>
    savedCurrentMetadata(
      { data: directory, accepted, uid: process.getuid!() },
      updates,
      { current: prepare },
      rolledBack,
    );
  assert.deepEqual(await readMetadata(), { manifest, files });
  await storeProof({ ...proof, runtime: current.runtime });
  await assert.rejects(readMetadata(), { message: 'receipt' });
  await storeProof(proof);
  assert.deepEqual(await readMetadata(), { manifest, files });
  const rollback = {
    ...candidate(prepare, previous.version, proof.runtime, 'previous'),
    proof,
    selection: { current: target, previous: prepare, fromVersion: current.version },
  };
  assert.equal(await needsRoot(rollback, current), true, 'legacy worker requires root on rollback');
});

test('rejects mismatched installed worker bytes before the decision with a valid plan', async (t) => {
  const { direct } = plansFor(target);
  const file = worker(direct);
  const expectedBytes = Buffer.from(file.content);
  const { verifyInstalledWorkerAndCommit } = require('../../../base/install-production.js') as {
    verifyInstalledWorkerAndCommit?: (
      plan: Plan,
      ports: {
        readSystemFile(path: string): Promise<Buffer>;
        commit(): Promise<void>;
      },
    ) => Promise<void>;
  };
  const { installationJournal } = require('../../../base/install-transaction.js') as {
    installationJournal(
      directory: string,
      authorize: (file: string) => Promise<void>,
    ): {
      begin(selection: { kind: 'update'; current: string; sha: string }): Promise<{
        commit(): Promise<void>;
        replace(
          file: string,
          write: (temporary: string) => Promise<void>,
          validate: () => void,
        ): Promise<void>;
      }>;
    };
  };
  for (const changed of [false, true]) {
    await t.test(changed ? 'different installed bytes' : 'matching installed bytes', async (t) => {
      const directory = await fs.mkdtemp(join(tmpdir(), 'foliome-worker-readback-'));
      t.after(() => fs.rm(directory, { recursive: true, force: true }));
      const installed = join(directory, 'launch');
      await fs.writeFile(installed, worker(plansFor(prepare).legacy).content, { mode: 0o755 });
      const journal = installationJournal(directory, async (path) => {
        assert.equal(path, installed);
      });
      const tx = await journal.begin({ kind: 'update', current: prepare, sha: target });
      await tx.replace(
        installed,
        (path) => fs.writeFile(path, expectedBytes, { mode: 0o755 }),
        () => {},
      );
      assert.deepEqual(await fs.readFile(installed), expectedBytes);
      if (changed) await fs.appendFile(installed, '\n# synthetic byte mismatch\n');
      const actualBytes = await fs.readFile(installed);
      assert.equal(actualBytes.equals(expectedBytes), !changed, 'read-back fixture is ready');

      assert.ok(verifyInstalledWorkerAndCommit, 'pre-decision worker read-back port is missing');
      const events: string[] = [];
      let active = prepare;
      const decide = () =>
        verifyInstalledWorkerAndCommit(direct, {
          async readSystemFile(path) {
            assert.equal(path, file.path);
            events.push('read-back');
            return fs.readFile(installed);
          },
          async commit() {
            events.push('commit');
            await tx.commit();
            active = target;
          },
        });
      if (changed) {
        await assert.rejects(decide(), { message: 'boundary-refused' });
        assert.deepEqual(events, ['read-back']);
        assert.equal(active, prepare);
      } else {
        await decide();
        assert.deepEqual(events, ['read-back', 'commit']);
        assert.equal(active, target);
      }
      assert.deepEqual(Buffer.from(worker(direct).content), expectedBytes);
      const pending = JSON.parse(await fs.readFile(join(directory, 'pending.json'), 'utf8'));
      assert.equal(pending.committed, !changed);
      t.diagnostic(
        changed
          ? 'checkpoint=installed-worker-replacement-refused-before-decision'
          : 'checkpoint=installed-worker-readback-before-decision',
      );
    });
  }
});
