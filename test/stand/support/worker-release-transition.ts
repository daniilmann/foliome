const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const { join }: typeof import('node:path') = require('node:path');
const crypto: typeof import('node:crypto') = require('node:crypto');
type TestContext = import('node:test').TestContext;
const digest = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

export type ArchivePaths = {
  nodeArchive: string;
  codexArchive: string;
  playwrightArchive: string;
  playwrightRegistry: string;
  pfHelper: string;
};

type BaselineManifest = {
  version: string;
  node: { version: string; sha256: string };
  codex: { sha256: string };
  playwrightCore: { version: string; integrity: string };
  pfHelper: { sha256: string };
};

async function verifyNativeArchives(
  t: TestContext,
  {
    original: baselineSha,
    baselineManifest: defaultManifest,
    paths,
    archiveLimit,
    executableLimit,
  }: {
    original: string;
    baselineManifest: BaselineManifest;
    paths: ArchivePaths;
    archiveLimit: number;
    executableLimit: number;
  },
) {
  const { tmpdir } = require('node:os') as typeof import('node:os');
  const native: typeof import('node:child_process') = require('node:child_process');
  const { statSync } = require('node:fs') as typeof import('node:fs');
  const policy = require('../../../base/installation-release.js').releasePolicy('0.0.0');
  const origin = require('../../../base/release-origin.js');
  const observation = require('../../../base/release-observation.js');
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'signed-worker-release-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const repo = join(__dirname, '../../..');
  const statePath = process.env.FOLIOME_RELEASE_GATE_STATE;
  const state = statePath ? JSON.parse(await fs.readFile(statePath, 'utf8')) : undefined;
  const original: string = state?.sha ?? baselineSha;
  assert.match(original, /^[a-f0-9]{40}$/);
  const manifestBytes = native.execFileSync('/usr/bin/git', [
    '-C',
    repo,
    'show',
    original + ':release/manifest.json',
  ]);
  const baselineManifest: BaselineManifest = state
    ? JSON.parse(manifestBytes.toString('utf8'))
    : defaultManifest;
  if (state) {
    assert.equal(state.origin.kind, 'synthetic');
    assert.equal(state.manifestSha256, digest(manifestBytes));
    assert.equal(
      native
        .execFileSync('/usr/bin/git', ['-C', repo, 'rev-parse', original + '^{tree}'], {
          encoding: 'utf8',
        })
        .trim(),
      state.tree,
    );
  }
  async function bounded(file: string, limit: number) {
    const stat = await fs.lstat(file);
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= limit);
    const bytes = await fs.readFile(file);
    assert.equal(bytes.length, stat.size);
    return bytes;
  }
  const node = await bounded(paths.nodeArchive, 128 * 1024 * 1024);
  const codex = await bounded(paths.codexArchive, archiveLimit);
  const pw = await bounded(paths.playwrightArchive, 32 * 1024 * 1024);
  const pf = await bounded(paths.pfHelper, 1024 * 1024);
  assert.equal(digest(node), baselineManifest.node.sha256);
  assert.equal(digest(codex), baselineManifest.codex.sha256);
  assert.equal(digest(pf), baselineManifest.pfHelper.sha256);
  const registry = JSON.parse(
    (await bounded(paths.playwrightRegistry, 32 * 1024 * 1024)).toString(),
  );
  const version = baselineManifest.playwrightCore.version;
  const packageMeta = registry.versions[version];
  assert.equal(packageMeta.dist.integrity, baselineManifest.playwrightCore.integrity);
  const run = state
    ? {
        workflow_id: state.origin.workflowId,
        id: state.origin.runId,
        run_attempt: state.origin.attempt,
      }
    : { workflow_id: 11, id: 21, run_attempt: 1 };
  t.mock.method(
    observation,
    'fetchReleaseCommit',
    async (dest: string, slug: string, sha: string) => {
      assert.equal(slug, policy.repository);
      assert.equal(sha, original);
      native.execFileSync('/usr/bin/git', [
        '-c',
        'core.hooksPath=/dev/null',
        'clone',
        '--quiet',
        '--bare',
        '--shared',
        '--',
        repo,
        dest,
      ]);
      await fs.chmod(dest, 0o700);
    },
  );
  t.mock.method(
    origin,
    'readReleaseOrigin',
    async ({
      verifyBase,
      sha,
      now,
    }: {
      verifyBase(observed: object): boolean;
      sha: string;
      now: string;
    }) => {
      assert.equal(sha, original);
      assert.ok(
        verifyBase({
          manifest: baselineManifest,
          manifestBytes,
          codexBytes: codex,
          pfHelperBytes: pf,
          run,
          tag: { name: 'v' + baselineManifest.version, sha },
          candidateRun: {
            head_sha: sha,
            event: 'push',
            head_branch: 'v' + baselineManifest.version,
            head_repository: { full_name: policy.repository },
            workflow_id: run.workflow_id,
            conclusion: 'success',
          },
          registry: {
            metadata: packageMeta,
            publishedAt: registry.time[version],
            now,
            publishedAgeDays: Math.floor(
              (Date.parse(now) - Date.parse(registry.time[version])) / 86_400_000,
            ),
          },
        }),
      );
      return { ok: true };
    },
  );
  const pipelinePath = require.resolve('../../../base/release-pipeline.js');
  const saved = require.cache[pipelinePath];
  t.after(() => {
    delete require.cache[pipelinePath];
    if (saved) require.cache[pipelinePath] = saved;
  });
  delete require.cache[pipelinePath];
  const { stageReleaseFromOrigin } = require(pipelinePath) as {
    stageReleaseFromOrigin(
      selection: object,
      installed: object,
      readers: object,
    ): Promise<{
      ok: boolean;
      code?: string;
      sha: string;
      runtime: Record<string, string>;
      stagingDir: string;
    }>;
  };
  const deliver = new Map([
    ['node', node],
    ['playwrightCore', pw],
  ]);
  const staged = await stageReleaseFromOrigin(
    { commit: original },
    {
      mode: 'initial',
      approvedInitialSha: original,
      stagingRoot: dir,
      scratchRoot: dir,
      policy,
      productionErrors: true,
    },
    {
      readArchive: async (name: string, limit: number) => {
        const bytes = deliver.get(name);
        assert.ok(bytes && bytes.length <= limit);
        return bytes;
      },
    },
  );
  assert.equal(staged.ok, true, staged.code ?? 'publisher observation failed');
  assert.equal(staged.sha, original);
  assert.equal(staged.runtime.pfHelper, baselineManifest.pfHelper.sha256);
  // Inspect the exact admitted member from the admitted archive without executing it.
  for (const [name, member] of [
    ['node', 'node-v' + baselineManifest.node.version + '-darwin-arm64/bin/node'],
    ['codex', 'codex-aarch64-apple-darwin'],
  ]) {
    const packed = join(staged.stagingDir, '.release-artifacts', name);
    const executable = join(dir, name);
    const handle = await fs.open(executable, 'wx', 0o600);
    try {
      native.execFileSync('/usr/bin/tar', ['-xOzf', packed, '--', member], {
        stdio: ['ignore', handle.fd, 'pipe'],
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        timeout: 120_000,
      });
    } finally {
      await handle.close();
    }
    const size = statSync(executable).size;
    assert.ok(size > 0 && size <= executableLimit);
    if (name === 'codex')
      assert.ok(
        size > archiveLimit,
        'Codex crosses the compressed archive limit only after extraction',
      );
    const binary = await fs.open(executable, 'r');
    try {
      const header = Buffer.alloc(8);
      assert.equal((await binary.read(header)).bytesRead, 8);
      assert.equal(header.readUInt32LE(0), 0xfeedfacf);
      assert.equal(header.readUInt32LE(4), 0x0100000c);
      const hash = crypto.createHash('sha256');
      for await (const chunk of binary.createReadStream({ start: 0, autoClose: false }))
        hash.update(chunk);
      assert.equal(hash.digest('hex'), staged.runtime[name]);
    } finally {
      await binary.close();
    }
    t.diagnostic(
      name +
        ' archive: ' +
        statSync(packed).size +
        ' bytes, verified arm64 executable: ' +
        size +
        ' bytes',
    );
    if (state)
      t.diagnostic(
        'checkpoint=arm64-' + name + '-executable sha256=' + staged.runtime[name] + ' size=' + size,
      );
  }
}

export type VerifyNativeArchives = typeof verifyNativeArchives;
module.exports = { verifyNativeArchives };
