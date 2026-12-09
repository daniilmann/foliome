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
      currentConfirmation: (handoff: Attempt['handoff']) => Promise<string | null | undefined>;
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

type DisplayHandoff = {
  kind: 'update';
  sha: string;
  current: string;
  previous: string | null;
  version: string;
  fromVersion: string;
  workflow: { id: number; runId: number; attempt: number };
  password: boolean;
};
type DisplayFence =
  | undefined
  | null
  | { boot: true }
  | { ownerUid: number; handoff: DisplayHandoff; nonce: string | null; sourceReceipt?: string };
const {
  readRecoveryDisplayConfirmation,
}: {
  readRecoveryDisplayConfirmation: (
    handoff: DisplayHandoff,
    uid: number,
    ports: { readFence: () => Promise<DisplayFence> },
  ) => Promise<string | null | undefined>;
} = require('../../../base/install-production.js');

const displayHandoff: DisplayHandoff = {
  kind: 'update',
  sha: 'b'.repeat(40),
  current: 'c'.repeat(40),
  previous: 'd'.repeat(40),
  version: '2.0.0',
  fromVersion: '1.0.0',
  workflow: { id: 1, runId: 2, attempt: 1 },
  password: true,
};
const nonce = 'e'.repeat(64);
const displayFence = {
  ownerUid,
  handoff: displayHandoff,
  nonce,
  sourceReceipt: 'f'.repeat(64),
};

test('keeps admission closed for stale boot evidence or a mismatched recovery pair', async (t) => {
  const read = (fence: DisplayFence) =>
    readRecoveryDisplayConfirmation(displayHandoff, ownerUid, { readFence: async () => fence });
  await t.test('absence is distinct from an empty or boot fence', async () => {
    assert.equal(await read(undefined), undefined);
    assert.equal(await read(null), null);
    assert.equal(await read({ boot: true }), null);
  });
  await t.test('legacy null nonce and mismatched identities are unbound', async () => {
    assert.equal(await read({ ownerUid, handoff: displayHandoff, nonce: null }), null);
    assert.equal(await read({ ...displayFence, ownerUid: ownerUid + 1 }), null);
    assert.equal(
      await read({ ...displayFence, handoff: { ...displayHandoff, sha: '1'.repeat(40) } }),
      null,
    );
    assert.equal(
      await read({
        ...displayFence,
        handoff: { ...displayHandoff, workflow: { id: 1, runId: 2, attempt: 2 } },
      }),
      null,
    );
  });
  await t.test('an unreadable fence is unavailable', async () => {
    assert.equal(
      await readRecoveryDisplayConfirmation(displayHandoff, ownerUid, {
        readFence: async () => {
          throw Error('unreadable');
        },
      }),
      null,
    );
  });
  await t.test('a matching modern fence binds the full handoff and nonce', async () => {
    const { createHash }: typeof import('node:crypto') = require('node:crypto');
    const { kind, sha, current, previous, version, fromVersion, workflow, password } =
      displayHandoff;
    const expected = createHash('sha256')
      .update(
        JSON.stringify([
          nonce,
          kind,
          sha,
          current,
          previous,
          version,
          fromVersion,
          workflow.id,
          workflow.runId,
          workflow.attempt,
          password,
        ]),
      )
      .digest('hex');
    const actual = await read(displayFence);
    assert.match(actual ?? '', /^[a-f0-9]{64}$/);
    assert.equal(actual, expected);
  });
});

type RetryCard = {
  kind: string;
  sha: string;
  from: string;
  to: string;
  checks: string;
  boundary: boolean;
  password: boolean;
  notes: string;
  node: string[];
  codex: string[];
  playwright: string[];
};
type SavedResult = { code: string; sha: string; retrySha?: string };
const {
  releaseCardWithRetry,
}: {
  releaseCardWithRetry: (
    card: RetryCard,
    result: SavedResult | undefined,
    currentSha: string,
  ) => RetryCard & { retry?: true };
} = require('../../../base/launcher.js');
const retryCard: RetryCard = {
  kind: 'update',
  sha: displayHandoff.sha,
  from: '1.0.0',
  to: '2.0.0',
  checks: 'pinned',
  boundary: false,
  password: true,
  notes: 'Synthetic release',
  node: ['26.13.1', '26.13.1'],
  codex: ['1.0.0', '1.0.0'],
  playwright: ['1.0.0', '1.0.0'],
};
const canceled: SavedResult = {
  code: 'admin-canceled',
  sha: displayHandoff.current,
  retrySha: retryCard.sha,
};

test('retries only the exact pending pair and repeats committed state safely', async (t) => {
  await t.test('marks the exact canceled update', () => {
    assert.deepEqual(releaseCardWithRetry(retryCard, canceled, displayHandoff.current), {
      ...retryCard,
      retry: true,
    });
    assert.equal(Object.hasOwn(retryCard, 'retry'), false);
  });
  await t.test('leaves other cards and results unchanged', () => {
    const cases: [RetryCard, SavedResult | undefined, string][] = [
      [{ ...retryCard, kind: 'previous' }, canceled, displayHandoff.current],
      [{ ...retryCard, sha: '1'.repeat(40) }, canceled, displayHandoff.current],
      [retryCard, canceled, '2'.repeat(40)],
      [{ ...retryCard, sha: displayHandoff.current }, canceled, displayHandoff.current],
      [retryCard, undefined, displayHandoff.current],
      [retryCard, { ...canceled, code: 'updated' }, displayHandoff.current],
      [retryCard, { ...canceled, retrySha: undefined }, displayHandoff.current],
    ];
    for (const [card, result, current] of cases)
      assert.deepEqual(releaseCardWithRetry(card, result, current), card);
  });
});

test('cancels administrator confirmation without applying either update', async () => {
  const { createHash }: typeof import('node:crypto') = require('node:crypto');
  const { kind, sha, current, previous, version, fromVersion, workflow, password } = displayHandoff;
  const oldConfirmation = createHash('sha256')
    .update(
      JSON.stringify([
        null,
        kind,
        sha,
        current,
        previous,
        version,
        fromVersion,
        workflow.id,
        workflow.runId,
        workflow.attempt,
        password,
      ]),
    )
    .digest('hex');
  for (const fence of [null, { ownerUid, handoff: displayHandoff, nonce: null }] as const) {
    let receiptReads = 0;
    assert.equal(
      await readRecoveryDisplayConfirmation(displayHandoff, ownerUid, {
        readFence: async () => fence,
      }),
      null,
    );
    const status = await readRecoveryOutcome(
      { confirmation: oldConfirmation, uid: ownerUid, handoff: displayHandoff },
      {
        currentConfirmation: async () =>
          readRecoveryDisplayConfirmation(displayHandoff, ownerUid, {
            readFence: async () => fence,
          }),
        readReceipt: async () => {
          receiptReads++;
          return 'target';
        },
      },
    );
    assert.equal(status, undefined);
    assert.equal(receiptReads, 0);
  }
});
