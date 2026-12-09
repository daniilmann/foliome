'use strict';

const { realpathSync } = require('node:fs');

const safeCheckpoints = new Set([
  'legacy-host-refusal',
  'archive-mcp-receipt-projection-revocation shape=tools',
  'archive-mcp-receipt-projection-revocation shape=additional_tools',
  'archive-built-in-receipt-and-separate-mcp-inventory',
  'selected-mcp-reply-received',
  'specified-browser-navigation-failure',
  'manual-navigation-message-and-timer',
  'correlated-receipt-and-revocation',
]);

// The runner keeps test output in memory and emits only the protocol below.
module.exports = async function* (events) {
  const name = process.env.FOLIOME_GATE_TEST;
  const file = realpathSync(process.env.FOLIOME_GATE_FILE);
  const counts = { passed: 0, failed: 0, blocked: 0, skipped: 0, roots: 0 };
  const checkpoints = {};
  let planned = 0;
  const runtime = [];
  const binaries = {};
  for await (const { type, data } of events) {
    if (data.file !== file) continue;
    if (type === 'test:diagnostic' && data.message.startsWith('checkpoint=')) {
      const checkpoint = data.message.slice('checkpoint='.length);
      if (safeCheckpoints.has(checkpoint))
        checkpoints[checkpoint] = (checkpoints[checkpoint] ?? 0) + 1;
      const binary =
        /^(arm64-(node|codex)-executable) sha256=([a-f0-9]{64}) size=([1-9]\d{0,8})$/.exec(
          checkpoint,
        );
      if (binary && Number(binary[4]) <= 512 * 1024 ** 2) {
        checkpoints[binary[1]] = (checkpoints[binary[1]] ?? 0) + 1;
        binaries[binary[2]] = { sha256: binary[3], size: Number(binary[4]) };
      }
      const call =
        /^archive-worker-argv sha=([a-f0-9]{40}) worker=([a-f0-9]{64}) count=(\d{1,2})$/.exec(
          checkpoint,
        );
      if (call && runtime.length < 4)
        runtime.push({ sha: call[1], workerSha256: call[2], argvCount: Number(call[3]) });
    }
    if (type === 'test:plan' && data.nesting > 0) planned += data.count;
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.nesting === 0) {
      if (data.name !== name || !data.line) continue;
      counts.roots++;
    }
    if (data.skip || data.todo) {
      counts.skipped++;
    } else if (type === 'test:pass') {
      counts.passed++;
    } else {
      const error = data.details.error;
      if (error?.failureType === 'subtestsFailed') continue;
      const cause = error?.cause;
      if (
        error?.failureType !== 'testCodeFailure' ||
        /(?:^|\n)BLOCKED:|^source-url$|^ERR_RELEASE_CHECK_IMPORT$/.test(cause?.message ?? '') ||
        cause?.code === 'ERR_RELEASE_CHECK_IMPORT' ||
        cause?.code === 'MODULE_NOT_FOUND'
      )
        counts.blocked++;
      else counts.failed++;
    }
  }
  yield JSON.stringify({
    ...counts,
    checkpoints,
    planned,
    ...(runtime.length && { runtime }),
    ...(Object.keys(binaries).length && { binaries }),
  });
};

if (require.main === module) {
  const { run } = require('node:test');
  const { parse } = require('node:path');
  const file = process.env.FOLIOME_GATE_FILE;
  const name = process.env.FOLIOME_GATE_TEST;
  const timeout = Number(process.env.FOLIOME_GATE_TEST_TIMEOUT);
  if (!file || !name || !parse(file).base.endsWith('.test.ts')) process.exit(2);
  const events = run({
    files: [file],
    execArgv: ['--require', './scripts/checks/check-set.cjs'],
    testNamePatterns: [new RegExp('^' + RegExp.escape(name) + '$', 'u')],
    ...(Number.isSafeInteger(timeout) && timeout > 0 && { timeout }),
  });
  events.on('test:fail', () => {
    process.exitCode = 1;
  });
  // Drain file-execution events through the same reporter used for all selected rows.
  void (async () => {
    for await (const report of module.exports(events)) process.stdout.write(report);
  })();
}
