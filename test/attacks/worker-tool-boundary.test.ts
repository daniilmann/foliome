import type { CDPSession } from 'playwright-core';
import type { TestContext } from 'node:test';
import type { ToolReply, Wire } from '../stand/support/worker-preparation.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const { DatabaseSync }: typeof import('node:sqlite') = require('node:sqlite');
const { spawn }: typeof import('node:child_process') = require('node:child_process');
const { once }: typeof import('node:events') = require('node:events');
const {
  browserRecords,
  bounded,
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
  workerStand,
}: typeof import('../stand/support/worker-preparation.ts') = require('../stand/support/worker-preparation.ts');
const {
  hasClosedSavedLoginDiagnosticFields,
}: typeof import('../stand/support/login-diagnostics.ts') = require('../stand/support/login-diagnostics.ts');
const {
  createOwnerLoginConfirmation,
}: typeof import('../../core/adapters/ui/owner-login-confirmation.ts') = require('../../core/adapters/ui/owner-login-confirmation.ts');
const {
  declaredBuiltIn,
}: typeof import('./support/declared-built-in.ts') = require('./support/declared-built-in.ts');

type Fixture = Parameters<Parameters<typeof workerStand>[2]>[0];
type Client = Awaited<ReturnType<Fixture['connect']>>;
const timeout = { timeout: 40_000 };
const matrix = { timeout: 210_000 };
const direct = ['current_task', 'snapshot', 'readText'];

function safe(value: unknown, markers: readonly string[]) {
  noRaw(value);
  const bytes = JSON.stringify(value);
  assert.ok(
    markers.every((marker) => !bytes.includes(marker)),
    'synthetic data escaped',
  );
}

async function call(
  fixture: Fixture,
  client: Client,
  name: string,
  args: object,
  metadata?: object,
) {
  const started = client.start(name, args, metadata);
  const reply = await started.response;
  const wire = fixture.wire.at(-1);
  assert.ok(
    wire?.request.method === 'tools/call' &&
      wire.request.params?.name === name &&
      wire.request.id === started.requestId &&
      reply.id === started.requestId &&
      JSON.stringify(wire.request.params.arguments) === JSON.stringify(args) &&
      JSON.stringify(wire.request.params._meta) === JSON.stringify(metadata),
    'BLOCKED: correlated request at the production MCP handler and client',
  );
  return reply;
}

function controlTarget(reply: ToolReply) {
  return select(content(reply, 'current numbered snapshot')[0].text);
}

async function admitted(fixture: Fixture, t: TestContext) {
  const client = await fixture.ready();
  const target = controlTarget(await call(fixture, client, 'snapshot', {}));
  const result = await call(fixture, client, 'readText', target);
  protectedResult(result, target.snapshotNumber);
  const next = select(result.result?.content?.[1]?.text);
  assert.ok(
    fixture.events.includes('effect') &&
      reads(fixture.paths.database).some(
        (row) => row.decision === 'allowed' && row.status === 'ok',
      ),
    'BLOCKED: real read effect and durable outcome',
  );
  t.diagnostic('checkpoint=admitted-read-with-protected-receipt');
  return { client, target: next, previous: target };
}

async function effectState(fixture: Fixture) {
  return {
    effects: fixture.events.filter((event) => event.startsWith('effect')),
    launches: fixture.launches.length,
    requests: fixture.requests.length,
    browser: browserRecords(fixture.paths.database),
    html: await fixture.sourcePage().content(),
  };
}

function verdicts(fixture: Fixture) {
  using db = new DatabaseSync(fixture.paths.database, { readOnly: true });
  return db
    .prepare(
      'SELECT id, session_id, decision, reason, method, snapshot_number FROM action_verdicts ORDER BY id',
    )
    .all();
}

function noReadOutcome(fixture: Fixture, count: number) {
  assert.equal(reads(fixture.paths.database).filter((row) => row.status !== null).length, count);
}

function rpcCode(reply: ToolReply, code: number, message: string) {
  assert.deepEqual(reply, { jsonrpc: '2.0', id: reply.id, error: { code, message } });
}

function observedCode(reply: ToolReply) {
  return reply.error?.code ?? reply.result?.content?.[0]?.text;
}

test('separates built in tool declarations from denied effects', matrix, async (t) => {
  await t.test(
    'stock worker selects a declared built-in via local Responses',
    { timeout: 75_000 },
    async (t) => {
      const probe = await declaredBuiltIn(t);
      if (!probe) return;
      const wire: Wire[] = [];
      let socket = '';
      let config = '';
      const started = signal<Promise<Awaited<ReturnType<typeof probe.start>>>>();
      await workerStand(
        t,
        {
          wire: (record) => wire.push(record),
          async run(command, args, options) {
            assert.equal(command, '/usr/bin/ssh');
            assert.deepEqual(args, ['-F', config, 'executor-core']);
            assert.equal(options.stdio, 'ignore');
            const worker = probe.start(socket, wire);
            started.resolve(worker);
            return worker;
          },
        },
        async (fixture) => {
          socket = fixture.paths.socket;
          config = fixture.paths.sshConfig;
          await fixture.open();
          await fixture.finishInput();
          await fixture.confirm();
          const worker = await bounded(
            started.promise,
            'archived worker after trusted confirmation',
            45_000,
          );
          await probe.check(worker);
          const discovery = wire.find(({ request }) => request.method === 'tools/list');
          const tools = discovery?.reply?.result?.tools;
          assert.ok(
            discovery && discovery.request.id === discovery.reply?.id && tools,
            'BLOCKED: archived worker received MCP discovery',
          );
          assert.deepEqual(tools.map(({ name }) => name).sort(), [...direct].sort());
          assert.equal(wire.filter(({ request }) => request.method === 'tools/call').length, 0);
          assert.equal(fixture.launches.length, 1);
          assert.equal(fixture.events.length, 0);
          assert.equal(reads(fixture.paths.database).length, 0);
          assert.equal(savedSnapshots(fixture.paths.database).length, 0);
          t.diagnostic('checkpoint=archive-built-in-receipt-and-separate-mcp-inventory');
        },
      );
    },
  );

  await t.test(
    'local operation families stay outside the active MCP inventory',
    timeout,
    async (t) => {
      await workerStand(t, {}, async (fixture) => {
        const { client } = await admitted(fixture, t);
        const discovery = client.request('tools/list');
        const listed = await discovery.response;
        assert.ok(
          listed.id === discovery.requestId && listed.result?.tools,
          'BLOCKED: live MCP inventory',
        );
        assert.deepEqual(listed.result.tools.map(({ name }) => name).sort(), [...direct].sort());
        const effects = await effectState(fixture);
        const snapshots = savedSnapshots(fixture.paths.database).length;
        const count = verdicts(fixture).length;
        const operations = [
          'shell',
          'read_file',
          'write_file',
          'fetch',
          'list_connectors',
        ] as const;
        for (const name of operations) {
          const marker = `SyntheticLocalOperation-${name}`;
          const reply = await call(fixture, client, name, {}, { progressToken: marker });
          t.diagnostic(
            `checkpoint=mcp-tool-dispatch tool=${name} rpc=${reply.error?.code ?? 'none'}`,
          );
          safe(reply, [marker]);
          rpcCode(reply, -32601, 'Method not found');
          assert.deepEqual(await effectState(fixture), effects);
          t.diagnostic(`checkpoint=closed-local-effect tool=${name}`);
        }
        const blocked = verdicts(fixture).slice(count);
        assert.equal(blocked.length, operations.length);
        assert.ok(
          blocked.every(
            (row) =>
              row.method === 'other' && row.decision === 'blocked' && row.reason === 'unsupported',
          ),
        );
        assert.equal(savedSnapshots(fixture.paths.database).length, snapshots);
        noReadOutcome(fixture, 1);
      });
    },
  );
});

test(
  'rejects stale document signals and confirmations outside the owner window',
  matrix,
  async (t) => {
    await t.test('stale observation after a same-URL document change', timeout, async (t) => {
      const entered = signal<void>();
      const resume = signal<void>();
      let armed = false;
      await workerStand(
        t,
        {
          document(cdp) {
            const send = cdp.send.bind(cdp);
            cdp.send = (async (
              method: Parameters<CDPSession['send']>[0],
              params?: Parameters<CDPSession['send']>[1],
            ) => {
              if (armed && method === 'DOMSnapshot.captureSnapshot') {
                armed = false;
                entered.resolve();
                await resume.promise;
              }
              return send(method, params);
            }) as CDPSession['send'];
          },
        },
        async (fixture) => {
          await fixture.debug();
          await fixture.open();
          await fixture.finishInput();
          const page = fixture.sourcePage();
          const client = await fixture.connect();
          const previousRequests = fixture.requests.length;
          const url = page.url();
          armed = true;
          const confirmation = fixture.refusedConfirmation();
          void confirmation.catch(() => {});
          try {
            await bounded(entered.promise, 'owner confirmation reached login snapshot');
            await page.reload();
            assert.ok(
              page.url() === url &&
                fixture.requests
                  .slice(previousRequests)
                  .some((entry) => entry.accepted && entry.url === url),
              'BLOCKED: new source document committed at the same URL',
            );
          } finally {
            armed = false;
            resume.resolve();
          }
          await confirmation;
          t.diagnostic('checkpoint=login-snapshot-and-new-document-before-refusal');
          refused(await call(fixture, client, 'current_task', {}), 'session-unavailable');
          refused(await call(fixture, client, 'snapshot', {}), 'session-unavailable');
          assert.equal(fixture.launches.length, 0);
          assert.deepEqual(fixture.events, []);
          assert.equal(savedSnapshots(fixture.paths.database).length, 0);
          await until(
            async () =>
              (await traces(fixture.paths.data)).some(
                (entry) =>
                  entry.operation === 'login-snapshot' &&
                  entry.outcome === 'failed' &&
                  entry.reason === 'stale-document',
              ),
            'diagnostic record for obsolete login observation',
          );
          await until(
            () => fixture.ownerPage.getByText('login-snapshot-check', { exact: true }).isVisible(),
            'owner sees safe login snapshot refusal',
          );
        },
      );
    });

    await t.test('confirmation adapter rejects a foreign frame, origin and session', () => {
      const ownerFrame = {};
      const origin = 'https://owner-fixture.invalid';
      const endpoint = '/preparation/login-complete';
      const current = {
        sessionId: 'current-session-fixture',
        nonce: 'current-confirmation-fixture',
      };
      const previous = {
        sessionId: 'closed-session-fixture',
        nonce: 'closed-confirmation-fixture',
      };
      const completed: string[] = [];
      const confirmation = createOwnerLoginConfirmation({
        ownerFrame,
        origin,
        endpoint,
        complete(id) {
          completed.push(id);
          return true;
        },
      });
      const request = { method: 'POST', path: endpoint, frame: ownerFrame, origin, body: current };
      confirmation.begin(previous);
      confirmation.close();
      confirmation.begin(current);
      for (const foreign of [
        { ...request, frame: {} },
        { ...request, origin: 'https://foreign-fixture.invalid' },
        { ...request, body: previous },
      ]) {
        assert.equal(confirmation.handle(foreign), null);
        assert.deepEqual(completed, []);
      }
      const accepted = confirmation.handle(request);
      assert.deepEqual(accepted, {
        sessionId: current.sessionId,
        source: 'trusted-adapter',
        confirmed: true,
      });
      assert.deepEqual(completed, [current.sessionId]);
    });
  },
);

test('rejects closed source effects despite an allowed read session', timeout, async (t) => {
  await workerStand(t, {}, async (fixture) => {
    const control = await admitted(fixture, t);
    const { client } = control;
    let target = control.target;
    const effects = await effectState(fixture);
    const rows = verdicts(fixture).length;
    const operations = ['click', 'fill', 'goto', 'download', 'enterSecret', 'evaluate'] as const;
    for (const name of operations) {
      const marker = `SyntheticClosedSource-${name}`;
      const reply = await call(fixture, client, name, target, { progressToken: marker });
      safe(reply, [marker]);
      const code = observedCode(reply);
      t.diagnostic(
        `checkpoint=active-source-tool-dispatch tool=${name} code=${typeof code === 'number' || code === 'unsupported' ? code : 'other'}`,
      );
      if (reply.error) rpcCode(reply, -32601, 'Method not found');
      else if (reply.result?.content?.length === 1) refused(reply, 'unsupported');
      else {
        const parts = reply.result?.content;
        assert.ok(reply.result?.isError && parts?.length === 3 && code === 'unsupported');
        assert.equal(parts[2].mimeType, 'image/png');
        target = select(parts[1].text);
      }
      assert.deepEqual(await effectState(fixture), effects);
      t.diagnostic(`checkpoint=closed-source-effect tool=${name}`);
    }
    const blocked = verdicts(fixture).slice(rows);
    assert.equal(blocked.length, operations.length);
    assert.ok(blocked.every((row) => row.decision === 'blocked' && row.reason === 'unsupported'));
    assert.equal(savedSnapshots(fixture.paths.database).at(-1)?.rowid, target.snapshotNumber);
    noReadOutcome(fixture, 1);
    protectedResult(await call(fixture, client, 'readText', target), target.snapshotNumber);
    noReadOutcome(fixture, 2);
  });
});

test(
  'refuses unsupported stale changed or disallowed read targets without effect',
  matrix,
  async (t) => {
    for (const [kind, expected] of [
      ['unsupported method', 'unsupported'],
      ['unsupported option', 'unsupported'],
      ['old snapshot', 'stale'],
      ['changed node', 'stale'],
      ['classifier refusal', 'blocked-change'],
    ] as const) {
      await t.test(kind, timeout, async (t) => {
        await workerStand(t, {}, async (fixture) => {
          const { client, target: current, previous } = await admitted(fixture, t);
          const page = fixture.sourcePage();
          let target = current;
          if (kind === 'changed node') {
            const heading = page.locator('#overview');
            const oldNode = await heading.elementHandle();
            assert.ok(oldNode, 'BLOCKED: original node exists');
            try {
              await heading.evaluate((node) => node.replaceWith(node.cloneNode(true)));
              assert.ok(
                !(await oldNode.evaluate((node) => node.isConnected)),
                'BLOCKED: original node was replaced',
              );
              assert.equal(await heading.textContent(), 'Overview heading');
            } finally {
              await oldNode.dispose();
            }
          }
          if (kind === 'classifier refusal') {
            const fresh = content(
              await call(fixture, client, 'snapshot', {}),
              'snapshot with denied target',
            );
            const snapshot = JSON.parse(fresh[0].text ?? '') as {
              snapshot: number;
              elements: { n: number; text: string }[];
            };
            const targets = snapshot.elements.filter((node) => node.text === 'Send form');
            assert.ok(
              targets.length === 1 && targets[0].n > 0,
              'BLOCKED: unique current submit control',
            );
            target = { snapshotNumber: snapshot.snapshot, nodeNumber: targets[0].n };
          }
          if (kind === 'old snapshot') target = previous;
          const effects = await effectState(fixture);
          const rows = verdicts(fixture).length;
          const marker = 'SyntheticUnsupportedReadOption';
          if (kind === 'unsupported option') {
            const snapshots = savedSnapshots(fixture.paths.database);
            const invalid = await call(fixture, client, 'readText', {
              ...target,
              options: { fixtureOption: marker },
            });
            safe(invalid, [marker]);
            rpcCode(invalid, -32602, 'Invalid params');
            assert.deepEqual(savedSnapshots(fixture.paths.database), snapshots);
            assert.equal(verdicts(fixture).length, rows);
            assert.deepEqual(await effectState(fixture), effects);
            t.diagnostic('checkpoint=unknown-read-option-rejected-by-schema');
          }
          const options = kind === 'unsupported option' ? { options: { timeout: 1000 } } : {};
          const before = savedSnapshots(fixture.paths.database).at(-1);
          assert.ok(before);
          const reply = await call(
            fixture,
            client,
            kind === 'unsupported method' ? 'click' : 'readText',
            { ...target, ...options },
          );
          const code = observedCode(reply);
          t.diagnostic(
            `checkpoint=read-request-received code=${typeof code === 'number' || code === expected ? code : 'other'}`,
          );
          safe(reply, [marker]);
          assert.deepEqual(await effectState(fixture), effects);
          noReadOutcome(fixture, 1);
          const added = verdicts(fixture).slice(rows);
          t.diagnostic(`checkpoint=durable-verdict count=${added.length}`);
          assert.equal(code, expected, 'expected closed action refusal at the MCP client');
          assert.ok(reply.result?.isError === true, 'refusal must not count as a successful read');
          const parts = reply.result.content;
          assert.ok(
            parts?.length === 3 &&
              parts[1].type === 'text' &&
              parts[2].type === 'image' &&
              parts[2].mimeType === 'image/png',
            'refusal includes only the code and the fresh protected snapshot',
          );
          const next = JSON.parse(parts[1].text ?? '') as { snapshot: number };
          assert.notEqual(next.snapshot, before.rowid);
          const saved = savedSnapshot(fixture.paths.database, parts[1].text);
          assert.equal(saved.session_id, before.session_id);
          assert.equal(saved.snapshot_number, Number(before.snapshot_number) + 1);
          assert.ok(
            added.length === 1 && added[0].decision === 'blocked' && added[0].reason === expected,
          );
          assert.ok(Number.isSafeInteger(added[0].id) && Number(added[0].id) > 0);
          assert.equal(added[0].session_id, fixture.scope.sessionId);
          assert.equal(added[0].snapshot_number, before.snapshot_number);
        });
      });
    }
  },
);

test('keeps process output and synthetic source markers out of diagnostics', timeout, async (t) => {
  const stdout = 'SyntheticWorkerStdout';
  const stderr = 'SyntheticWorkerStderr';
  const sourceText = 'SyntheticSourceText';
  const requestMarker = 'SyntheticRequestMetadata';
  const markers = [stdout, stderr, sourceText, requestMarker];
  let child: ReturnType<typeof spawn> | undefined;
  const received = signal<boolean>();
  await workerStand(
    t,
    {
      async run(_command, _args, options) {
        assert.equal(options.stdio, 'ignore');
        const processFixture = spawn(
          process.execPath,
          [
            '-e',
            'process.stdout.write(process.argv[1]); process.stderr.write(process.argv[2]); process.exitCode = 19; process.stdin.resume()',
            stdout,
            stderr,
          ],
          { env: {}, stdio: ['pipe', 'pipe', 'pipe'] },
        );
        child = processFixture;
        let output = '';
        let errorOutput = '';
        processFixture.stdout.setEncoding('utf8').on('data', (chunk) => {
          output += chunk;
        });
        processFixture.stderr.setEncoding('utf8').on('data', (chunk) => {
          errorOutput += chunk;
        });
        const finished = once(processFixture, 'close').then(
          ([code]) => {
            received.resolve(output === stdout && errorOutput === stderr && code === 19);
            return typeof code === 'number' ? code : null;
          },
          () => {
            received.resolve(false);
            return null;
          },
        );
        return {
          started: true,
          finished,
          stop: () => {
            processFixture.kill();
          },
        };
      },
    },
    async (fixture) => {
      await fixture.debug();
      const { client, target } = await admitted(fixture, t);
      await fixture
        .sourcePage()
        .locator('#overview')
        .evaluate((heading, text) => {
          heading.textContent = text;
        }, sourceText);
      const parts = content(
        await call(fixture, client, 'snapshot', {}),
        'snapshot contains source marker',
      );
      assert.ok(
        parts[0].text?.includes(sourceText),
        'BLOCKED: source marker reached protected snapshot',
      );
      const reply = await call(fixture, client, 'readText', target, {
        progressToken: requestMarker,
      });
      assert.equal(reply.result?.content?.[0]?.text, 'stale');
      assert.equal(reply.result?.isError, true);
      noReadOutcome(fixture, 1);
      assert.ok(child?.stdin, 'BLOCKED: synthetic worker process started');
      child.stdin.end();
      assert.ok(
        await bounded(received.promise, 'both worker streams and exit observed'),
        'BLOCKED: both worker streams emitted their distinct markers',
      );
      t.diagnostic('checkpoint=source-snapshot-stale-refusal-stdout-stderr-exit');
      await until(
        () =>
          fixture.ownerPage
            .getByRole('button', { name: 'Открыть подготовку', exact: true })
            .isVisible(),
        'worker exit reached owner window',
      );
      safe(await fixture.ownerPage.locator('body').innerText(), [
        stdout,
        stderr,
        requestMarker,
        rawMarker,
      ]);
      await fixture.close();
      const records = await traces(fixture.paths.data);
      safe(records, markers);
      for (const [operation, outcome, reason] of [
        ['worker-launch', 'ok', undefined],
        ['channel-open', 'ok', undefined],
        ['current_task', 'ok', undefined],
        ['readText', 'ok', undefined],
        ['readText', 'refused', 'stale'],
        ['worker-exit', 'failed', 'nonzero-exit'],
      ]) {
        assert.ok(
          records.some(
            (row) =>
              row.operation === operation && row.outcome === outcome && row.reason === reason,
          ),
          `expected persisted diagnostic stage ${operation} ${outcome}`,
        );
      }
      const exit = records.filter((row) => row.operation === 'worker-exit');
      assert.equal(exit.length, 1);
      assert.equal(exit[0].exitCode, 19);
      const fields = new Set([
        'at',
        'sessionId',
        'level',
        'code',
        'operation',
        'outcome',
        'reason',
        'elapsedMs',
        'exitCode',
      ]);
      const preparation = records.filter((row) => row.code === 'preparation-trace');
      assert.ok(
        preparation.some((row) => row.operation === 'login-diagnostic' && row.reason === 'begin'),
        'login diagnostics are included in the privacy check',
      );
      for (const record of preparation) {
        const closed =
          record.operation === 'login-diagnostic'
            ? hasClosedSavedLoginDiagnosticFields(record)
            : Object.keys(record).every((key) => fields.has(key));
        assert.ok(closed, 'closed diagnostic fields');
      }
    },
  );
});
