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
