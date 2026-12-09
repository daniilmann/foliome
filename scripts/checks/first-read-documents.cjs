'use strict';

const fs = require('node:fs/promises');
const { join } = require('node:path');
const { execute, environment } = require('./first-read-process.cjs');
const { git, blocked, fail, pass, digest, sha, sha256 } = require('./first-read-release.cjs');

const officialIds = ['change-target', 'public-prepare', 'public-target'];

// The explicitly selected orchestrator runs in its own normal environment. Candidate
// checks never inherit it. Only a fresh invocation can supply official observations.
async function runOfficialChecks(official, commits, cwd, signal) {
  const unavailable = (reason) =>
    Object.fromEntries(officialIds.map((id) => [id, blocked(reason)]));
  if (!official) return unavailable('official-runner-missing');
  const file = await fs.lstat(official.runner).catch(() => undefined);
  if (!file?.isFile() || (file.mode & 0o022) !== 0 || file.uid !== process.getuid())
    return unavailable('official-runner-unavailable');
  const result = await execute(
    'python3',
    [
      official.runner,
      '--prepare',
      commits.prepare,
      '--target',
      commits.target,
      '--branch',
      official.branch,
    ],
    { cwd, env: process.env, signal, capture: true },
  );
  if (result.reason || result.code === null)
    return unavailable(result.reason ?? 'official-process-interrupted');
  if (![0, 1].includes(result.code)) return unavailable('official-runner-exit');
  let report;
  try {
    report = JSON.parse(result.output);
  } catch {
    return unavailable('official-report-missing');
  }
  return officialReport(report, result.code, official, commits);
}

function officialReport(report, exitCode, official, commits) {
  const unavailable = (reason) =>
    Object.fromEntries(officialIds.map((id) => [id, blocked(reason)]));
  if (
    report?.prepare !== commits.prepare ||
    report.target !== commits.target ||
    report.branch !== official.branch ||
    !sha.test(report.codeMain) ||
    !sha.test(report.documentsSha) ||
    !Array.isArray(report.rows)
  )
    return unavailable('official-report-binding');
  const rows = Object.fromEntries(
    officialIds.map((id) => {
      const commit = id === 'public-prepare' ? commits.prepare : commits.target;
      const records = report.rows.filter((row) => row?.id === id);
      const expectedArgs =
        id === 'change-target'
          ? ['change', official.change, '--sha', commit]
          : ['public', '--head', commit, '--branch', official.branch];
      return [
        id,
        records.length === 1
          ? officialObservation(records[0], commit, expectedArgs, report)
          : blocked('official-row-missing-or-duplicate'),
      ];
    }),
  );
  if (
    exitCode === 1 &&
    Object.values(rows).every(({ actual }) => actual === 'canonical-check-completed')
  )
    return unavailable('official-exit-mismatch');
  if (exitCode === 0) {
    for (const id of officialIds)
      if (rows[id].actual === 'canonical-check-refused')
        rows[id] = blocked('official-exit-mismatch');
  }
  return rows;
}

function officialObservation(row, commit, expectedArgs, report) {
  if (
    row.sha !== commit ||
    row.documentsSha !== report.documentsSha ||
    JSON.stringify(row.arguments) !== JSON.stringify(expectedArgs) ||
    !sha256.test(row.logSha256) ||
    !Number.isSafeInteger(row.durationMs) ||
    row.durationMs < 0 ||
    !(row.exitCode === null || Number.isSafeInteger(row.exitCode))
  )
    return blocked('official-row-binding');
  // Match the orchestrator's sorted json.dumps(record) and its trailing newline.
  const record = {
    arguments: expectedArgs,
    documentsSha: row.documentsSha,
    durationMs: row.durationMs,
    exitCode: row.exitCode,
    id: row.id,
    logSha256: row.logSha256,
    reason: row.reason,
    sha: row.sha,
    state: row.state,
  };
  const encoded = (value) =>
    Array.isArray(value)
      ? '[' + value.map((arg) => JSON.stringify(arg)).join(', ') + ']'
      : JSON.stringify(value);
  const evidence = digest(
    '{' +
      Object.entries(record)
        .map(([key, value]) => JSON.stringify(key) + ': ' + encoded(value))
        .join(', ') +
      '}\n',
  );
  if (row.evidence !== 'journal:sha256:' + evidence) return blocked('official-evidence-mismatch');
  const metadata = {
    codeMain: report.codeMain,
    documentsSha: report.documentsSha,
    exitCode: row.exitCode,
    argumentsSha256: digest(JSON.stringify(expectedArgs)),
    logSha256: row.logSha256,
    evidenceSha256: evidence,
  };
  if (row.exitCode === 0 && row.state === 'PASS' && row.reason === 'canonical-check-completed')
    return pass('canonical-check-completed', metadata);
  if (row.exitCode === 1 && row.state === 'FAIL' && row.reason === 'canonical-check-refused')
    return pass('canonical-check-refused', metadata);
  if (row.state === 'BLOCKED' && row.reason === 'canonical-observation-unavailable')
    return {
      reason:
        row.exitCode === null
          ? 'official-process-timeout'
          : row.exitCode < 0
            ? 'official-process-interrupted'
            : row.exitCode === 2
              ? 'official-check-process-error'
              : row.exitCode === 3
                ? 'official-check-incomplete'
                : 'official-access-unavailable',
      metadata,
    };
  return blocked('official-outcome-mismatch');
}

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
  if (result.code === 0 || result.code === 3) return pass('local-diagnostic-completed');
  return blocked(result.reason ?? 'documents-check-unavailable');
}

module.exports = { officialIds, officialReport, runOfficialChecks, runDocumentsCheck };
