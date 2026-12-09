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
            assert.equal(attempts, 0, 'fault must be armed after the initial snapshot');
            armed = true;
            const request = client.start('readText', args);
            const reply = await request.response;
            assert.ok(
              attempts >= 1 && id !== undefined,
              'BLOCKED: requested fault after durable outcome',
            );
            assert.equal(reply.id, request.requestId, 'refusal must match the pending RPC');
            refused(reply, 'internal');
            assert.equal(effects(fixture.events), 1, 'one browser read effect');
            assert.ok(
              oneAllowed(fixture.paths.database, 'ok').id === id,
              'reopened SQLite must retain the same pair',
            );
            assert.equal(
              savedSnapshots(fixture.paths.database).length,
              1,
              'successor snapshot must not be published',
            );
            noRaw(savedSnapshots(fixture.paths.database));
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
          oneAllowed(fixture.paths.database, 'ok');
          assert.equal(savedSnapshots(fixture.paths.database).length, 2);
          client.close();
          assert.equal(await completed, 'channel closed before receipt');
          assert.equal(receipts, 0);
          t.diagnostic('checkpoint=durable-read-without-client-receipt');
          assert.equal(effects(fixture.events), 1);
          const source = fixture.sourcePage();
          fixture.processExits[0].resolve(0);
          await until(() => source.isClosed(), 'source closed after worker exit');
          const exits = (await traces(fixture.paths.data)).filter(
            (row) => row.operation === 'worker-exit',
          );
          assert.ok(
            exits.length === 1 &&
              exits[0].outcome === 'failed' &&
              exits[0].reason === 'exit-before-read',
            'persisted read and socket write are insufficient for receipt',
          );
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
              ports.protocol.appendOutcome = (record) => {
                append(record);
                return armed ? hold() : undefined;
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
          // Make the last old snapshot number different from the first new one.
          await snapshot(client);
          const args = await snapshot(client);
          const page = fixture.sourcePage();
          armed = true;
          const read = client.start('readText', args);
          void read.response.catch(() => {});
          try {
            await bounded(enter.promise, 'selected pending port actually reached');
            oneAllowed(fixture.paths.database, stage === 'verdict pending' ? null : 'ok');
            assert.equal(
              fixture.stopped.length,
              0,
              'worker still running at the point of revocation',
            );
            await fixture.revoke();
            assert.ok(page.isClosed(), 'revoke closes Chrome');
            assert.deepEqual(fixture.stopped, [0], 'revoke requests worker stop');
          } finally {
            armed = false;
            leave.resolve();
          }
          const reply = await read.response;
          assert.equal(reply.id, read.requestId);
          refused(reply, 'session-revoked');
          refused(await client.call('readText', args), 'session-unavailable');
          refused(await (await fixture.connect()).call('readText', args), 'session-unavailable');
          assert.equal(savedSnapshots(fixture.paths.database).length, 2);
          oneAllowed(fixture.paths.database, stage === 'verdict pending' ? null : 'ok');
          assert.equal(effects(fixture.events), stage === 'verdict pending' ? 0 : 1);
          const next = await fixture.ready();
          const fresh = await snapshot(next);
          assert.ok(
            fresh.snapshotNumber < args.snapshotNumber,
            'fresh and old references must be distinguishable',
          );
          const stale = await next.call('readText', args);
          noRaw(stale);
          assert.ok(
            stale.result?.isError && stale.result.content?.[0]?.text === 'stale',
            'old snapshot must remain unusable in the new session',
          );
          assert.equal(effects(fixture.events), stage === 'verdict pending' ? 0 : 1);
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
          assert.deepEqual(fresh, old, 'stand must reproduce identical session-local coordinates');
          const nextPage = fixture.sourcePage();
          const oldExit = fixture.processExits[0];
          const checked = oldExit.promise.then(
            () => new Promise<void>((resolve) => setImmediate(resolve)),
          );
          oldExit.resolve(code);
          await checked;
          const reply = await next.call('readText', fresh);
          protectedResult(reply, fresh.snapshotNumber);
          assert.ok(!nextPage.isClosed() && fixture.stopped.length === 1);
          refused(await prior.call('readText', old), 'session-unavailable');
          assert.ok(
            !(await traces(fixture.paths.data)).some((row) => row.operation === 'worker-exit'),
            'old exit must not become a current-session diagnostic',
          );
          const { session_id: session } = oneAllowed(fixture.paths.database, 'ok');
          assert.ok(session !== fixture.scope.sessionId && effects(fixture.events) === 1);
        });
      },
    );
  }
});
