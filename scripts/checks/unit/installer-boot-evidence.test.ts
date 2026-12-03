const assert = require('node:assert/strict');
const test = require('node:test');
const { matchesBootEvidence } = require('../../../base/install-platform.js');

test('boot evidence is bound to the active system policy and executor of this boot', () => {
  const bootId = 'c0d04ebb-462d-4c89-8f20-159087021234';
  const authority = {
    sha: 'a'.repeat(40),
    pfDigest: 'b'.repeat(64),
    executorUid: 778,
    executorGuid: '11111111-2222-4333-8444-555555555555',
  };
  const evidence = { ...authority, bootId, checkedAt: '2026-01-02T03:04:05.000Z' };
  assert.equal(matchesBootEvidence(evidence, authority, bootId.toUpperCase()), true);
  for (const changes of [
    { bootId: '00000000-0000-0000-0000-000000000000' },
    { sha: 'c'.repeat(40) },
    { pfDigest: 'd'.repeat(64) },
    { executorUid: 779 },
    { executorGuid: '00000000-0000-0000-0000-000000000000' },
    { checkedAt: 'invalid' },
    { token: 'not-part-of-the-proof' },
  ])
    assert.equal(matchesBootEvidence({ ...evidence, ...changes }, authority, bootId), false);
});

test('installation runtime proof validates a helper digest and refuses malformed receipts', () => {
  const { parseInstallationRelease } = require('../../../base/installation-release.js');
  const pin = 'a'.repeat(40);
  const digest = 'b'.repeat(64);
  const runtime = { node: digest, codex: digest, planner: digest };
  const authority = {
    sha: pin,
    initialSha: pin,
    version: '1.0.0',
    ownerUid: 501,
    executorUid: 778,
    executorGuid: '11111111-2222-4333-8444-555555555555',
    pfRules: '',
    pfDigest: digest,
    initialWorkflow: { id: 1, runId: 2, attempt: 1 },
    pinnedCheckBlobs: {
      '.github/workflows/release.yml': pin,
      'package.json': pin,
      'package-lock.json': pin,
    },
    keySetSha256: digest,
    runtime,
  };
  assert.deepEqual(parseInstallationRelease(authority).runtime, runtime);
  assert.deepEqual(
    parseInstallationRelease({ ...authority, runtime: { ...runtime, pfHelper: digest } }).runtime,
    { ...runtime, pfHelper: digest },
  );
  for (const invalid of [null, [], { ...runtime, pfHelper: 'invalid' }])
    assert.throws(() => parseInstallationRelease({ ...authority, runtime: invalid }), {
      message: 'boundary-state',
    });
});
