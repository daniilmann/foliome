'use strict';

const fs = require('node:fs/promises');
const { join } = require('node:path');
const { execute, environment } = require('./first-read-process.cjs');
const { git, blocked, fail } = require('./first-read-release.cjs');

async function runDocumentsCheck(mode, documents, candidate, sha, directory, signal) {
  if (!documents) return blocked('documents-input-missing');
  if (!candidate) return blocked('checkout-unavailable');
  const tool = join(documents.directory, 'tools', 'check.py');
  if (
    !(await fs.lstat(tool).then(
      (st) => st.isFile(),
      () => false,
    ))
  )
    return blocked('documents-tool-unavailable');

  const home = await fs.mkdtemp(join(directory, 'docs-'));
  const env = {
    ...environment(home),
    GIT_ALLOW_PROTOCOL: 'file',
    PYTHONDONTWRITEBYTECODE: '1',
  };
  const config = join(home, '.config', 'foliome');
  await fs.mkdir(config, { recursive: true, mode: 0o700 });
  let docs = documents.directory;
  if (mode === 'public') {
    docs = join(home, 'checkout');
    const clone = await git(
      documents.directory,
      env,
      signal,
      'clone',
      '--quiet',
      '--shared',
      '--no-checkout',
      '--',
      documents.directory,
      docs,
    );
    if (clone.code !== 0) return blocked(clone.reason ?? 'documents-checkout-unavailable');
  }
  await fs.writeFile(
    join(config, 'dev.json'),
    JSON.stringify({
      docs,
      code: candidate,
      docs_repo: documents.repository,
      org: documents.organization,
    }),
    { mode: 0o600, flag: 'wx' },
  );
  const args =
    mode === 'change'
      ? ['change', documents.change, '--sha', sha, '--docs', docs]
      : ['public', '--head', sha, '--branch', documents.branch];
  const result = await execute('/usr/bin/python3', [tool, '--no-tracker', ...args], {
    cwd: candidate,
    env,
    signal,
  });
  if (result.code === 1) return fail('local-documents-check-failed');
  if (result.code === 0 || result.code === 3) return blocked('official-evidence-required');
  return blocked(result.reason ?? 'documents-check-unavailable');
}

module.exports = { runDocumentsCheck };
