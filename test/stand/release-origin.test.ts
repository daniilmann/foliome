const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');

/* Installed adapter: base/release-origin.js exports async readReleaseOrigin({
 * policy: {repository, workflowId}, version, sha, now, transport, verifyBase
 * }). transport(url, limit, timeout) returns {status, headers, body: Buffer}, never follows redirects.
 * verifyBase({sha, manifest, codexBytes}) is the installed closed verifier, returning
 * boolean; it is not supplied by the release. Success is {ok:true, sha, version};
 * refusal is {ok:false}. This only observes a candidate; it does not accept or install.
 * Inputs and every JSON body are untrusted. Read the GitHub ref, manifest at sha,
 * workflow runs filtered by event and head_sha, individual run jobs, and npm package
 * metadata. Follow a Codex redirect only to release-assets.githubusercontent.com.
 */
const repository = 'example-owner/example-project';
const version = '1.2.3';
const sha = 'a'.repeat(40);
const workflowId = 12345;
const tag = `v${version}`;
const api = `https://api.github.com/repos/${repository}`;
const refUrl = `${api}/git/ref/tags/${tag}`;
const manifestUrl = `${api}/contents/release/manifest.json?ref=${sha}`;
const runsUrl = `${api}/actions/workflows/${workflowId}/runs?event=push&head_sha=${sha}&per_page=100&page=1`;
const jobsUrl = `${api}/actions/runs/42/attempts/1/jobs?per_page=100&page=1`;
const npmUrl = 'https://registry.npmjs.org/playwright-core';
const codexUrl =
  'https://github.com/openai/codex/releases/download/rust-v1.0.0/codex-aarch64-apple-darwin.tar.gz';
const assetUrl = 'https://release-assets.githubusercontent.com/example/tool.tar.gz';
const jobNames = [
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
type Response = { status: number; headers: Record<string, string>; body: Buffer };
const json = (value: unknown): Response => ({
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify(value)),
});

function fixture() {
  const manifest = {
    schema: 'foliome-release/1',
    version,
    node: { version: '26.13.1', sha256: 'b'.repeat(64) },
    codex: { version: '1.0.0', sha256: 'c'.repeat(64), url: codexUrl },
    playwrightCore: {
      version: '1.64.1',
      integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
    },
    securityFix: null,
    securityNarrowing: null,
    rootChange: false,
    baseChange: false,
    notesRu: 'Тест',
  };
  const ref = { ref: `refs/tags/${tag}`, object: { type: 'commit', sha } };
  const run = {
    id: 42,
    workflow_id: workflowId,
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
  const jobs = {
    total_count: jobNames.length + 1,
    jobs: [...jobNames, 'publish'].map((name) => ({
      name,
      status: 'completed',
      conclusion: 'success',
      run_id: 42,
      run_attempt: 1,
      head_sha: sha,
      head_branch: tag,
    })),
  };
  const npm = {
    name: 'playwright-core',
    versions: { '1.64.1': { name: 'playwright-core', version: '1.64.1' } },
    time: { '1.64.1': '2026-01-01T00:00:00.000Z' },
  };
  const responses = new Map<string, Response>();
  const setManifest = () =>
    responses.set(
      manifestUrl,
      json({
        encoding: 'base64',
        content: Buffer.from(JSON.stringify(manifest)).toString('base64'),
      }),
    );
  const setRun = () => responses.set(runsUrl, json({ total_count: 1, workflow_runs: [run] }));
  const setJobs = () => responses.set(jobsUrl, json(jobs));
  const setNpm = () => responses.set(npmUrl, json(npm));
  responses.set(refUrl, json(ref));
  setManifest();
  setRun();
  setJobs();
  setNpm();
  responses.set(codexUrl, { status: 302, headers: { location: assetUrl }, body: Buffer.alloc(0) });
  responses.set(assetUrl, { status: 200, headers: {}, body: Buffer.from('synthetic codex bytes') });
  const requests: string[] = [];
  let verified = 0;
  const input = {
    policy: { repository, workflowId },
    version,
    sha,
    now: '2026-01-31T00:00:00.000Z',
    transport: async (url: string) => {
      requests.push(url);
      const response = responses.get(url);
      if (!response) throw new Error('unexpected request');
      return response;
    },
    verifyBase: async (observed: { sha: string; manifest: unknown; codexBytes: Buffer }) => {
      verified++;
      assert.equal(observed.sha, sha);
      assert.deepEqual(observed.manifest, manifest);
      assert.deepEqual(observed.codexBytes, Buffer.from('synthetic codex bytes'));
      return true;
    },
  };
  return {
    input,
    ref,
    run,
    jobs,
    npm,
    manifest,
    responses,
    requests,
    setManifest,
    setRun,
    setJobs,
    setNpm,
    verified: () => verified,
  };
}
function port(): {
  readReleaseOrigin: (input: unknown) => Promise<{ ok: boolean; sha?: string; version?: string }>;
} {
  return require('../../base/release-origin.js');
}

test('читает независимые байты метаданных кандидата до отдельного принятия', async () => {
  const f = fixture();
  assert.deepEqual(await port().readReleaseOrigin(f.input), { ok: true, sha, version });
  for (const url of [refUrl, manifestUrl, runsUrl, jobsUrl, npmUrl, codexUrl, assetUrl])
    assert.ok(f.requests.includes(url), url);
  assert.equal(f.verified(), 1);
});

test('выделяет увеличенный срок только загрузке архива Codex без изменения пределов размера', async () => {
  const f = fixture();
  const calls: { url: string; limit: number; timeout: number }[] = [];
  const input = {
    ...f.input,
    transport: async (url: string, limit: number, timeout: number) => {
      calls.push({ url, limit, timeout });
      return f.input.transport(url);
    },
  };
  assert.deepEqual(await port().readReleaseOrigin(input), { ok: true, sha, version });
  assert.equal(f.verified(), 1);
  assert.equal(calls.find((call) => call.url === assetUrl)?.timeout, 120_000);
  const jsonLimit = 8 * 1024 * 1024;
  assert.deepEqual(calls, [
    ...[refUrl, manifestUrl, runsUrl, jobsUrl].map((url) => ({
      url,
      limit: jsonLimit,
      timeout: 30_000,
    })),
    { url: npmUrl, limit: 32 * 1024 * 1024, timeout: 120_000 },
    { url: codexUrl, limit: jsonLimit, timeout: 30_000 },
    { url: assetUrl, limit: 256 * 1024 * 1024, timeout: 120_000 },
  ]);
});

test('ограничивает время загрузки каждого прямого архива двумя минутами', async (t) => {
  const { readReleaseArchives } = require('../../base/release-origin.js');
  const nodeUrl = 'https://nodejs.org/dist/v26.13.1/node-v26.13.1-darwin-arm64.tar.gz';
  const playwrightUrl = 'https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.1.tgz';
  const urls: string[] = [];
  const timeouts: number[] = [];
  const originalSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((callback: () => void, delay: number) => {
    timeouts.push(delay);
    return originalSetTimeout(callback, delay);
  }) as typeof setTimeout);
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response('synthetic archive');
  });

  await assert.rejects(readReleaseArchives('26.13.1', '1.64.1', 'https://other.example/archive'));
  assert.deepEqual(urls, []);
  const result = await readReleaseArchives('26.13.1', '1.64.1', playwrightUrl);
  assert.deepEqual(urls, [nodeUrl, playwrightUrl]);
  assert.deepEqual(result, {
    node: Buffer.from('synthetic archive'),
    nodeArchive: 'node-v26.13.1-darwin-arm64.tar.gz',
    playwright: Buffer.from('synthetic archive'),
  });
  assert.deepEqual(timeouts, [120_000, 120_000]);
});

test('повторяет наблюдение того же тега после завершения CI без ранней проверки издателя', async () => {
  const f = fixture();
  f.run.status = 'in_progress';
  f.run.conclusion = '';
  f.setRun();
  const input = { ...f.input, productionErrors: true };
  await assert.rejects(port().readReleaseOrigin(input), { message: 'ci-awaiting' });
  assert.deepEqual(f.requests, [refUrl, manifestUrl, runsUrl]);
  assert.equal(f.verified(), 0);

  f.run.status = 'completed';
  f.run.conclusion = 'success';
  f.setRun();
  assert.deepEqual(await port().readReleaseOrigin(input), { ok: true, sha, version });
  assert.equal(f.verified(), 1);
  assert.deepEqual(f.requests.slice(3), [
    refUrl,
    manifestUrl,
    runsUrl,
    jobsUrl,
    npmUrl,
    codexUrl,
    assetUrl,
  ]);
});

test('отклоняет чужой тег, SHA, проект и прогон без точной привязки', async () => {
  for (const kind of [
    'sha-format',
    'ref',
    'ref-sha',
    'manifest-version',
    'workflow',
    'event',
    'sha',
    'branch',
    'fork',
    'project',
    'pr',
    'status',
    'conclusion',
  ]) {
    const f = fixture();
    switch (kind) {
      case 'sha-format':
        f.input.sha = 'A'.repeat(40);
        break;
      case 'ref':
        f.ref.ref = `refs/heads/${tag}`;
        f.responses.set(refUrl, json(f.ref));
        break;
      case 'ref-sha':
        f.ref.object.sha = 'd'.repeat(40);
        f.responses.set(refUrl, json(f.ref));
        break;
      case 'manifest-version':
        f.manifest.version = '1.2.4';
        f.setManifest();
        break;
      case 'workflow':
        f.run.workflow_id++;
        f.setRun();
        break;
      case 'event':
        f.run.event = 'pull_request';
        f.setRun();
        break;
      case 'sha':
        f.run.head_sha = 'd'.repeat(40);
        f.setRun();
        break;
      case 'branch':
        f.run.head_branch = 'main';
        f.setRun();
        break;
      case 'fork':
        f.run.head_repository.full_name = 'example-owner/other';
        f.setRun();
        break;
      case 'project':
        f.run.repository.full_name = 'example-owner/other';
        f.setRun();
        break;
      case 'pr':
        (f.run.pull_requests as unknown[]).push({ number: 1 });
        f.setRun();
        break;
      case 'status':
        f.run.status = 'in_progress';
        f.setRun();
        break;
      case 'conclusion':
        f.run.conclusion = 'failure';
        f.setRun();
        break;
    }
    assert.equal((await port().readReleaseOrigin(f.input)).ok, false, kind);
  }
});

test('требует каждую отдельную успешную проверку включая подписи и advisory', async () => {
  for (const name of jobNames)
    for (const defect of [
      'missing',
      'failed',
      'unfinished',
      'wrong-attempt',
      'wrong-tag',
      'wrong-sha',
    ]) {
      const f = fixture();
      const job = f.jobs.jobs.find((item) => item.name === name)!;
      if (defect === 'missing') {
        f.jobs.jobs = f.jobs.jobs.filter((item) => item.name !== name);
        f.jobs.total_count--;
      }
      if (defect === 'failed') job.conclusion = 'failure';
      if (defect === 'unfinished') job.status = 'in_progress';
      if (defect === 'wrong-attempt') job.run_attempt++;
      if (defect === 'wrong-tag') job.head_branch = 'main';
      if (defect === 'wrong-sha') job.head_sha = 'f'.repeat(40);
      f.setJobs();
      assert.equal((await port().readReleaseOrigin(f.input)).ok, false, `${name}: ${defect}`);
    }
});

test('сверяет возраст версии пакета по независимому времени реестра', async () => {
  for (const [published, expected] of [
    ['2026-01-01T00:00:00.000Z', true],
    ['2026-01-01T00:00:00.001Z', false],
    ['2026-02-01T00:00:00.000Z', false],
    ['invalid', false],
  ] as const) {
    const f = fixture();
    f.npm.time['1.64.1'] = published;
    f.setNpm();
    assert.equal((await port().readReleaseOrigin(f.input)).ok, expected, published);
  }
  const f = fixture();
  f.npm.versions['1.64.1'].version = '1.64.2';
  f.setNpm();
  assert.equal((await port().readReleaseOrigin(f.input)).ok, false);
});

test('читает публикацию из полного ограниченного документа реестра', async () => {
  const f = fixture();
  f.responses.set(npmUrl, json({ ...f.npm, history: ' '.repeat(18 * 1024 * 1024) }));
  assert.deepEqual(await port().readReleaseOrigin(f.input), { ok: true, sha, version });
});

test('ограничивает перенаправление Codex и отклоняет испорченный JSON или отказ проверяющего', async () => {
  for (const location of [
    'http://release-assets.githubusercontent.com/example/tool.tar.gz',
    'https://other.example/tool',
    'https://user@release-assets.githubusercontent.com/example/tool.tar.gz',
    'https://release-assets.githubusercontent.com.evil.example/tool',
  ]) {
    const f = fixture();
    f.responses.set(codexUrl, { status: 302, headers: { location }, body: Buffer.alloc(0) });
    assert.equal((await port().readReleaseOrigin(f.input)).ok, false, location);
    assert.ok(!f.requests.includes(location));
  }
  const malformed = fixture();
  malformed.responses.set(runsUrl, { status: 200, headers: {}, body: Buffer.from('{') });
  assert.equal((await port().readReleaseOrigin(malformed.input)).ok, false);
  const refused = fixture();
  refused.input.verifyBase = async () => false;
  assert.equal((await port().readReleaseOrigin(refused.input)).ok, false);
});
