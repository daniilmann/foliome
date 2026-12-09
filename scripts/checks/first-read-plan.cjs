'use strict';

const { isDeepStrictEqual } = require('node:util');
const { execute } = require('./first-read-process.cjs');
const { blocked, fail, pass, digest } = require('./first-read-release.cjs');

const workerPath = '/Library/Application Support/Foliome/executor/root/launch';
const setting = ', omit_tools_from=["code_mode","deferred"]';

function fixtureKey(byte) {
  const prefix = Buffer.from('0000000b7373682d6564323535313900000020', 'hex');
  return 'ssh-ed25519 ' + Buffer.concat([prefix, Buffer.alloc(32, byte)]).toString('base64');
}

const makePlan = `
  const { planInstalledSystemInstall } = require('./base/system-install-layout.js');
  const result = planInstalledSystemInstall(JSON.parse(process.argv[1]));
  if (!result.ok) process.exit(1);
  process.stdout.write(JSON.stringify(result.plan));
`;

const transitionPlan = `
  const { transitionWorkerPlan } = require('./base/install-production.js');
  const { from, to, plan } = JSON.parse(process.argv[1]);
  process.stdout.write(JSON.stringify(transitionWorkerPlan(plan, from, to)));
`;

const verifyWorker = `
  const fs = require('node:fs/promises');
  const assert = require('node:assert/strict');
  const { join } = require('node:path');
  const { verifyInstalledWorkerAndCommit } = require('./base/install-production.js');
  const { plan, workerPath } = JSON.parse(process.argv[1]);
  (async () => {
    const dir = await fs.mkdtemp(join(process.env.TMPDIR, 'worker-readback-'));
    const file = join(dir, 'worker');
    const mark = join(dir, 'committed');
    try {
      const expected = plan.files.filter(({path}) => path === workerPath);
      assert.equal(expected.length, 1);
      const worker = expected[0];
      assert.deepEqual([worker.uid, worker.gid, worker.mode], [0, 0, 0o755]);
      await fs.writeFile(file, worker.content, { mode: worker.mode });
      let reads = 0;
      const ports = {
        readSystemFile(path) {
          assert.equal(path, workerPath);
          reads++;
          return fs.readFile(file);
        },
        async commit() {
          await fs.writeFile(mark, 'committed', { flag: 'wx' });
        },
      };
      await verifyInstalledWorkerAndCommit(plan, ports);
      assert.equal(reads, 1);
      assert.equal(await fs.readFile(mark, 'utf8'), 'committed');
      await fs.unlink(mark);
      await fs.appendFile(file, '\\n# fixture change\\n');
      await assert.rejects(verifyInstalledWorkerAndCommit(plan, ports), { message: 'boundary-refused' });
      await assert.rejects(fs.access(mark), { code: 'ENOENT' });
      assert.equal(reads, 2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  })().catch(() => { process.exitCode = 1; });
`;

async function candidatePlan(directory, input, env, signal) {
  return execute(
    process.execPath,
    ['--require', './scripts/checks/check-set.cjs', '-e', makePlan, JSON.stringify(input)],
    {
      cwd: directory,
      env,
      signal,
      capture: true,
    },
  );
}

function transition(directory, plan, from, to, env, signal) {
  return execute(
    process.execPath,
    [
      '--require',
      './scripts/checks/check-set.cjs',
      '-e',
      transitionPlan,
      JSON.stringify({ plan, from, to }),
    ],
    { cwd: directory, env, signal, capture: true },
  );
}

function planInput(sha, release) {
  return {
    sha,
    owner: { uid: 501, home: '/fixture/owner' },
    agent: { uid: 503, name: 'executor', home: '/fixture/agent' },
    keys: { owner: fixtureKey(1), launch: fixtureKey(2), host: fixtureKey(3), dev: fixtureKey(4) },
    runtime: { node: release.node.version, codex: release.codex.version },
  };
}

async function comparePreparation(directories, commits, packages, env, signal) {
  const { baselineBase, prepare } = directories;
  const preparation = packages.prepare?.release;
  const previous = packages.baselineApp?.release;
  if (!baselineBase || !prepare || !preparation || !previous)
    return { observation: blocked('candidate-unavailable') };
  const forward = planInput(commits.prepare, preparation);
  const reverse = planInput(commits.baselineApp, previous);
  const results = await Promise.all(
    [baselineBase, prepare].flatMap((cwd) => [
      candidatePlan(cwd, forward, env, signal),
      candidatePlan(cwd, reverse, env, signal),
    ]),
  );
  const missing = results.find(({ reason }) => reason);
  if (missing) return { observation: blocked(missing.reason) };
  if (results.some(({ code }) => code !== 0)) return { observation: fail('planner-refused') };
  try {
    const [oldPlan, oldRollback, plan, rollback] = results.map(({ output }) => JSON.parse(output));
    if (!isDeepStrictEqual(oldPlan, plan) || !isDeepStrictEqual(oldRollback, rollback))
      return { observation: fail('preparation-plan-mismatch') };
    const worker = plan.files.filter(({ path }) => path === workerPath);
    const restoredWorker = rollback.files.filter(({ path }) => path === workerPath);
    if (
      worker.length !== 1 ||
      restoredWorker.length !== 1 ||
      [worker[0], restoredWorker[0]].some(({ content }) => content.includes(setting))
    )
      return { observation: fail('worker-bytes-mismatch') };
    return {
      plan,
      rollback,
      observation: pass('preparation-plans-verified', {
        prepareWorkerSha256: digest(worker[0].content),
        rollbackWorkerSha256: digest(restoredWorker[0].content),
      }),
    };
  } catch {
    return { observation: fail('invalid-plan') };
  }
}

async function comparePlans(directories, commits, release, env, signal) {
  if (!directories.prepare || !directories.target || !release)
    return { observation: blocked('candidate-unavailable') };
  const input = planInput(commits.target, release);
  const results = await Promise.all(
    ['prepare', 'target'].flatMap((role) => [
      candidatePlan(directories[role], input, env, signal),
      candidatePlan(directories[role], { ...input, sha: commits.prepare }, env, signal),
    ]),
  );
  const missing = results.find(({ reason }) => reason);
  if (missing) return { observation: blocked(missing.reason) };
  if (results.some(({ code }) => code !== 0)) return { observation: fail('planner-refused') };
  try {
    const [prepare, rollback, target, targetForRollback] = results.map(({ output }) =>
      JSON.parse(output),
    );
    const legacy = prepare.files.filter(({ path }) => path === workerPath);
    const direct = target.files.filter(({ path }) => path === workerPath);
    if (
      legacy.length !== 1 ||
      direct.length !== 1 ||
      legacy[0].content.includes(setting) ||
      direct[0].content.split(setting).length !== 2 ||
      !direct[0].content.includes('required = true' + setting + ' } }')
    )
      return { observation: fail('worker-bytes-mismatch') };
    const transformed = {
      ...target,
      files: target.files.map((file) =>
        file.path === workerPath ? { ...file, content: file.content.replace(setting, '') } : file,
      ),
    };
    if (!isDeepStrictEqual(transformed, prepare))
      return { observation: fail('plan-delta-mismatch') };
    const [forward, reverse] = await Promise.all([
      transition(directories.prepare, prepare, 'legacy', 'direct', env, signal),
      transition(directories.target, targetForRollback, 'direct', 'legacy', env, signal),
    ]);
    const unavailable = [forward, reverse].find(({ reason }) => reason);
    if (unavailable) return { observation: blocked(unavailable.reason) };
    if (
      forward.code !== 0 ||
      reverse.code !== 0 ||
      !isDeepStrictEqual(JSON.parse(forward.output), target) ||
      !isDeepStrictEqual(JSON.parse(reverse.output), rollback)
    )
      return { observation: fail('transition-plan-mismatch') };
    return {
      plan: target,
      rollback,
      observation: pass('worker-plans-verified', {
        legacyWorkerSha256: digest(legacy[0].content),
        directWorkerSha256: digest(direct[0].content),
        planSha256: digest(JSON.stringify(target)),
      }),
    };
  } catch {
    return { observation: fail('invalid-plan') };
  }
}

async function readBack(directory, plan, env, signal) {
  if (!directory || !plan) return blocked('plan-unavailable');
  const result = await execute(
    process.execPath,
    [
      '--require',
      './scripts/checks/check-set.cjs',
      '-e',
      verifyWorker,
      JSON.stringify({ plan, workerPath }),
    ],
    {
      cwd: directory,
      env,
      signal,
    },
  );
  return result.reason
    ? blocked(result.reason)
    : result.code === 0
      ? pass('readback-and-refusal-observed')
      : fail('readback-mismatch');
}

module.exports = { comparePreparation, comparePlans, readBack };
