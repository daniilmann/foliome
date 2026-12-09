const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');

const {
  createRecoveryDisplayReceipt,
  matchRecoveryDisplayReceipt,
}: {
  createRecoveryDisplayReceipt: (
    confirmation: string,
    ownerUid: number,
    committed: boolean,
  ) => { id: string; outcome: string };
  matchRecoveryDisplayReceipt: (
    record: unknown,
    confirmation: unknown,
    ownerUid: unknown,
  ) => 'target' | 'source' | undefined;
} = require('../../../base/install-production.js');

const confirmation = 'a'.repeat(64);
const ownerUid = 826431;

test('recovery display receipts identify both outcomes without exposing their inputs', () => {
  for (const [committed, outcome] of [
    [true, 'target'],
    [false, 'source'],
  ] as const) {
    const record = createRecoveryDisplayReceipt(confirmation, ownerUid, committed);
    assert.deepEqual(Object.keys(record).sort(), ['id', 'outcome']);
    assert.match(record.id, /^[a-f0-9]{64}$/);
    assert.notEqual(record.id, confirmation);
    assert.equal(record.outcome, outcome);
    assert.equal(JSON.stringify(record).includes(confirmation), false);
    assert.equal(JSON.stringify(record).includes(String(ownerUid)), false);
    assert.equal(matchRecoveryDisplayReceipt(record, confirmation, ownerUid), outcome);
  }
});

test('recovery display matching rejects different bindings and malformed receipts', () => {
  const record = createRecoveryDisplayReceipt(confirmation, ownerUid, true);
  assert.equal(matchRecoveryDisplayReceipt(record, 'b'.repeat(64), ownerUid), undefined);
  assert.equal(matchRecoveryDisplayReceipt(record, confirmation, ownerUid + 1), undefined);
  assert.equal(matchRecoveryDisplayReceipt(record, undefined, ownerUid), undefined);
  assert.equal(matchRecoveryDisplayReceipt(record, confirmation, undefined), undefined);
  assert.equal(matchRecoveryDisplayReceipt(undefined, confirmation, ownerUid), undefined);
  for (const invalid of [
    null,
    { ...record, id: 'invalid' },
    { ...record, outcome: 'other' },
    { ...record, extra: true },
  ])
    assert.equal(matchRecoveryDisplayReceipt(invalid, confirmation, ownerUid), undefined);
});

type Attempt = {
  confirmation: string;
  uid: number;
  handoff: { version: string; fromVersion: string };
};
type Status = 'pending' | 'source' | 'target' | undefined;
const {
  presentRecoveryOutcome,
  readRecoveryOutcome,
}: {
  presentRecoveryOutcome: (
    attempt: Attempt,
    ports: {
      readStatus: (attempt: Attempt) => Promise<Status>;
      confirmRetry: (message: string) => Promise<boolean>;
      showResult: (message: string) => Promise<void>;
    },
  ) => Promise<void>;
  readRecoveryOutcome: (
    attempt: Attempt,
    ports: {
      currentConfirmation: (handoff: Attempt['handoff']) => Promise<string | undefined>;
      readReceipt: (confirmation: string, uid: number) => Promise<Status>;
    },
  ) => Promise<Status>;
} = require('../../../base/launcher.js');

const attempt: Attempt = {
  confirmation,
  uid: ownerUid,
  handoff: { version: '2.0.0', fromVersion: '1.0.0' },
};

test('shows an already verified recovery outcome before offering any retry', async () => {
  for (const [status, version] of [
    ['source', attempt.handoff.fromVersion],
    ['target', attempt.handoff.version],
  ] as const) {
    const events: string[] = [];
    await presentRecoveryOutcome(attempt, {
      readStatus: async (actual) => {
        assert.equal(actual, attempt);
        events.push('read');
        return status;
      },
      confirmRetry: async () => {
        events.push('confirm');
        return false;
      },
      showResult: async (message) => {
        events.push(`result:${message}`);
      },
    });
    assert.equal(events.length, 2);
    assert.equal(events[0], 'read');
    assert.match(events[1], new RegExp(`^result:.*${version.replaceAll('.', '\\.')}`));
  }
});

test('closing a pending or unknown recovery observation does not read again', async () => {
  for (const status of ['pending', undefined] as const) {
    const events: string[] = [];
    await presentRecoveryOutcome(attempt, {
      readStatus: async () => {
        events.push('read');
        return status;
      },
      confirmRetry: async (message) => {
        events.push(`confirm:${message}`);
        return false;
      },
      showResult: async () => {
        events.push('result');
      },
    });
    assert.equal(events.length, 2);
    assert.equal(events[0], 'read');
    assert.match(
      events[1],
      status === 'pending' ? /^confirm:.*Ожидается/i : /^confirm:.*не подтверждён/i,
    );
  }
});

test('manual recovery retry reads fresh status once and ends on a verified result', async () => {
  for (const initial of ['pending', undefined] as const) {
    for (const [outcome, version] of [
      ['source', attempt.handoff.fromVersion],
      ['target', attempt.handoff.version],
    ] as const) {
      const events: string[] = [];
      const statuses: Status[] = [initial, outcome];
      await presentRecoveryOutcome(attempt, {
        readStatus: async (actual) => {
          assert.equal(actual, attempt);
          events.push('read');
          return statuses.shift();
        },
        confirmRetry: async (message) => {
          events.push(`confirm:${message}`);
          return true;
        },
        showResult: async (message) => {
          events.push(`result:${message}`);
        },
      });
      assert.equal(events.length, 4);
      assert.equal(events[0], 'read');
      assert.match(
        events[1],
        initial === 'pending' ? /^confirm:.*Ожидается/i : /^confirm:.*не подтверждён/i,
      );
      assert.equal(events[2], 'read');
      assert.match(events[3], new RegExp(`^result:.*${version.replaceAll('.', '\\.')}`));
    }
  }
});

test('manual recovery retry reports a fresh pending or unknown status before closing', async () => {
  for (const next of ['pending', undefined] as const) {
    const events: string[] = [];
    let reads = 0;
    await presentRecoveryOutcome(attempt, {
      readStatus: async () => {
        events.push('read');
        return reads++ === 0 ? undefined : next;
      },
      confirmRetry: async (message) => {
        events.push(`confirm:${message}`);
        return reads === 1;
      },
      showResult: async () => {
        events.push('result');
      },
    });
    assert.equal(events.length, 4);
    assert.deepEqual([events[0], events[2]], ['read', 'read']);
    assert.match(events[1], /^confirm:.*не подтверждён/i);
    assert.match(
      events[3],
      next === 'pending' ? /^confirm:.*Ожидается/i : /^confirm:.*не подтверждён/i,
    );
  }
});

test('observes a matching fence as pending without reading a receipt', async () => {
  const calls: unknown[] = [];
  assert.equal(
    await readRecoveryOutcome(attempt, {
      currentConfirmation: async (handoff) => {
        calls.push(handoff);
        return confirmation;
      },
      readReceipt: async (...args) => {
        calls.push(args);
        return 'target';
      },
    }),
    'pending',
  );
  assert.deepEqual(calls, [attempt.handoff]);
});

test('observes a fresh bound receipt only while the fence remains absent', async () => {
  for (const outcome of ['source', 'target'] as const) {
    const calls: unknown[] = [];
    assert.equal(
      await readRecoveryOutcome(attempt, {
        currentConfirmation: async (handoff) => {
          calls.push(['fence', handoff]);
          return undefined;
        },
        readReceipt: async (id, uid) => {
          calls.push(['receipt', id, uid]);
          return outcome;
        },
      }),
      outcome,
    );
    assert.deepEqual(calls, [
      ['fence', attempt.handoff],
      ['receipt', confirmation, ownerUid],
      ['fence', attempt.handoff],
    ]);
  }
});

test('rechecks after a pending fence disappears and reads the fresh result', async () => {
  let fence: string | undefined = confirmation;
  let receiptReads = 0;
  const ports = {
    currentConfirmation: async () => fence,
    readReceipt: async (id: string, uid: number): Promise<Status> => {
      assert.equal(id, confirmation);
      assert.equal(uid, ownerUid);
      receiptReads++;
      return 'target';
    },
  };
  assert.equal(await readRecoveryOutcome(attempt, ports), 'pending');
  fence = undefined;
  assert.equal(await readRecoveryOutcome(attempt, ports), 'target');
  assert.equal(receiptReads, 1);
});

test('does not attribute a sibling attempt or a replacement fence to this attempt', async () => {
  const sibling = 'b'.repeat(64);
  let receipts = 0;
  assert.equal(
    await readRecoveryOutcome(attempt, {
      currentConfirmation: async () => sibling,
      readReceipt: async () => {
        receipts++;
        return 'target';
      },
    }),
    undefined,
  );
  assert.equal(receipts, 0);
  let reads = 0;
  assert.equal(
    await readRecoveryOutcome(attempt, {
      currentConfirmation: async () => (reads++ === 0 ? undefined : sibling),
      readReceipt: async () => 'target',
    }),
    undefined,
  );
  assert.equal(reads, 2);
});

test('unavailable or unreadable observations never establish a recovery result', async () => {
  for (const failure of ['fence', 'receipt', 'recheck', 'missing', 'foreign'] as const) {
    let fences = 0;
    const foreign = createRecoveryDisplayReceipt('b'.repeat(64), ownerUid, true);
    assert.equal(
      await readRecoveryOutcome(attempt, {
        currentConfirmation: async () => {
          fences++;
          if (failure === 'fence' || (failure === 'recheck' && fences === 2))
            throw Error('unreadable');
          return undefined;
        },
        readReceipt: async (id, uid) => {
          if (failure === 'receipt') throw Error('unreadable');
          if (failure === 'foreign') return matchRecoveryDisplayReceipt(foreign, id, uid);
          return failure === 'missing' ? undefined : 'target';
        },
      }),
      undefined,
    );
  }
});
