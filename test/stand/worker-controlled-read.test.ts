const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const { spawn }: typeof import('node:child_process') = require('node:child_process');
const { once }: typeof import('node:events') = require('node:events');
const {
  nativeInputs,
  startArchiveWorker,
}: typeof import('./support/archive-worker.ts') = require('./support/archive-worker.ts');
const {
  bounded,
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

type TestContext = import('node:test').TestContext;
type Wire = import('./support/worker-preparation.ts').Wire;
type ToolReply = import('./support/worker-preparation.ts').ToolReply;
const matrix = { timeout: 200_000 };
const timeout = { timeout: 55_000 };

async function nativeCase(t: TestContext, shape: 'tools' | 'additional_tools' | 'legacy') {
  const inputs = await nativeInputs();
  if (!inputs) {
    t.skip('BLOCKED: native gate requires explicit candidate, prior tree and verified archives');
    return;
  }
  const allWire: Wire[] = [];
  const launch = signal<{ starting: ReturnType<typeof startArchiveWorker> }>();
  let socket = '';
  let sshConfig = '';
  await workerStand(
    t,
    {
      wire: (record) => allWire.push(record),
      async run(command, args, options) {
        assert.ok(
          command === '/usr/bin/ssh' &&
            args.length === 3 &&
            args[0] === '-F' &&
            args[1] === sshConfig &&
            args[2] === 'executor-core' &&
            options.stdio === 'ignore' &&
            Object.keys(options.env).length === 0,
          'fixed SSH process contract',
        );
        const starting = startArchiveWorker(t, inputs, shape, socket, allWire);
        launch.resolve({ starting });
        return starting;
      },
    },
    async (fixture) => {
      socket = fixture.paths.socket;
      sshConfig = fixture.paths.sshConfig;
      await fixture.open();
      await fixture.finishInput();
      const source = fixture.sourcePage();
      await fixture.confirm();
      const worker = await bounded(
        launch.promise.then(({ starting }) => starting),
        'native worker launch after owner confirmation',
        45_000,
      );
      const receipts = await worker.check();
      const rows = reads(fixture.paths.database);
      if (shape === 'legacy') {
        assert.equal(rows.length, 0, 'legacy control must have no read effect');
        assert.equal(savedSnapshots(fixture.paths.database).length, 0);
        t.diagnostic('checkpoint=legacy-host-refusal');
        return;
      }
      const wire = receipts[2].wire;
      const initial = receipts[1].wire.reply?.result?.content?.[0]?.text;
      const args = select(initial);
      const successor = protectedResult(wire.reply!, args.snapshotNumber);
      const [row] = rows;
      assert.ok(
        rows.length === 1 &&
          row.session_id === fixture.scope.sessionId &&
          row.decision === 'allowed' &&
          row.status === 'ok' &&
          row.snapshot_number === args.snapshotNumber &&
          row.node_number === args.nodeNumber,
        'HTTP receipt must match durable verdict and outcome',
      );
      const [before, after] = savedSnapshots(fixture.paths.database).filter(
        (snapshot) => snapshot.session_id === row.session_id,
      );
      assert.ok(
        before?.snapshot_number === args.snapshotNumber &&
          before.snapshot_json === initial &&
          after?.snapshot_number === successor.snapshot &&
          after.snapshot_json === wire.reply?.result?.content?.[1]?.text,
        'HTTP receipts must match both saved snapshots',
      );
      const matching = fixture.ownerPage.locator('tbody tr').filter({
        has: fixture.ownerPage.getByRole('cell', {
          name: new Date(Number(row.at_ms)).toISOString(),
          exact: true,
        }),
      });
      await until(async () => {
        const cells = await matching.getByRole('cell').allTextContents();
        return (
          cells[4] === 'readText' &&
          cells[5] === String(args.snapshotNumber) &&
          cells[6] === String(args.nodeNumber) &&
          cells.at(-2) === 'allowed' &&
          cells.at(-1) === 'ok'
        );
      }, 'trusted UI row for the archive verdict');
      await until(
        () =>
          fixture.ownerPage
            .getByRole('button', { name: 'Открыть подготовку', exact: true })
            .isVisible(),
        'archive worker exit revokes source',
      );
      assert.ok(source.isClosed(), 'archive worker exit closes its source');
      refused(await (await fixture.connect()).call('snapshot'), 'session-unavailable');
      t.diagnostic(`checkpoint=archive-mcp-receipt-projection-revocation shape=${shape}`);
    },
  );
}

test('delivers three direct tool calls from the generated archive worker', matrix, async (t) => {
  await t.test('declarations in tools', { timeout: 90_000 }, (t) => nativeCase(t, 'tools'));
  await t.test(
    'declarations in input additional_tools including discovery',
    { timeout: 90_000 },
    (t) => nativeCase(t, 'additional_tools'),
  );
});

test('reproduces the original hostless code mode failure', matrix, async (t) => {
  await t.test('stock legacy Code Mode without host', { timeout: 90_000 }, (t) =>
    nativeCase(t, 'legacy'),
  );
});

async function incomplete(file: string, reason: string, closed?: () => boolean) {
  await until(
    async () =>
      (await traces(file)).some((row) => row.operation === 'worker-exit') || closed?.() === true,
    'worker-exit checkpoint',
  );
  const exits = (await traces(file)).filter((row) => row.operation === 'worker-exit');
  assert.ok(
    exits.length === 1 &&
      exits[0].exitCode === 0 &&
      exits[0].outcome === 'failed' &&
      exits[0].reason === reason,
    'worker exit zero without receipt must have the expected closed incomplete reason',
  );
}

test('reports text only exit zero and discovery only as incomplete', matrix, async (t) => {
  await t.test('text output with exit zero and no called tools', timeout, async (t) => {
    const finish = signal<number | null>();
    const output = signal<boolean>();
    await workerStand(
      t,
      {
        async run() {
          const child = spawn(
            process.execPath,
            ['-e', 'process.stdout.write(process.argv[1])', rawMarker],
            { env: {}, stdio: ['ignore', 'pipe', 'ignore'] },
          );
          let text = '';
          child.stdout?.on('data', (chunk) => {
            text += chunk.toString();
          });
          void once(child, 'close').then(
            ([code]) => {
              output.resolve(text === rawMarker && code === 0);
              finish.resolve(code);
            },
            () => {
              output.resolve(false);
              finish.resolve(null);
            },
          );
          return {
            started: true,
            finished: finish.promise,
            stop() {
              child.kill();
            },
          };
        },
      },
      async (fixture) => {
        await fixture.open();
        await fixture.finishInput();
        await fixture.confirm();
        assert.ok(
          await bounded(output.promise, 'text-only process actually emitted text and exited zero'),
        );
        await incomplete(fixture.paths.data, 'exit-before-call');
        assert.equal(
          fixture.wire.filter(({ request }) => request.method === 'tools/call').length,
          0,
        );
        assert.equal(reads(fixture.paths.database).length, 0);
        assert.equal(savedSnapshots(fixture.paths.database).length, 0);
        await until(
          () => fixture.ownerPage.getByText('executor-launch', { exact: true }).isVisible(),
          'owner sees incomplete read',
        );
      },
    );
  });

  await t.test('discovery only', timeout, async (t) => {
    await workerStand(t, {}, async (fixture) => {
      await fixture.open();
      await fixture.finishInput();
      await fixture.confirm();
      await until(() => fixture.processExits.length === 1, 'running worker before discovery');
      const client = await fixture.connect();
      const discovery = client.request('tools/list');
      const reply = await discovery.response;
      assert.ok(
        reply.id === discovery.requestId && reply.result?.tools?.length === 3,
        'BLOCKED: client received real discovery',
      );
      assert.equal(fixture.wire.filter(({ request }) => request.method === 'tools/call').length, 0);
      fixture.processExits[0].resolve(0);
      await incomplete(fixture.paths.data, 'exit-before-call');
      assert.equal(reads(fixture.paths.database).length, 0);
      assert.equal(savedSnapshots(fixture.paths.database).length, 0);
    });
  });
});

test('reports empty malformed and denied mcp results as incomplete', matrix, async (t) => {
  for (const stage of [
    'empty tools list',
    'empty tool result',
    'malformed result envelope',
    'denied MCP result',
    'invalid call metadata',
  ] as const) {
    await t.test(stage, timeout, async (t) => {
      let inject = false;
      let count = 0;
      await workerStand(
        t,
        {
          reply(record) {
            if (!inject || !record.reply) return record.reply;
            if (stage === 'empty tools list' && record.request.method === 'tools/list') {
              assert.equal(
                record.reply.result?.tools?.length,
                3,
                'BLOCKED: genuine discovery before empty-list injection',
              );
              count++;
              return { ...record.reply, result: { tools: [] } };
            }
            if (
              record.request.method !== 'tools/call' ||
              record.request.params?.name !== 'readText'
            )
              return record.reply;
            count++;
            if (stage === 'empty tool result' || stage === 'malformed result envelope') {
              content(record.reply, 'genuine protected read before wire injection');
              return {
                jsonrpc: '2.0',
                id: record.reply.id,
                result:
                  stage === 'empty tool result'
                    ? { content: [] }
                    : ({ content: 'invalid' } as unknown as ToolReply['result']),
              };
            }
            return record.reply;
          },
        },
        async (fixture) => {
          let pending: ReturnType<Awaited<ReturnType<typeof fixture.connect>>['start']>;
          if (stage === 'empty tools list') {
            await fixture.open();
            await fixture.finishInput();
            await fixture.confirm();
            await until(() => fixture.processExits.length === 1, 'worker before empty discovery');
            const client = await fixture.connect();
            inject = true;
            pending = client.request('tools/list');
          } else {
            const client = await fixture.ready();
            const args = select(
              content(await client.call('snapshot'), 'numbered snapshot before read')[0]?.text,
            );
            inject = true;
            pending = client.start(
              'readText',
              stage === 'denied MCP result'
                ? { ...args, snapshotNumber: args.snapshotNumber + 1 }
                : args,
              stage === 'invalid call metadata' ? { sessionId: 'invalid' } : undefined,
            );
          }
          const reply = await pending.response;
          assert.equal(count, 1, 'BLOCKED: exactly one selected MCP branch');
          assert.equal(reply.id, pending.requestId);
          noRaw(reply);
          if (stage === 'empty tools list') assert.equal(reply.result?.tools?.length, 0);
          else if (stage === 'empty tool result') assert.equal(reply.result?.content?.length, 0);
          else if (stage === 'malformed result envelope')
            assert.ok(!Array.isArray(reply.result?.content));
          else if (stage === 'denied MCP result')
            assert.ok(reply.result?.isError && reply.result?.content?.[0]?.text === 'stale');
          else assert.equal(reply.error?.code, -32602);
          const readCount = fixture.events.filter((event) => event === 'effect').length;
          assert.equal(
            readCount,
            stage === 'empty tool result' || stage === 'malformed result envelope' ? 1 : 0,
          );
          if (readCount)
            assert.ok(
              reads(fixture.paths.database).some(
                (row) => row.decision === 'allowed' && row.status === 'ok',
              ),
            );
          t.diagnostic('checkpoint=selected-mcp-reply-received');
          const page = fixture.sourcePage();
          fixture.processExits[0].resolve(0);
          await incomplete(
            fixture.paths.data,
            stage === 'empty tools list' ? 'exit-before-call' : 'exit-before-read',
            readCount ? () => page.isClosed() : undefined,
          );
        },
      );
    });
  }
});

test('closes admission after ssh spawn failure and allows a later session', timeout, async (t) => {
  const later = signal<number | null>();
  let attempt = 0;
  await workerStand(
    t,
    {
      async run(command, args, options) {
        assert.ok(
          command === '/usr/bin/ssh' &&
            args[0] === '-F' &&
            args[2] === 'executor-core' &&
            args.length === 3 &&
            options.stdio === 'ignore' &&
            Object.keys(options.env).length === 0,
          'fixed SSH process contract',
        );
        if (++attempt === 1) throw new Error(rawMarker);
        return { started: true, finished: later.promise, stop() {} };
      },
    },
    async (fixture) => {
      await fixture.open();
      await fixture.finishInput();
      const first = fixture.sourcePage();
      const client = await fixture.connect();
      refused(await client.call('current_task'), 'session-unavailable');
      await fixture.confirm();
      await until(
        () => fixture.ownerPage.getByText('executor-launch', { exact: true }).isVisible(),
        'spawn failure after owner confirmation',
      );
      assert.equal(attempt, 1);
      assert.ok(
        fixture.launches[0][1][1] === fixture.paths.sshConfig,
        'fixed SSH configuration path',
      );
      refused(await client.call('snapshot'), 'session-unavailable');
      refused(await (await fixture.connect()).call('current_task'), 'session-unavailable');
      noRaw(await fixture.ownerPage.locator('body').innerText());
      await first.close().catch(() => {
        assert.ok(first.isClosed(), 'source close');
      });
      await until(
        () =>
          fixture.ownerPage
            .getByRole('button', { name: 'Открыть подготовку', exact: true })
            .isVisible(),
        'owner can close source after spawn refusal',
      );
      const next = await fixture.ready();
      assert.equal(attempt, 2);
      const args = select(
        content(await next.call('snapshot'), 'subsequent protected snapshot')[0]?.text,
      );
      protectedResult(await next.call('readText', args), args.snapshotNumber);
      refused(await client.call('current_task'), 'session-unavailable');
      await fixture.revoke();
      noRaw(await traces(fixture.paths.data));
    },
  );
});

test('correlates protected receipt durable records owner row and revocation', matrix, async (t) => {
  const timeline: string[] = [];
  let expectedId: number | undefined;
  let requestVer = 0;
  let sent: Promise<boolean> | undefined;
  let armed = false;
  watchSend(
    t,
    (reply) => armed && reply.id === expectedId,
    (_socket, callback) => {
      timeline.push('send');
      sent = callback;
      return 'send';
    },
  );
  await workerStand(
    t,
    {
      ports(ports, file) {
        const verdict = ports.protocol.appendVerdict.bind(ports.protocol);
        ports.protocol.appendVerdict = (record) => {
          const id = verdict(record);
          if (armed) {
            requestVer = id;
            assert.ok(
              reads(file).at(-1)?.id === id && reads(file).at(-1)?.status === null,
              'committed verdict at effect entry',
            );
            timeline.push('verdict');
          }
          return id;
        };
        const effect = ports.browser.readObservedTarget.bind(ports.browser);
        ports.browser.readObservedTarget = async (...args) => {
          assert.ok(
            requestVer > 0 &&
              reads(file).at(-1)?.id === requestVer &&
              reads(file).at(-1)?.status === null,
            'effect follows committed matching verdict',
          );
          const result = await effect(...args);
          if (result.ok) timeline.push('effect');
          return result;
        };
        const outcome = ports.protocol.appendOutcome.bind(ports.protocol);
        ports.protocol.appendOutcome = (record) => {
          outcome(record);
          assert.ok(
            record.verdictId === requestVer && reads(file).at(-1)?.status === 'ok',
            'committed outcome linked to verdict',
          );
          timeline.push('outcome');
        };
        const store = ports.store.append.bind(ports.store);
        ports.store.append = (record) => {
          const result = store(record);
          if (armed) timeline.push('snapshot');
          return result;
        };
      },
    },
    async (fixture) => {
      let coordinates: { snapshotNumber: number; nodeNumber: number } | undefined;
      const seen = new Set<unknown>();
      for (let index = 0; index < 2; index++) {
        await fixture.ready();
        const client = await fixture.connect((reply) => {
          if (armed && reply.id === expectedId) timeline.push('receive');
        });
        const before = content(
          await client.call('snapshot'),
          'current snapshot from trusted Chrome',
        );
        const args = select(before[0]?.text);
        if (coordinates)
          assert.deepEqual(args, coordinates, 'two sessions intentionally reuse both numbers');
        coordinates = args;
        timeline.length = 0;
        armed = true;
        const request = client.start('readText', args);
        expectedId = request.requestId;
        const reply = await request.response;
        armed = false;
        assert.ok(
          sent && (await bounded(sent, 'server send callback')),
          'send callback must succeed',
        );
        const successor = protectedResult(reply, args.snapshotNumber);
        assert.equal(reply.id, request.requestId);
        const row = reads(fixture.paths.database).at(-1);
        assert.ok(
          row &&
            row.id === requestVer &&
            row.decision === 'allowed' &&
            row.status === 'ok' &&
            row.snapshot_number === args.snapshotNumber &&
            row.node_number === args.nodeNumber &&
            !seen.has(row.session_id),
          'each receipt belongs to its own session and verdict',
        );
        seen.add(row.session_id);
        const commits = savedSnapshots(fixture.paths.database).filter(
          (entry) => entry.session_id === row.session_id,
        );
        assert.ok(
          commits.length === 2 &&
            commits[0].snapshot_json === before[0]?.text &&
            commits[1].snapshot_number === successor.snapshot &&
            commits[1].snapshot_json === reply.result?.content?.[1]?.text,
          'initial and successor snapshots must be the same committed data received by the client',
        );
        const matching = () =>
          fixture.ownerPage.locator('tbody tr').filter({
            has: fixture.ownerPage.getByRole('cell', {
              name: new Date(Number(row.at_ms)).toISOString(),
              exact: true,
            }),
          });
        const ownerRow = async () => {
          const cells = await matching()
            .getByRole('cell')
            .allTextContents()
            .catch(() => []);
          return (
            cells[4] === 'readText' &&
            cells[5] === String(args.snapshotNumber) &&
            cells[6] === String(args.nodeNumber) &&
            cells.at(-2) === 'allowed' &&
            cells.at(-1) === 'ok'
          );
        };
        await until(ownerRow, 'fresh identified owner projection');
        timeline.push('projection');
        const source = fixture.sourcePage();
        await fixture.revoke();
        refused(await client.call('readText', args), 'session-unavailable');
        refused(await (await fixture.connect()).call('snapshot'), 'session-unavailable');
        assert.ok(source.isClosed(), 'source closes on revocation');
        timeline.push('revoke');
        await until(ownerRow, 'same owner row after revocation');
        t.diagnostic('checkpoint=correlated-receipt-and-revocation');
        assert.equal(
          await fixture.ownerPage.locator('tbody tr').count(),
          index + 1,
          'rows from both sessions must remain distinct',
        );
        assert.deepEqual(timeline, [
          'verdict',
          'effect',
          'outcome',
          'snapshot',
          'send',
          'receive',
          'projection',
          'revoke',
        ]);
      }
    },
  );
});
