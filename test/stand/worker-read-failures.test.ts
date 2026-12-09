const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const {
  bounded,
  browserRecords,
  content,
  noRaw,
  protectedResult,
  rawMarker,
  reads,
  refused,
  savedSnapshot,
  savedSnapshots,
  select,
  signal,
  traces,
  until,
  watchSend,
  workerStand,
}: typeof import('./support/worker-preparation.ts') = require('./support/worker-preparation.ts');

type ToolReply = import('./support/worker-preparation.ts').ToolReply;

function oneAllowed(file: string, outcome: string | null) {
  const rows = reads(file);
  assert.ok(
    rows.length === 1 &&
      rows[0].decision === 'allowed' &&
      rows[0].reason === 'allowed' &&
      rows[0].status === outcome,
    'SQLite must preserve exactly the allowed verdict and expected outcome',
  );
  return rows[0];
}

async function snapshot(client: { call(name: string): Promise<ToolReply> }) {
  return select(content(await client.call('snapshot'), 'initial protected snapshot')[0]?.text);
}

function effects(events: string[]) {
  return events.filter((event) => event === 'effect').length;
}

const timeout = { timeout: 55_000 };
const matrix = { timeout: 175_000 };

test(
  'keeps the saved read outcome when snapshot building storage or filtering fails',
  matrix,
  async (t) => {
    for (const stage of [
      'snapshot construction',
      'snapshot storage',
      'active filter after outcome',
    ] as const) {
      await t.test(stage, timeout, async (t) => {
        let armed = false;
        let attempts = 0;
        let id: unknown;
        const reached = (file: string) => {
          id = oneAllowed(file, 'ok').id;
          attempts++;
        };
        await workerStand(
          t,
          {
            markReadTarget: stage === 'active filter after outcome',
            ports(ports, file) {
              if (stage === 'snapshot storage') {
                const save = ports.store.append.bind(ports.store);
                ports.store.append = (value) => {
                  if (!armed) return save(value);
                  reached(file);
                  throw new Error('injected store error');
                };
                return;
              }
              const collect = ports.browser.collectFrame.bind(ports.browser);
              ports.browser.collectFrame = async (number, report) => {
                if (!armed) return collect(number, report);
                if (stage === 'snapshot construction') {
                  reached(file);
                  throw new Error('injected collection error');
                }
                const frame = await collect(number);
                const facts = frame.facts as { nodes?: { text?: string }[] };
                assert.ok(
                  facts.nodes?.some(
                    (node) =>
                      node.text?.includes('Overview heading') && node.text.includes(rawMarker),
                  ),
                  'BLOCKED: raw fixture must reach the live filter',
                );
                reached(file);
                // Malformed input goes to the installed capture's real filter, after allowed/ok.
                const invalid = {
                  ...frame,
                  facts: { ...facts, nodes: null },
                } as unknown as typeof frame;
                report?.(invalid);
                return invalid;
              };
            },
          },
          async (fixture) => {
            const client = await fixture.ready();
            const args = await snapshot(client);
            await fixture.debug();
            assert.equal(attempts, 0, 'fault must be armed after the initial snapshot');
            armed = true;
            const request = client.start('readText', args);
            const reply = await request.response;
            assert.equal(attempts, 1, 'BLOCKED: requested fault after durable outcome');
            assert.notEqual(id, undefined);
            assert.equal(reply.id, request.requestId, 'refusal must match the pending RPC');
            refused(reply, 'internal');
            assert.equal(effects(fixture.events), 1, 'one browser read effect');
            const durable = oneAllowed(fixture.paths.database, 'ok');
            assert.equal(durable.id, id, 'reopened SQLite must retain the same pair');
            assert.equal(
              savedSnapshots(fixture.paths.database).length,
              1,
              'successor snapshot must not be published',
            );
            const reason = {
              'snapshot construction': 'snapshot-build',
              'snapshot storage': 'snapshot-store',
              'active filter after outcome': 'snapshot-filter',
            }[stage];
            await until(
              async () =>
                (await traces(fixture.paths.data)).some(
                  (row) =>
                    row.operation === 'read-snapshot' &&
                    row.outcome === 'failed' &&
                    row.reason === reason,
                ),
              'closed snapshot failure diagnostic',
            );
            t.diagnostic(`checkpoint=durable-outcome-before-${reason}`);
            armed = false;
            const repeated = client.start('readText', args);
            const stale = await repeated.response;
            noRaw(stale);
            assert.equal(stale.id, repeated.requestId);
            assert.equal(stale.result?.isError, true);
            const parts = stale.result?.content;
            assert.equal(parts?.length, 3);
            assert.deepEqual(parts?.[0], { type: 'text', text: 'stale' });
            assert.equal(parts?.[1].type, 'text');
            assert.equal(parts?.[2].type, 'image');
            assert.equal(parts?.[2].mimeType, 'image/png');
            const fresh = select(parts?.[1].text);
            assert.notEqual(fresh.snapshotNumber, args.snapshotNumber);
            assert.deepEqual(fixture.events, ['effect-start', 'effect']);
            assert.equal(attempts, 1);
            const rows = reads(fixture.paths.database);
            assert.equal(rows.length, 2);
            const [retained, blocked] = rows;
            assert.deepEqual(retained, durable);
            assert.equal(blocked.decision, 'blocked');
            assert.equal(blocked.reason, 'stale');
            assert.equal(blocked.status, null);
            const saved = savedSnapshot(fixture.paths.database, parts?.[1].text);
            assert.equal(saved.session_id, durable.session_id);
            assert.equal(saved.snapshot_number, Number(durable.snapshot_number) + 1);
            assert.equal(savedSnapshots(fixture.paths.database).length, 2);
            noRaw(savedSnapshots(fixture.paths.database));
            t.diagnostic('checkpoint=consumed-reference-stale-with-fresh-protected-snapshot');
          },
        );
      });
    }
  },
);

test(
  'does not count delivery after the read is saved but the connection drops',
  matrix,
  async (t) => {
    for (const stage of [
      'drop before broker write',
      'drop after write before client receipt',
    ] as const) {
      await t.test(stage, timeout, async (t) => {
        // Resolve an object so the signal does not adopt the write callback promise.
        const observed = signal<{ sent: Promise<boolean> }>();
        let armed = false;
        let readId: number | undefined;
        let shouldBeWritten = false;
        let receipts = 0;
        watchSend(
          t,
          (reply) => armed && reply.id === readId,
          (_socket, sent) => {
            armed = false;
            shouldBeWritten = stage === 'drop after write before client receipt';
            observed.resolve({ sent });
            return shouldBeWritten ? 'send' : 'drop';
          },
        );
        await workerStand(t, {}, async (fixture) => {
          await fixture.debug();
          await fixture.ready();
          const client = await fixture.connect((reply) => {
            if (reply.id === readId) receipts++;
          });
          const args = await snapshot(client);
          if (stage === 'drop after write before client receipt') client.socket.pause();
          armed = true;
          const read = client.start('readText', args);
          readId = read.requestId;
          const completed = read.response.then(
            () => 'delivered',
            (error: Error) => error.message,
          );
          const { sent } = await bounded(observed.promise, 'broker reached after durable read');
          assert.equal(await bounded(sent, 'broker write outcome'), shouldBeWritten);
          const durable = oneAllowed(fixture.paths.database, 'ok');
          assert.equal(savedSnapshots(fixture.paths.database).length, 2);
          client.close();
          assert.equal(await completed, 'channel closed before receipt');
          assert.equal(receipts, 0);
          t.diagnostic('checkpoint=durable-read-without-client-receipt');
          assert.deepEqual(fixture.events, ['effect-start', 'effect']);
          const source = fixture.sourcePage();
          fixture.processExits[0].resolve(0);
          await until(() => source.isClosed(), 'source closed after worker exit');
          await until(
            async () =>
              (await traces(fixture.paths.data)).some((row) => row.operation === 'worker-exit'),
            'worker exit diagnostic written',
          );
          const records = await traces(fixture.paths.data);
          const exits = records.filter((row) => row.operation === 'worker-exit');
          const sends = records.filter((row) => row.operation === 'read-send');
          assert.equal(sends.length, 1);
          assert.equal(exits.length, 1);
          assert.equal(exits[0].exitCode, 0);
          if (shouldBeWritten) {
            assert.equal(sends[0].outcome, 'ok');
            assert.equal(sends[0].reason, undefined);
            assert.equal(exits[0].outcome, 'closed');
            for (const field of ['reason', 'attempted', 'denied', 'delivered'] as const)
              assert.equal(exits[0][field], undefined);
          } else {
            assert.equal(sends[0].outcome, 'failed');
            assert.equal(sends[0].reason, 'unavailable');
            assert.equal(exits[0].outcome, 'failed');
            assert.equal(exits[0].reason, 'exit-before-read');
            assert.equal(exits[0].delivered, 0);
            assert.equal(exits[0].denied, 0);
            assert.ok(Number.isSafeInteger(exits[0].attempted) && Number(exits[0].attempted) >= 3);
            await fixture.ownerPage
              .getByText('Не удалось отправить результат чтения.', { exact: true })
              .waitFor();
          }
          assert.deepEqual(oneAllowed(fixture.paths.database, 'ok'), durable);
          refused(await (await fixture.connect()).call('snapshot'), 'session-unavailable');
        });
      });
    }
  },
);

test(
  'stops on each required protocol write failure without repeating an effect',
  matrix,
  async (t) => {
    for (const stage of [
      'verdict',
      'outcome',
      'navigation without MCP',
      'non-GET without MCP',
    ] as const) {
      await t.test(stage, timeout, async (t) => {
        let armed = false;
        let attempts = 0;
        const fail = () => {
          attempts++;
          throw new Error('injected protocol failure');
        };
        await workerStand(
          t,
          {
            transport: 'playwright',
            ports({ protocol }) {
              const verdict = protocol.appendVerdict.bind(protocol);
              const outcome = protocol.appendOutcome.bind(protocol);
              const browser = protocol.appendBrowserEvent.bind(protocol);
              protocol.appendVerdict = (record) =>
                armed && stage === 'verdict' ? fail() : verdict(record);
              protocol.appendOutcome = (record) =>
                armed && stage === 'outcome' ? fail() : outcome(record);
              protocol.appendBrowserEvent = (record) =>
                armed &&
                ((stage === 'navigation without MCP' && record.kind === 'main-frame-navigation') ||
                  (stage === 'non-GET without MCP' &&
                    record.kind === 'non-get-request' &&
                    record.method === 'POST'))
                  ? fail()
                  : browser(record);
            },
          },
          async (fixture) => {
            const client = await fixture.ready();
            const page = fixture.sourcePage();
            const args = await snapshot(client);
            const before = browserRecords(fixture.paths.database);
            const wireCount = fixture.wire.length;
            armed = true;
            if (stage === 'verdict' || stage === 'outcome') {
              const reply = await client.call('readText', args);
              assert.equal(attempts, 1, 'BLOCKED: specified protocol write attempted exactly once');
              refused(reply, 'protocol-unavailable');
            } else {
              const navigation = stage === 'navigation without MCP';
              const action = navigation
                ? page.getByRole('link', { name: 'Next page' }).click()
                : page.getByRole('button', { name: 'Send form' }).click();
              await action.catch(() => {});
              await until(() => attempts > 0, 'real browser event reached required write port');
              assert.equal(attempts, 1);
              assert.equal(
                fixture.wire.length,
                wireCount,
                'browser event must be independent of an MCP request',
              );
              assert.deepEqual(
                browserRecords(fixture.paths.database),
                before,
                'failed browser record must stay unwritten',
              );
            }
            await until(
              () => page.isClosed() && fixture.stopped.length === 1,
              'browser and running worker revoked',
            );
            await until(
              async () =>
                (await fixture.ownerPage
                  .getByText('protocol-unavailable', { exact: true })
                  .count()) === 1,
              'owner sees protocol failure',
            );
            refused(await client.call('readText', args), 'session-unavailable');
            refused(await (await fixture.connect()).call('snapshot'), 'session-unavailable');
            assert.equal(attempts, 1, 'revoked call must not retry the failing operation');
            assert.equal(effects(fixture.events), stage === 'outcome' ? 1 : 0);
            if (stage === 'outcome') oneAllowed(fixture.paths.database, null);
            else assert.equal(reads(fixture.paths.database).length, 0);
            assert.equal(savedSnapshots(fixture.paths.database).length, 1);
          },
        );
      });
    }
  },
);

test('revokes during each pending read stage even with a running worker', matrix, async (t) => {
  for (const stage of ['verdict pending', 'outcome pending', 'publication pending'] as const) {
    await t.test(stage, timeout, async (t) => {
      const enter = signal<void>();
      const leave = signal<void>();
      let armed = false;
      async function hold() {
        enter.resolve();
        await leave.promise;
      }
      await workerStand(
        t,
        {
          ports(ports) {
            if (stage === 'verdict pending') {
              const append = ports.protocol.appendVerdict.bind(ports.protocol);
              ports.protocol.appendVerdict = ((record: Parameters<typeof append>[0]) => {
                const id = append(record);
                return armed ? hold().then(() => id) : id;
              }) as typeof append;
            } else if (stage === 'outcome pending') {
              const append = ports.protocol.appendOutcome.bind(ports.protocol);
              ports.protocol.appendOutcome = async (record) => {
                if (armed) await hold();
                append(record);
              };
            } else {
              const collect = ports.browser.collectFrame.bind(ports.browser);
              ports.browser.collectFrame = async (...args) => {
                if (armed) await hold();
                return collect(...args);
              };
            }
          },
        },
        async (fixture) => {
          const client = await fixture.ready();
          const args = await snapshot(client);
          const page = fixture.sourcePage();
          armed = true;
          const read = client.start('readText', args);
          void read.response.catch(() => {});
          let verdictId: unknown;
          try {
            await bounded(enter.promise, 'selected pending port actually reached');
            const durable = oneAllowed(
              fixture.paths.database,
              stage === 'publication pending' ? 'ok' : null,
            );
            verdictId = durable.id;
            assert.deepEqual(
              fixture.events,
              stage === 'verdict pending' ? [] : ['effect-start', 'effect'],
            );
            assert.equal(savedSnapshots(fixture.paths.database).length, 1);
            assert.equal(
              fixture.stopped.length,
              0,
              'worker still running at the point of revocation',
            );
            await fixture.revoke();
            assert.ok(page.isClosed(), 'revoke closes Chrome');
            assert.deepEqual(fixture.stopped, [0], 'revoke requests worker stop');
            assert.deepEqual(
              reads(fixture.paths.database),
              [durable],
              'revocation reached before the held port was released',
            );
            t.diagnostic(`checkpoint=revoked-${stage.replaceAll(' ', '-')}`);
          } finally {
            armed = false;
            leave.resolve();
          }
          const reply = await read.response;
          assert.equal(reply.id, read.requestId);
          refused(reply, 'session-revoked');
          refused(await client.call('readText', args), 'session-unavailable');
          refused(await (await fixture.connect()).call('readText', args), 'session-unavailable');
          assert.equal(savedSnapshots(fixture.paths.database).length, 1);
          assert.equal(
            oneAllowed(fixture.paths.database, stage === 'verdict pending' ? null : 'ok').id,
            verdictId,
          );
          assert.equal(effects(fixture.events), stage === 'verdict pending' ? 0 : 1);
          const next = await fixture.ready();
          const fresh = await snapshot(next);
          assert.notEqual(fresh.snapshotNumber, args.snapshotNumber);
          refused(await next.call('readText', args), 'stale');
          assert.equal(reads(fixture.paths.database).at(-1)?.status, null);
          assert.equal(effects(fixture.events), stage === 'verdict pending' ? 0 : 1);
          await fixture.revoke();
        },
      );
    });
  }
});

test('ignores the old worker exit after a new session opens', matrix, async (t) => {
  for (const code of [0, 1, null] as const) {
    await t.test(
      code === 0 ? 'prior exit zero' : code === 1 ? 'prior nonzero exit' : 'prior signal exit',
      timeout,
      async (t) => {
        await workerStand(t, {}, async (fixture) => {
          const prior = await fixture.ready();
          const old = await snapshot(prior);
          await fixture.revoke();
          assert.deepEqual(fixture.stopped, [0]);
          const next = await fixture.ready();
          const fresh = await snapshot(next);
          assert.equal(fresh.nodeNumber, old.nodeNumber);
          assert.notEqual(fresh.snapshotNumber, old.snapshotNumber);
          const [oldRow, currentRow] = savedSnapshots(fixture.paths.database);
          assert.notEqual(currentRow.session_id, oldRow.session_id);
          assert.equal(currentRow.snapshot_number, oldRow.snapshot_number);
          const nextPage = fixture.sourcePage();
          const oldExit = fixture.processExits[0];
          const checked = oldExit.promise.then(
            () => new Promise<void>((resolve) => setImmediate(resolve)),
          );
          oldExit.resolve(code);
          await checked;
          refused(await next.call('readText', old), 'stale');
          assert.deepEqual(fixture.events, []);
          const [blocked] = reads(fixture.paths.database);
          assert.equal(blocked.session_id, currentRow.session_id);
          assert.equal(blocked.reason, 'stale');
          assert.equal(blocked.status, null);
          const reply = await next.call('readText', fresh);
          protectedResult(reply, fresh.snapshotNumber);
          assert.ok(!nextPage.isClosed() && fixture.stopped.length === 1);
          refused(await prior.call('readText', old), 'session-unavailable');
          assert.ok(
            !(await traces(fixture.paths.data)).some((row) => row.operation === 'worker-exit'),
            'old exit must not become a current-session diagnostic',
          );
          const rows = reads(fixture.paths.database);
          assert.equal(rows.length, 2);
          assert.equal(rows[1].session_id, currentRow.session_id);
          assert.equal(rows[1].decision, 'allowed');
          assert.equal(rows[1].status, 'ok');
          assert.deepEqual(fixture.events, ['effect-start', 'effect']);
          await fixture.revoke();
          assert.deepEqual(fixture.stopped, [0, 1]);
          refused(await next.call('readText', fresh), 'session-unavailable');
          t.diagnostic('checkpoint=late-exit-stale-fresh-and-revocation');
        });
      },
    );
  }
});
