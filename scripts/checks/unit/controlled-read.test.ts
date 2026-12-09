const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { mkdtempDisposableSync }: typeof import('node:fs') = require('node:fs');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');
const { DatabaseSync }: typeof import('node:sqlite') = require('node:sqlite');
const { test }: typeof import('node:test') = require('node:test');

test('returns only the safe error when filtering fails after the outcome is saved', async () => {
  const { createActionProtocol } = await import('../../../core/adapters/store/action-protocol.ts');
  const { filterTextSnapshot } = await import('../../../core/domain/snapshot-filter.ts');
  const { createControlledRead } = await import('../../../core/use-cases/controlled-read.ts');
  using directory = mkdtempDisposableSync(join(tmpdir(), 'controlled-read-'));
  const databasePath = join(directory.path, 'protocol.sqlite');
  using database = new DatabaseSync(databasePath);
  const protocol = createActionProtocol(database, () => 1_700_000_000_000);

  const session = {
    sessionId: 'synthetic-session',
    sourceId: 'synthetic-source',
    accessId: 'synthetic-access',
    sessionActive: true,
    loginStep: false,
    snapshotNumber: 7,
  };
  const target = {
    nodeNumber: 2,
    identity: 'synthetic-heading',
    descriptor: 'h1',
    visible: true,
    enabled: true,
    sourceFrame: true,
    secretField: false,
    prohibited: null,
    text: 'Overview heading SyntheticPrivateObservationMarker',
  };
  const observation = { ...session, candidates: [target] };
  const command = {
    method: 'readText',
    actionClass: 'read',
    snapshotNumber: session.snapshotNumber,
    nodeNumber: target.nodeNumber,
  };

  function savedRows() {
    using reader = new DatabaseSync(databasePath, { readOnly: true });
    return {
      verdicts: reader.prepare('SELECT * FROM action_verdicts').all(),
      outcomes: reader.prepare('SELECT * FROM action_outcomes').all(),
    };
  }

  const order: string[] = [];
  let rowsAtFilter: ReturnType<typeof savedRows> | undefined;
  const reader = createControlledRead({
    getSession: () => session,
    collectTarget: Object.assign(async () => observation, {
      read: async () => {
        order.push('effect');
        return { ok: true as const, text: target.text };
      },
    }),
    protocol: {
      appendVerdict: (entry) => {
        const id = protocol.appendVerdict(entry);
        order.push('verdict saved');
        return id;
      },
      appendOutcome: async (entry) => {
        // Return a pending write before the committed row becomes visible.
        await Promise.resolve();
        protocol.appendOutcome(entry);
        order.push('outcome saved');
      },
    },
    captureSnapshot: async (snapshot) => {
      rowsAtFilter = savedRows();
      order.push('filter');
      const filtered = filterTextSnapshot({
        snapshot,
        page: { url: 'https://cabinet.invalid/', title: target.text },
        frames: [{ index: 0, host: 'cabinet.invalid', foreign: false, unavailable: false }],
        nodes: null,
        secrets: [],
      });
      return filtered.ok ? { ...filtered, image: { code: 'error' } } : filtered;
    },
    persistSnapshot: async () => {
      order.push('snapshot saved');
    },
    onProtocolUnavailable: () => {
      order.push('protocol unavailable');
    },
  });

  const result = await reader.read(command, observation);

  assert.deepEqual(result, { ok: false, code: 'internal' });
  assert.deepEqual(order, ['verdict saved', 'effect', 'outcome saved', 'filter']);
  assert.ok(rowsAtFilter);
  const { verdicts, outcomes } = rowsAtFilter;
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0].decision, 'allowed');
  assert.equal(verdicts[0].reason, 'allowed');
  assert.deepEqual(
    outcomes.map(({ verdict_id, status }) => ({ verdict_id, status })),
    [{ verdict_id: verdicts[0].id, status: 'ok' }],
  );
  assert.deepEqual(savedRows(), rowsAtFilter);
});
