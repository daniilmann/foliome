const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const { createHash }: typeof import('node:crypto') = require('node:crypto');
const { readReleaseOrigin } = require('../../../base/release-origin.js');

const version = '1.2.3';
const sha = 'a'.repeat(40);
const repository = 'example-owner/example-project';
const api = `https://api.github.com/repos/${repository}`;
const tag = `v${version}`;
const urls = {
  ref: `${api}/git/ref/tags/${tag}`,
  manifest: `${api}/contents/release/manifest.json?ref=${sha}`,
  runs: `${api}/actions/workflows/12345/runs?event=push&head_sha=${sha}&per_page=100&page=1`,
  jobs: `${api}/actions/runs/42/attempts/1/jobs?per_page=100&page=1`,
  npm: 'https://registry.npmjs.org/playwright-core',
};
const codexUrl =
  'https://github.com/openai/codex/releases/download/rust-v1.0.0/codex-aarch64-apple-darwin.tar.gz';
const archiveLimit = 256 * 1024 * 1024;
const names = [
  'typescript',
  'eslint',
  'prettier',
  'unit',
  'stand',
  'protective',
  'signatures',
  'advisory',
  'migration',
];

function fixture(helper?: { sha256: string; job: boolean }) {
  const manifest = {
    version,
    codex: { version: '1.0.0', url: codexUrl },
    playwrightCore: { version: '1.64.1' },
    ...(helper && { pfHelper: { sha256: helper.sha256 } }),
  };
  const ref = { ref: `refs/tags/${tag}`, object: { type: 'commit', sha } };
  const run = {
    id: 42,
    workflow_id: 12345,
    run_attempt: 1,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    head_sha: sha,
    head_branch: tag,
    head_repository: { full_name: repository },
    repository: { full_name: repository },
    pull_requests: [],
  };
  const jobs = (helper?.job ? [...names, 'pf-helper'] : names).map((name) => ({
    name,
    run_id: 42,
    run_attempt: 1,
    head_sha: sha,
    head_branch: tag,
    status: 'completed',
    conclusion: 'success',
  }));
  const npm = {
    name: 'playwright-core',
    versions: { '1.64.1': { name: 'playwright-core', version: '1.64.1' } },
    time: { '1.64.1': '2026-01-01T00:00:00.000Z' },
  };
  const requests: string[] = [];
  const calls: [string, number][] = [];
  const bytes = Buffer.from('synthetic bounded archive');
  let observed: Buffer | undefined;
  const input = {
    policy: { repository, workflowId: 12345 },
    version,
    sha,
    now: '2026-01-31T00:00:00.000Z',
    transport: async (url: string) => {
      requests.push(url);
      const bodies: Record<string, unknown> = {
        [urls.ref]: ref,
        [urls.manifest]: {
          encoding: 'base64',
          content: Buffer.from(JSON.stringify(manifest)).toString('base64'),
        },
        [urls.runs]: { total_count: 1, workflow_runs: [run] },
        [urls.jobs]: { total_count: jobs.length, jobs },
        [urls.npm]: npm,
      };
      if (!(url in bodies)) throw new Error('unexpected archive request');
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(bodies[url])) };
    },
    readArchive: async (name: string, limit: number): Promise<unknown> => {
      calls.push([name, limit]);
      return bytes;
    },
    verifyBase: async (value: { codexBytes: Buffer }) => {
      observed = value.codexBytes;
      return true;
    },
  };
  return { input, manifest, ref, run, npm, requests, calls, bytes, observed: () => observed };
}

test('читает метаданные origin онлайн, а байты Codex передаёт ограниченный reader без загрузки архива', async () => {
  const f = fixture();
  assert.deepEqual(await readReleaseOrigin(f.input), { ok: true, sha, version });
  assert.deepEqual(f.requests, Object.values(urls));
  assert.deepEqual(f.calls, [['codex', archiveLimit]]);
  assert.strictEqual(f.observed(), f.bytes);
});

test('при локальном архиве сохраняет проверки тега, манифеста, workflow, npm и канонического URL Codex', async () => {
  for (const defect of ['tag', 'manifest', 'workflow', 'npm', 'codex-url']) {
    const f = fixture();
    if (defect === 'tag') f.ref.object.sha = 'b'.repeat(40);
    if (defect === 'manifest') f.manifest.version = '1.2.4';
    if (defect === 'workflow') f.run.conclusion = 'failure';
    if (defect === 'npm') f.npm.versions['1.64.1'].version = '1.64.2';
    if (defect === 'codex-url') f.manifest.codex.url = 'https://example.invalid/archive';
    assert.deepEqual(await readReleaseOrigin(f.input), { ok: false }, defect);
    assert.equal(f.observed(), undefined, defect);
    assert.ok(
      f.requests.every((url) => Object.values(urls).includes(url)),
      defect,
    );
  }
});

test('отклоняет отсутствующий, пустой, слишком большой или недоступный архив без fallback', async () => {
  for (const defect of ['missing', 'empty', 'oversized', 'error']) {
    const f = fixture();
    f.input.readArchive = async (name, limit) => {
      f.calls.push([name, limit]);
      if (defect === 'error') throw new Error('unavailable');
      if (defect === 'missing') return undefined;
      return Buffer.alloc(defect === 'empty' ? 0 : archiveLimit + 1);
    };
    assert.deepEqual(await readReleaseOrigin(f.input), { ok: false }, defect);
    assert.deepEqual(f.calls, [['codex', archiveLimit]], defect);
    assert.equal(f.observed(), undefined, defect);
    assert.deepEqual(f.requests, Object.values(urls), defect);
  }
});

test('помощник PF требует успешное задание своего SHA и сверяет локальные байты манифеста', async () => {
  const sha256 = createHash('sha256').update('synthetic bounded archive').digest('hex');
  for (const [signedJob, pin, ok] of [
    [true, sha256, true],
    [false, sha256, false],
    [true, '0'.repeat(64), false],
  ] as const) {
    const f = fixture({ sha256: pin, job: signedJob });
    const output = await readReleaseOrigin(f.input);
    assert.deepEqual(output, ok ? { ok: true, sha, version } : { ok: false });
    assert.deepEqual(
      f.calls,
      signedJob
        ? [
            ['codex', archiveLimit],
            ['pfHelper', 1024 * 1024],
          ]
        : [],
    );
    if (!ok) assert.equal(f.observed(), undefined);
  }
});
