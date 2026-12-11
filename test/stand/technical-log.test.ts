const assert = require('node:assert/strict');
const test = require('node:test');
const {
  mkdtemp,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createTechnicalLog } = require('../../core/adapters/technical-log.ts');

const {
  savedDiagnostics,
  verifySavedLoginTrace,
}: typeof import('./support/login-diagnostics.ts') = require('./support/login-diagnostics.ts');

// Proposed public contract: fixed records, one session at a time, and an awaitable drain.
// setLevel is called by the trusted owner adapter; the logger accepts only fixed levels.
async function withLog(run: (fixture: any) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'technical-log-stand-'));
  const directory = join(root, 'logs');
  await mkdir(directory, { mode: 0o700 });
  const unavailable: string[] = [];
  const log = createTechnicalLog({
    directory,
    now: () => new Date('2026-01-02T03:04:05.000Z'),
    onUnavailable: (code: string) => unavailable.push(code),
  });
  try {
    await run({ log, root, directory, unavailable });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function records(directory: string) {
  const names: string[] = await readdir(directory);
  assert.ok(names.every((name) => name.endsWith('.jsonl')));
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  for (const name of names) assert.equal((await stat(join(directory, name))).mode & 0o777, 0o600);
  const bytes = (
    await Promise.all(names.map((name) => readFile(join(directory, name), 'utf8')))
  ).join('');
  assert.ok(bytes.length === 0 || bytes.endsWith('\n'));
  return {
    bytes,
    rows: bytes.trim()
      ? bytes
          .trim()
          .split('\n')
          .map((line: string) => JSON.parse(line))
      : [],
  };
}

test('technical log defaults to error and flushes the bounded session ring on error', async () => {
  await withLog(async ({ log, directory }: any) => {
    log.beginSession('synthetic-session');
    for (let index = 0; index < 2001; index++) {
      log.write({ level: 'debug', code: 'browser-event' });
    }
    log.write({ level: 'warn', code: 'channel-denied' });
    log.write({ level: 'info', code: 'started' });
    await log.drain();
    assert.deepEqual(await readdir(directory), []);

    log.write({ level: 'error', code: 'protocol-unavailable' });
    await log.drain();
    const { rows, bytes } = await records(directory);
    // The triggering error follows the 2,000 most recent buffered entries.
    assert.equal(rows.length, 2001);
    assert.deepEqual(
      rows.slice(-3).map((row: any) => row.code),
      ['channel-denied', 'started', 'protocol-unavailable'],
    );
    assert.ok(!bytes.includes('synthetic-private-marker'));
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ['at', 'code', 'level', 'sessionId']);
      assert.equal(row.at, '2026-01-02T03:04:05.000Z');
      assert.equal(row.sessionId, 'synthetic-session');
      assert.ok(['info', 'debug', 'warn', 'error'].includes(row.level));
      assert.ok(
        ['started', 'browser-event', 'channel-denied', 'protocol-unavailable'].includes(row.code),
      );
    }
  });
});

test('trusted owner can enable the fixed warn, info and debug levels', async () => {
  await withLog(async ({ log, directory }: any) => {
    log.beginSession('synthetic-session');
    log.setLevel('warn');
    log.write({ level: 'warn', code: 'channel-denied' });
    log.setLevel('info');
    log.write({ level: 'info', code: 'started' });
    await log.drain();
    assert.deepEqual(
      (await records(directory)).rows.map((row: any) => row.code),
      ['channel-denied', 'started'],
    );
    log.setLevel('debug');
    log.write({ level: 'debug', code: 'browser-event' });
    await log.drain();
    assert.deepEqual(
      (await records(directory)).rows.map((row: any) => row.code),
      ['channel-denied', 'started', 'browser-event'],
    );
    for (const level of ['trace', '', 'INFO']) {
      assert.throws(() => log.setLevel(level));
    }
  });
});

test('technical log rejects open record shapes and never writes arbitrary data', async () => {
  await withLog(async ({ log, directory }: any) => {
    log.beginSession('synthetic-session');
    log.setLevel('debug');
    assert.throws(() =>
      log.write({ level: 'info', code: 'started', extra: 'synthetic-private-marker' }),
    );
    assert.throws(() => log.write({ level: 'trace', code: 'started' }));
    assert.throws(() => log.write({ level: 'info', code: 'synthetic-private-marker' }));
    log.write({ level: 'info', code: 'started' });
    await log.drain();
    const { rows, bytes } = await records(directory);
    assert.equal(rows.length, 1);
    assert.ok(!bytes.includes('synthetic-private-marker'));
  });
});

test('log failure reports one compact code per session without stopping later writes', async () => {
  await withLog(async ({ log, directory, unavailable }: any) => {
    log.beginSession('synthetic-session');
    log.setLevel('debug');
    await rm(directory, { recursive: true });
    await writeFile(directory, '');
    log.write({ level: 'debug', code: 'browser-event' });
    log.write({ level: 'debug', code: 'browser-event' });
    await log.drain();
    assert.deepEqual(unavailable, ['log-unavailable']);
    log.beginSession('synthetic-next-session');
    log.write({ level: 'debug', code: 'browser-event' });
    await log.drain();
    assert.deepEqual(unavailable, ['log-unavailable', 'log-unavailable']);
    await rm(directory);
    await mkdir(directory, { mode: 0o700 });
    log.write({ level: 'debug', code: 'browser-event' });
    await log.drain();
    assert.deepEqual(await readdir(directory), []);
    log.beginSession('synthetic-recovered-session');
    log.write({ level: 'debug', code: 'browser-event' });
    await log.drain();
    assert.ok((await records(directory)).rows.some((row: any) => row.code === 'browser-event'));
    assert.deepEqual(unavailable, ['log-unavailable', 'log-unavailable']);
  });
});

test('technical log rotates on local date, file size, total size and retention age', async () => {
  const root = await mkdtemp(join(tmpdir(), 'technical-log-rotation-'));
  const directory = join(root, 'logs');
  try {
    await mkdir(directory, { mode: 0o700 });
    const full = 10_000_000;
    for (const name of [
      '2025-11-01.0000.jsonl',
      '2026-01-02.0000.jsonl',
      ...Array.from(
        { length: 10 },
        (_, i) => '2026-01-01.' + String(i).padStart(4, '0') + '.jsonl',
      ),
    ]) {
      const file = await open(join(directory, name), 'wx', 0o600);
      try {
        await file.truncate(full);
      } finally {
        await file.close();
      }
    }
    let date = new Date(2026, 0, 2, 12);
    const unavailable: string[] = [];
    const log = createTechnicalLog({
      directory,
      now: () => date,
      onUnavailable: (code: string) => unavailable.push(code),
    });
    log.beginSession('synthetic-rotation');
    log.setLevel('info');
    log.write({ level: 'info', code: 'started' });
    await log.drain();
    const afterSize: string[] = await readdir(directory);
    assert.ok(!afterSize.includes('2025-11-01.0000.jsonl'));
    assert.ok(!afterSize.includes('2026-01-01.0000.jsonl'));
    assert.ok(afterSize.includes('2026-01-02.0001.jsonl'));
    const sizes = await Promise.all(
      afterSize.map(async (name) => (await stat(join(directory, name))).size),
    );
    assert.ok(sizes.every((size) => size <= full));
    assert.ok(sizes.reduce((total, size) => total + size, 0) <= 100_000_000);
    date = new Date(2026, 0, 3, 12);
    log.write({ level: 'info', code: 'started' });
    await log.drain();
    const newest = JSON.parse(await readFile(join(directory, '2026-01-03.0000.jsonl'), 'utf8'));
    assert.equal(newest.code, 'started');
    assert.deepEqual(unavailable, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const preparationFailureCodes = [
  'source-frame-changed',
  'source-target-unsupported',
  'source-target-message',
  'source-target-setup',
  'source-session-closed',
  'source-window-closed',
  'login-document-check',
  'login-structure-check',
  'login-snapshot-check',
  'login-policy-check',
  'login-observation-failed',
];

for (const code of preparationFailureCodes) {
  test(`fixed preparation failure ${code} survives endSession at the default level`, async () => {
    await withLog(async ({ log, directory }: any) => {
      log.beginSession('synthetic-session');
      log.write({ level: 'error', code });
      log.endSession();
      await log.drain();
      const { rows, bytes } = await records(directory);
      assert.equal(rows.length, 1);
      assert.deepEqual(Object.keys(rows[0]).sort(), ['at', 'code', 'level', 'sessionId']);
      assert.equal(rows[0].code, code);
      assert.equal(rows[0].level, 'error');
      assert.equal(rows[0].sessionId, 'synthetic-session');
      assert.ok(!bytes.includes('synthetic-private-marker'));
    });
  });
}

test('preparation failure records reject extra fields and unknown codes', async () => {
  await withLog(async ({ log, directory }: any) => {
    log.beginSession('synthetic-session');
    log.write({ level: 'error', code: 'source-frame-changed' });
    assert.throws(() =>
      log.write({ level: 'error', code: 'source-frame-changed', url: 'synthetic-private-marker' }),
    );
    assert.throws(() => log.write({ level: 'error', code: 'synthetic-private-marker' }));
    log.endSession();
    await log.drain();
    const { rows, bytes } = await records(directory);
    assert.deepEqual(
      rows.map((row: any) => row.code),
      ['source-frame-changed'],
    );
    assert.ok(!bytes.includes('synthetic-private-marker'));
  });
});

test('preparation trace flushes ordered debug causes and terminal failure across endSession', async () => {
  await withLog(async ({ log, directory }: any) => {
    log.beginSession('synthetic-session');
    const events = [
      { level: 'debug', code: 'preparation-trace', operation: 'source-chrome', outcome: 'start' },
      {
        level: 'debug',
        code: 'preparation-trace',
        operation: 'source-chrome',
        outcome: 'ok',
        elapsedMs: 42,
      },
      {
        level: 'error',
        code: 'preparation-trace',
        operation: 'login-snapshot',
        outcome: 'failed',
        reason: 'snapshot-invalid',
      },
    ];
    log.write(events[0]);
    log.write(events[1]);
    await log.drain();
    assert.deepEqual(await readdir(directory), []);
    log.write(events[2]);
    log.endSession();
    await log.drain();
    const { rows } = await records(directory);
    assert.deepEqual(
      rows,
      events.map((event) => ({
        at: '2026-01-02T03:04:05.000Z',
        sessionId: 'synthetic-session',
        ...event,
      })),
    );
  });
});

test('preparation trace accepts only closed fields, enums and bounded numeric values', async () => {
  await withLog(async ({ log, directory }: any) => {
    log.beginSession('synthetic-session');
    log.setLevel('debug');
    const valid = {
      level: 'debug',
      code: 'preparation-trace',
      operation: 'source-chrome',
      outcome: 'ok',
      elapsedMs: 0,
    };
    const worker = {
      level: 'debug',
      code: 'preparation-trace',
      operation: 'worker-exit',
      outcome: 'closed',
      exitCode: 0,
    };
    const workerFailed = {
      ...worker,
      outcome: 'failed',
      reason: 'nonzero-exit',
      exitCode: 255,
    };
    log.write(valid);
    log.write(worker);
    assert.throws(() => log.write({ ...worker, exitCode: 7 }));
    log.write(workerFailed);
    for (const invalid of [
      { ...valid, operation: 'synthetic-private-marker' },
      { ...valid, outcome: 'synthetic-private-marker' },
      { ...valid, reason: 'synthetic-private-marker' },
      { ...valid, extra: 'synthetic-private-marker' },
      { ...valid, exitCode: 0 },
      { ...valid, level: 'info' },
      { ...valid, elapsedMs: -1 },
      { ...valid, elapsedMs: 0.5 },
      { ...valid, elapsedMs: Number.MAX_SAFE_INTEGER + 1 },
      { ...valid, elapsedMs: '1' },
      { ...workerFailed, exitCode: -1 },
      { ...workerFailed, exitCode: 256 },
      { ...workerFailed, exitCode: 1.5 },
      { ...workerFailed, exitCode: '1' },
      { ...workerFailed, exitCode: null },
      { ...workerFailed, exitCode: { value: 1 } },
    ])
      assert.throws(() => log.write(invalid));
    await log.drain();
    const { rows, bytes } = await records(directory);
    assert.deepEqual(
      rows,
      [valid, worker, workerFailed].map((event) => ({
        at: '2026-01-02T03:04:05.000Z',
        sessionId: 'synthetic-session',
        ...event,
      })),
    );
    assert.ok(!bytes.includes('synthetic-private-marker'));
  });
});

for (const [operation, outcome, reason] of [
  ['source-chrome', 'ok', 'snapshot-invalid'],
  ['source-response', 'ok', 'nonzero-exit'],
  ['source-response', 'ok', 'snapshot-invalid'],
  ['source-chrome', 'start', 'nonzero-exit'],
]) {
  test(`preparation trace rejects incompatible ${operation} ${outcome} ${reason}`, async () => {
    await withLog(async ({ log }: any) => {
      log.beginSession('synthetic-session');
      log.setLevel('debug');
      assert.throws(() =>
        log.write({ level: 'debug', code: 'preparation-trace', operation, outcome, reason }),
      );
    });
  });
}

test('verifies saved login trace continuity and rejects incomplete or mixed records', async () => {
  const {
    rawMarker,
  }: typeof import('./support/worker-preparation.ts') = require('./support/worker-preparation.ts');
  const diagnostic = (row: object, index: number) => ({
    level: 'debug',
    code: 'preparation-trace',
    operation: 'login-diagnostic',
    outcome: 'ok',
    sequence: index + 1,
    ...row,
  });
  const pending = {
    level: 'debug',
    code: 'preparation-trace',
    operation: 'login-confirmation',
    outcome: 'pending',
    reason: 'manual-not-current',
  };
  const sourceDocument = { document: 1 };
  const context = { ...sourceDocument, context: 1, scope: 'main' };
  const form = { ...sourceDocument, attempt: 1 };
  const target = { document: 2 };
  const chain = [
    { reason: 'begin' },
    { reason: 'observer-installed' },
    { reason: 'document-commit', ...sourceDocument, direct: 'none', transfer: 'none' },
    { reason: 'observer-waiting', ...context },
    { reason: 'observer-ready', ...context },
    { reason: 'manual-accepted', ...context },
    { reason: 'native-post', ...form },
    { reason: 'document-commit', ...target, direct: 'stale', transfer: 'none' },
    { reason: 'attempt-refused', ...target, attempt: 1, decision: 'form-mismatch' },
    { reason: 'confirmation-slice', ...target },
    {
      reason: 'confirmation-inputs',
      ...target,
      activeLogin: 'no',
      directCurrent: 'no',
      transferCurrent: 'no',
    },
    { reason: 'confirmation-result', ...target, result: 'pending', decision: pending.reason },
  ].map(diagnostic);
  await withLog(async ({ log, directory }) => {
    log.beginSession('synthetic-record-envelope');
    log.setLevel('debug');
    log.write(pending);
    await log.drain();
    assert.deepEqual(
      (await records(directory)).rows.map(({ reason }: { reason: string }) => reason),
      [pending.reason],
    );
    assert.doesNotThrow(
      () => log.write(chain[0]),
      'technical journal accepts the beginning of a Debug login trace',
    );
    for (const row of chain.slice(1)) log.write(row);
    for (const field of [
      'url',
      'urlHash',
      'dom',
      'fieldName',
      'value',
      'payload',
      'loaderId',
      'frameId',
      'requestId',
      'executionContextId',
      'timestamp',
    ])
      assert.throws(() => log.write({ ...chain[4], [field]: rawMarker }), {
        message: 'invalid technical log record',
      });
    for (const sequence of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])
      assert.throws(() => log.write({ ...chain[0], sequence }), {
        message: 'invalid technical log record',
      });
    await log.drain();
    const { rows, bytes } = await records(directory);
    const saved = savedDiagnostics(rows);
    const projected = verifySavedLoginTrace(saved, rows);
    assert.deepEqual(projected, chain);
    assert.ok(!bytes.includes(rawMarker));
    assert.ok(!JSON.stringify(projected).includes('synthetic-record-envelope'));
    assert.ok(!JSON.stringify(projected).includes('2026-01-02T03:04:05.000Z'));

    const missingAttemptOutcome = saved.filter(({ reason }) => reason !== 'attempt-refused');
    for (const [broken, detail] of [
      [saved.slice(1), 'begin'],
      [saved.slice(0, -1), 'confirmation result'],
      [saved.toSpliced(4, 1), 'sequence'],
      [saved.toSpliced(4, 0, saved[4]), 'sequence'],
      [
        saved.toSpliced(4, 1, { ...saved[4], sessionId: 'other-synthetic-envelope' }),
        'mixed preparations',
      ],
      [saved.toSpliced(4, 1, { ...saved[4], context: 91 }), 'context reference'],
      [saved.toSpliced(8, 1, { ...saved[8], attempt: 91 }), 'attempt reference'],
      [saved.toSpliced(9, 1, { ...saved[9], document: 91 }), 'document reference'],
      [
        missingAttemptOutcome.map((row, index) => ({ ...row, sequence: index + 1 })),
        'attempt outcome',
      ],
      [saved.toSpliced(8, 1, { ...saved[8], reason: 'trace-overflow' }), 'recording gap'],
    ] as const)
      assert.throws(() => verifySavedLoginTrace(broken), {
        message: `incomplete saved Debug login trace: ${detail}`,
      });
    assert.equal(
      rows.filter(({ operation }: { operation: string }) => operation === pending.operation).length,
      1,
    );
  });

  await withLog(async ({ log, directory }) => {
    log.beginSession('synthetic-overflow');
    log.setLevel('debug');
    for (const row of chain) log.write(row);
    // Fill the existing writer queue with ordinary debug events after the complete chain.
    for (let count = 0; count <= 10_000; count++)
      log.write({ level: 'debug', code: 'browser-event' });
    await log.drain();
    const { rows } = await records(directory);
    const saved = savedDiagnostics(rows);
    assert.equal(saved.length, chain.length);
    assert.equal(rows.filter(({ code }: { code: string }) => code === 'queue-overflow').length, 1);
    assert.throws(() => verifySavedLoginTrace(saved, rows), {
      message: 'incomplete saved Debug login trace: journal queue overflow',
    });
  });

  await withLog(async ({ log, directory, unavailable }) => {
    log.beginSession('synthetic-debug-off');
    log.write({ level: 'debug', code: 'browser-event' });
    for (const row of chain) log.write(row);
    log.write({ level: 'error', code: 'protocol-unavailable' });
    await log.drain();
    const disabledRows = (await records(directory)).rows;
    assert.deepEqual(
      disabledRows.map(({ code }: { code: string }) => code),
      ['browser-event', 'protocol-unavailable'],
    );
    const disabled = savedDiagnostics(disabledRows);
    assert.throws(() => verifySavedLoginTrace(disabled), {
      message: 'incomplete saved Debug login trace: begin',
    });
    log.endSession();

    log.beginSession('synthetic-disk-loss');
    log.setLevel('debug');
    await rm(directory, { recursive: true });
    await writeFile(directory, '');
    for (const row of chain) log.write(row);
    await log.drain();
    assert.deepEqual(unavailable, ['log-unavailable']);
    assert.equal(await readFile(directory, 'utf8'), '');
    await rm(directory);
    await mkdir(directory, { mode: 0o700 });
    const unavailableTrace = savedDiagnostics((await records(directory)).rows);
    assert.throws(() => verifySavedLoginTrace(unavailableTrace), {
      message: 'incomplete saved Debug login trace: begin',
    });
  });
});

test('validates closed login diagnostics through installed consumers on new and previous records', async () => {
  const {
    rawMarker,
  }: typeof import('./support/worker-preparation.ts') = require('./support/worker-preparation.ts');
  type SavedDiagnostic = import('./support/login-diagnostics.ts').SavedDiagnostic;

  const source = { document: 1 };
  const target = { document: 2 };
  const context = { ...source, context: 1, scope: 'main' };
  const attempt = { ...source, attempt: 1 };
  const trace = <Row extends object>(row: Row, index: number) => ({
    level: 'debug',
    code: 'preparation-trace',
    operation: 'login-diagnostic',
    outcome: 'ok',
    sequence: index + 1,
    ...row,
  });

  for (const current of [false, true]) {
    for (const success of [true, false]) {
      const outcome = success ? 'ok' : 'pending';
      const confirmation = {
        level: 'debug',
        code: 'preparation-trace',
        operation: 'login-confirmation',
        outcome,
        ...(success ? {} : { reason: 'manual-not-current' }),
      };
      const chain = [
        { reason: 'begin' },
        { reason: 'observer-installed' },
        { ...source, reason: 'document-commit', direct: 'none', transfer: 'none' },
        { ...context, reason: 'observer-waiting' },
        { ...context, reason: 'observer-ready' },
        { ...context, reason: 'manual-accepted', ...(current ? { manualSource: 'enter' } : {}) },
        {
          ...attempt,
          reason: 'native-get',
          ...(current ? { nativeGetRegistration: success ? 'login-navigation' : 'unknown' } : {}),
        },
        {
          ...attempt,
          reason: 'navigation-requested',
          ...(current ? { navigationCause: success ? 'form' : 'unknown' } : {}),
        },
        {
          ...source,
          reason: 'document-request',
          ...(current ? { requestClass: 'document-get', requestRef: 1 } : { attempt: 1 }),
        },
        ...(current
          ? [
              {
                ...source,
                reason: 'document-redirect',
                decision: 'http-3xx',
                requestClass: 'document-get',
                requestRef: 1,
                ...(success ? { attempt: 1 } : {}),
              },
            ]
          : []),
        {
          ...target,
          reason: 'document-commit',
          attempt: 1,
          direct: 'stale',
          transfer: 'none',
          ...(current ? { requestRef: 1 } : {}),
        },
        {
          ...target,
          attempt: 1,
          ...(success
            ? { reason: 'transfer-applied' }
            : { reason: 'attempt-refused', decision: 'form-mismatch' }),
          ...(current ? { matchResult: success ? 'matched' : 'document-mismatch' } : {}),
        },
        { ...target, reason: 'confirmation-slice' },
        {
          ...target,
          reason: 'confirmation-inputs',
          activeLogin: 'no',
          directCurrent: 'no',
          transferCurrent: success ? 'yes' : 'no',
        },
        {
          ...target,
          reason: 'confirmation-result',
          result: outcome,
          ...(success ? {} : { decision: 'manual-not-current' }),
        },
      ].map(trace);

      await withLog(async ({ log, directory, unavailable }) => {
        log.beginSession('synthetic-record-envelope');
        log.setLevel('debug');
        log.write(confirmation);
        for (const row of chain) {
          assert.doesNotThrow(
            () => log.write(row),
            `${current ? 'new diagnostic' : 'previous fixture'} ${outcome}: journal must save ${row.reason}`,
          );
        }
        if (current) {
          const invalid = [
            ...[
              'url',
              'urlHash',
              'requestId',
              'sessionId',
              'dom',
              'fieldName',
              'value',
              'cdpEvent',
              'bankData',
              'password',
              'confirmationCode',
              'sessionData',
            ].map((field) => ({ ...chain[5], [field]: rawMarker })),
            { ...chain[5], manualSource: rawMarker },
            { ...chain[6], nativeGetRegistration: rawMarker },
            { ...chain[7], navigationCause: rawMarker },
            { ...chain[8], requestClass: rawMarker },
            { ...chain[11], matchResult: rawMarker },
            ...[0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1].map((requestRef) => ({
              ...chain[8],
              requestRef,
            })),
          ];
          for (const row of invalid)
            assert.throws(() => log.write(row), { message: 'invalid technical log record' });
        }
        await log.drain();
        const { rows, bytes } = await records(directory);
        const saved = savedDiagnostics(rows);
        const evidence = verifySavedLoginTrace(saved, rows);
        assert.deepEqual(evidence, chain);
        assert.ok(!bytes.includes(rawMarker));
        assert.ok(!JSON.stringify(evidence).includes('synthetic-record-envelope'));
        assert.ok(!JSON.stringify(evidence).includes('2026-01-02T03:04:05.000Z'));
        const outcomeRows = (journal: readonly { operation?: string }[]) =>
          journal.filter(({ operation }) => operation === 'login-confirmation');
        const savedOutcome = {
          ...confirmation,
          at: '2026-01-02T03:04:05.000Z',
          sessionId: 'synthetic-record-envelope',
        };
        assert.deepEqual(outcomeRows(rows), [savedOutcome]);

        if (current) {
          const resequence = (entries: SavedDiagnostic[]) =>
            entries.map((row, index) => ({ ...row, sequence: index + 1 }));
          const missing = saved.toSpliced(8, 1);
          const ambiguous = saved.toSpliced(8, 0, saved[8]);
          for (const broken of [missing, resequence(missing), resequence(ambiguous)]) {
            assert.throws(
              () => verifySavedLoginTrace(broken, rows),
              /incomplete saved Debug login trace/,
            );
          }

          if (success) {
            const commitIndex = 10;
            const commit = chain[commitIndex];
            const nextCommit = { ...commit, document: 3 };
            const nextDocument = chain
              .slice(commitIndex + 1)
              .map((row) => ({ ...row, document: 3 }));
            for (const [session, entries, detail] of [
              [
                'synthetic-reused-request',
                [...chain.slice(0, commitIndex + 1), nextCommit, ...nextDocument],
                'request reference',
              ],
              [
                'synthetic-mismatched-request',
                chain.toSpliced(
                  commitIndex,
                  1,
                  { ...chain[6], attempt: 2 },
                  { ...commit, attempt: 2 },
                  trace(
                    {
                      ...target,
                      reason: 'attempt-reset',
                      decision: 'document-replaced',
                      attempt: 2,
                    },
                    0,
                  ),
                ),
                'request attempt reference',
              ],
              [
                'synthetic-interrupted-request',
                [
                  ...chain.slice(0, commitIndex),
                  { ...chain[2], ...target },
                  nextCommit,
                  ...nextDocument,
                ],
                'request reference',
              ],
              [
                'synthetic-stale-request-document',
                chain.toSpliced(commitIndex + 1, 0, { ...chain[8], requestRef: 2 }),
                'request document generation',
              ],
              [
                'synthetic-stale-redirect-document',
                chain.toSpliced(
                  commitIndex + 1,
                  0,
                  { ...chain[8], ...target, requestRef: 2 },
                  { ...chain[9], requestRef: 2 },
                ),
                'request document generation',
              ],
            ] as const) {
              log.endSession();
              log.beginSession(session);
              log.write(confirmation);
              for (const [index, row] of entries.entries())
                log.write({ ...row, sequence: index + 1 });
              await log.drain();
              const written = (await records(directory)).rows.filter(
                ({ sessionId }: { sessionId: string }) => sessionId === session,
              );
              assert.throws(() => verifySavedLoginTrace(savedDiagnostics(written), written), {
                message: `incomplete saved Debug login trace: ${detail}`,
              });
              assert.deepEqual(outcomeRows(written), [{ ...savedOutcome, sessionId: session }]);
            }
          }

          log.endSession();
          log.beginSession('synthetic-disk-loss');
          log.write(confirmation);
          for (const row of chain.slice(0, -1)) log.write(row);
          await log.drain();
          const blocker = join(directory, 'synthetic-blocker');
          await writeFile(blocker, '');
          log.write(chain.at(-1));
          await log.drain();
          assert.deepEqual(unavailable, ['log-unavailable']);
          await rm(blocker);

          const written = (await records(directory)).rows.filter(
            ({ sessionId }: { sessionId: string }) => sessionId === 'synthetic-disk-loss',
          );
          assert.throws(() => verifySavedLoginTrace(savedDiagnostics(written), written), {
            message: 'incomplete saved Debug login trace: confirmation result',
          });
          assert.deepEqual(outcomeRows(written), [
            { ...savedOutcome, sessionId: 'synthetic-disk-loss' },
          ]);
        }
      });
    }
  }
});
