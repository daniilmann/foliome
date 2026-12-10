'use strict';

const { realpathSync } = require('node:fs');
const { relative } = require('node:path');
const responseFaults = new Map([
  ['archive-cli-output-wrapper-mismatch', 'archived-cli-output-wrapper-mismatch'],
  ['archive-cli-response-mismatch', 'archived-cli-response-mismatch'],
]);

function failure(error) {
  const cause = error?.cause;
  const message = cause?.message ?? '';
  if (error?.failureType === 'subtestsFailed')
    return { state: 'BLOCKED', reason: 'subtest-incomplete' };
  if (error?.failureType === 'testTimeoutFailure')
    return { state: 'BLOCKED', reason: 'test-timeout' };
  if (error?.failureType === 'cancelledByParent')
    return { state: 'BLOCKED', reason: 'test-cancelled' };
  if (cause?.code === 'ERR_RELEASE_CHECK_IMPORT' || cause?.code === 'MODULE_NOT_FOUND')
    return { state: 'BLOCKED', reason: 'test-import-unavailable' };
  if (message.includes('publisher signing tools or local trust service unavailable'))
    return { state: 'BLOCKED', reason: 'signer-tool-unavailable' };
  if (message.includes('browserType.launch'))
    return { state: 'BLOCKED', reason: 'browser-runtime-unavailable' };
  if (/\blisten (?:EPERM|EACCES|EADDRINUSE)\b/.test(message))
    return { state: 'BLOCKED', reason: 'loopback-unavailable' };
  const version = /^(BLOCKED: )?archived (node|codex) version (mismatch|unavailable)$/.exec(
    message,
  );
  if (cause?.code === 'ERR_ASSERTION' && version) {
    return {
      state: version[1] ? 'BLOCKED' : 'FAIL',
      reason: `archived-${version[2]}-version-${version[3]}`,
    };
  }
  if (
    /(?:^|\n)BLOCKED:|^source-url$/.test(message) ||
    ['ENOENT', 'EPERM', 'EACCES', 'EADDRINUSE', 'ENOSPC'].includes(cause?.code)
  )
    return { state: 'BLOCKED', reason: 'fixture-unavailable' };
  if (error?.failureType !== 'testCodeFailure')
    return { state: 'BLOCKED', reason: 'test-process-unavailable' };
  return cause?.code === 'ERR_ASSERTION'
    ? { state: 'FAIL', reason: 'assertion-mismatch' }
    : { state: 'BLOCKED', reason: 'fixture-execution-error' };
}

function observe(branch, message) {
  if (!message.startsWith('checkpoint=')) return;
  const value = message.slice('checkpoint='.length);
  const reason = responseFaults.get(value);
  if (
    reason &&
    branch.expected.some(
      (event) => event.kind === 'output' || (event.kind === 'runtime' && event.shape === 'legacy'),
    )
  )
    branch.responseFault ??= { state: 'FAIL', reason };
  if (branch.expected.some((event) => event.kind === 'checkpoint' && event.value === value))
    branch.checkpoints.push(value);
  const binary = /^(arm64-(node|codex)-executable) sha256=([a-f0-9]{64}) size=([1-9]\d{0,8})$/.exec(
    value,
  );
  if (
    binary &&
    Number(binary[4]) <= 512 * 1024 ** 2 &&
    branch.expected.some((event) => event.kind === 'checkpoint' && event.value === binary[1])
  ) {
    branch.checkpoints.push(binary[1]);
    branch.binaries[binary[2]] = { sha256: binary[3], size: Number(binary[4]) };
  }
  const runtime =
    /^archive-worker-argv shape=(tools|additional_tools|legacy) sha=([a-f0-9]{40}) worker=([a-f0-9]{64}) binary=([a-f0-9]{64}) argv=([a-f0-9]{64}) cwd=(700) count=([1-9]\d?)$/.exec(
      value,
    );
  if (
    runtime &&
    branch.expected.some((event) => event.kind === 'runtime' && event.shape === runtime[1])
  )
    branch.runtime.push({
      shape: runtime[1],
      sha: runtime[2],
      workerSha256: runtime[3],
      binarySha256: runtime[4],
      argvSha256: runtime[5],
      cwdMode: runtime[6],
      argvCount: Number(runtime[7]),
    });
  const exit = /^archive-worker-exit shape=(tools|additional_tools|legacy) code=(\d{1,3})$/.exec(
    value,
  );
  if (exit && branch.expected.some((event) => event.kind === 'exit' && event.shape === exit[1]))
    branch.exits.push({ shape: exit[1], code: Number(exit[2]) });
  const catalog =
    /^archive-model-catalog version=(\d+\.\d+\.\d+) mode=tools use_responses_lite=false sha256=([a-f0-9]{64})$/.exec(
      value,
    );
  if (catalog && branch.expected.some((event) => event.kind === 'catalog'))
    branch.catalogs.push({
      version: catalog[1],
      mode: 'tools',
      useResponsesLite: false,
      sha256: catalog[2],
    });
  const output =
    /^archive-responses-output shape=(tools|additional_tools) type=(function_call_output) count=(3) search=([0-9])$/.exec(
      value,
    );
  if (
    output &&
    branch.expected.some((event) => event.kind === 'output' && event.shape === output[1])
  )
    branch.outputs.push({
      shape: output[1],
      type: output[2],
      count: Number(output[3]),
      searchReceipts: Number(output[4]),
    });
}

function omission(data) {
  if (data.todo !== undefined && data.todo !== false) return 'todo';
  if (data.skip !== undefined && data.skip !== false) return 'skip';
}

async function suite(events) {
  const counts = { passed: 0, failed: 0, blocked: 0, skipped: 0, todo: 0 };
  const reasons = new Set();
  const failures = new Set();
  const omitted = [];
  const terminals = new Map();
  let root;
  for await (const { type, data } of events) {
    if (type === 'test:start' && data.nesting === 0) root = data;
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const identity = {
      file: data.file && relative(process.cwd(), data.file),
      root: root && data.file === root.file ? root.name : null,
      name: data.name,
      nesting: data.nesting,
    };
    const key = JSON.stringify([identity.file, identity.root, identity.name, identity.nesting]);
    terminals.set(key, (terminals.get(key) ?? 0) + 1);
    const kind = omission(data);
    if (kind) {
      counts[kind === 'skip' ? 'skipped' : 'todo']++;
      omitted.push({ kind, ...identity });
    } else if (type === 'test:pass') {
      counts.passed++;
    } else {
      const error = data.details.error;
      if (error?.failureType === 'subtestsFailed') continue;
      const result = failure(error);
      counts[result.state === 'FAIL' ? 'failed' : 'blocked']++;
      (result.state === 'FAIL' ? failures : reasons).add(result.reason);
    }
  }
  const duplicates = [
    ...new Set(
      omitted.map((item) => JSON.stringify([item.file, item.root, item.name, item.nesting])),
    ),
  ].filter((key) => terminals.get(key) > 1);
  return {
    ...counts,
    reasons: [...reasons].sort(),
    failures: [...failures].sort(),
    omitted,
    duplicates,
  };
}

// Test stdout and test error contents never form part of the report.
module.exports = async function* (events) {
  if (process.env.FOLIOME_GATE_FULL_SUITE === '1') {
    yield JSON.stringify(await suite(events));
    return;
  }
  const name = process.env.FOLIOME_GATE_TEST;
  const file = realpathSync(process.env.FOLIOME_GATE_FILE);
  const expected = JSON.parse(process.env.FOLIOME_GATE_EXPECTATIONS ?? '{"root":[],"subcases":[]}');
  const createBranch = (name, expected) => ({
    name,
    expected,
    checkpoints: [],
    runtime: [],
    exits: [],
    binaries: {},
    catalogs: [],
    outputs: [],
    count: 0,
    state: 'BLOCKED',
    reason: 'subcase-not-executed',
  });
  const root = createBranch(name, expected.root);
  const subcases = new Map(
    expected.subcases.map(({ name, events }) => [name, createBranch(name, events)]),
  );
  const active = [];
  let auxiliaryFailure;
  for await (const { type, data } of events) {
    if (data.file !== file) continue;
    const level = data.nesting;
    if (type === 'test:start') {
      active.length = level;
      const branch =
        level === 0 && data.name === name
          ? root
          : level === 1 && active[0]?.branch === root
            ? subcases.get(data.name)
            : undefined;
      active[level] = { line: data.line, column: data.column, branch };
    }
    const current = active[level];
    if (
      type === 'test:diagnostic' &&
      current?.branch &&
      current.line === data.line &&
      current.column === data.column
    )
      observe(current.branch, data.message);
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const result = omission(data)
      ? { state: 'BLOCKED', reason: omission(data) === 'todo' ? 'test-todo' : 'test-skipped' }
      : type === 'test:pass'
        ? { state: 'PASS', reason: 'test-completed' }
        : failure(data.details.error);
    if (current?.branch?.name === data.name && current.line === data.line) {
      current.branch.count++;
      Object.assign(current.branch, result);
    } else if (type === 'test:fail' || (active[0]?.branch === root && omission(data))) {
      if (!auxiliaryFailure || result.state === 'FAIL') auxiliaryFailure = result;
    }
  }
  const clean = ({
    name,
    count,
    state,
    reason,
    checkpoints,
    runtime,
    exits,
    binaries,
    catalogs,
    outputs,
    responseFault,
  }) => ({
    name,
    count,
    state,
    reason,
    checkpoints,
    runtime,
    exits,
    binaries,
    catalogs,
    outputs,
    ...responseFault,
  });
  yield JSON.stringify({
    root: clean(root),
    subcases: [...subcases.values()].map(clean),
    auxiliaryFailure,
  });
};

if (require.main === module) {
  const { run } = require('node:test');
  const { parse } = require('node:path');
  const suite = process.env.FOLIOME_GATE_FULL_SUITE === '1';
  const file = process.env.FOLIOME_GATE_FILE;
  const name = process.env.FOLIOME_GATE_TEST;
  const timeout = Number(process.env.FOLIOME_GATE_TEST_TIMEOUT);
  const excluded = JSON.parse(process.env.FOLIOME_GATE_EXCLUDED_SUBCASES ?? '[]');
  if (!suite && (!file || !name || !parse(file).base.endsWith('.test.ts'))) process.exit(2);
  const events = run({
    files: suite ? JSON.parse(process.env.FOLIOME_GATE_FILES) : [file],
    concurrency: 1,
    execArgv: ['--require', './scripts/checks/check-set.cjs'],
    ...(!suite && { testNamePatterns: [new RegExp('^' + RegExp.escape(name) + '$', 'u')] }),
    ...(excluded.length && {
      testSkipPatterns: excluded.map((name) => new RegExp('^' + RegExp.escape(name) + '$', 'u')),
    }),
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
