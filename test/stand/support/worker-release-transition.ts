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
  try {
    native.execFileSync('/usr/bin/codesign', ['--verify', '--strict', '/usr/bin/true'], {
      env: { PATH: '/usr/bin:/bin', HOME: '/dev/null', LC_ALL: 'C' },
      stdio: 'ignore',
      timeout: 15_000,
    });
    await fs.access('/usr/sbin/spctl', require('node:fs').constants.X_OK);
  } catch {
    assert.fail('BLOCKED: publisher signing tools or local trust service unavailable');
  }
  const policy = require('../../../base/installation-release.js').releasePolicy('0.0.0');
  const origin = require('../../../base/release-origin.js');
  const observation = require('../../../base/release-observation.js');
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'signed-worker-release-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const exportDirectory = process.env.FOLIOME_RELEASE_GATE_EXPORT;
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
  const readOrigin = origin.readReleaseOrigin;
  const tag = 'v' + baselineManifest.version;
  const api = 'https://api.github.com/repos/' + policy.repository;
  const head = {
    head_sha: original,
    head_branch: tag,
    status: 'completed',
    conclusion: 'success',
    run_attempt: run.run_attempt,
  };
  const jobs = [
    'typescript',
    'eslint',
    'prettier',
    'unit',
    'stand',
    'protective',
    'signatures',
    'advisory',
    'migration',
    'pf-helper',
  ].map((name) => ({ ...head, name, run_id: run.id }));
  const responses = new Map([
    [
      api + '/git/ref/tags/' + tag,
      {
        ref: 'refs/tags/' + tag,
        object: { type: 'commit', sha: original },
      },
    ],
    [
      api + '/contents/release/manifest.json?ref=' + original,
      {
        encoding: 'base64',
        content: manifestBytes.toString('base64'),
      },
    ],
    [
      api +
        '/actions/workflows/release.yml/runs?event=push&head_sha=' +
        original +
        '&per_page=100&page=1',
      {
        total_count: 1,
        workflow_runs: [
          {
            ...head,
            ...run,
            event: 'push',
            path: '.github/workflows/release.yml',
            head_repository: { full_name: policy.repository },
            repository: { full_name: policy.repository },
            pull_requests: [],
          },
        ],
      },
    ],
    [
      api +
        '/actions/runs/' +
        run.id +
        '/attempts/' +
        run.run_attempt +
        '/jobs?per_page=100&page=1',
      {
        total_count: jobs.length,
        jobs,
      },
    ],
    ['https://registry.npmjs.org/playwright-core', registry],
  ]);
  t.mock.method(origin, 'readReleaseOrigin', async (input: object) =>
    readOrigin({
      ...input,
      transport: async (url: string, limit: number) => {
        assert.ok(responses.has(url), 'unexpected synthetic origin request');
        const body = Buffer.from(JSON.stringify(responses.get(url)));
        assert.ok(body.length <= limit);
        return { status: 200, headers: {}, body };
      },
    }),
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
    ['codex', codex],
    ['pfHelper', pf],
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
    const executable = join(exportDirectory ?? dir, name);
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
  if (exportDirectory) {
    assert.ok(state, 'BLOCKED: exact publisher state is required');
    const stagingDir = join(exportDirectory, 'release');
    await fs.rename(staged.stagingDir, stagingDir);
    await fs.writeFile(
      join(exportDirectory, 'stage.json'),
      JSON.stringify({ ...staged, stagingDir, state }),
      { flag: 'wx', mode: 0o600 },
    );
  }
}

export type VerifyNativeArchives = typeof verifyNativeArchives;
module.exports = { verifyNativeArchives };
