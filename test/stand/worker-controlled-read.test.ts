const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const { spawn }: typeof import('node:child_process') = require('node:child_process');
const { once }: typeof import('node:events') = require('node:events');
const { Duplex }: typeof import('node:stream') = require('node:stream');
const {
  archiveResponses,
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
  savedSnapshot,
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
      async function revoked() {
        await until(() => source.isClosed(), 'archive worker exit closes its source');
        refused(await (await fixture.connect()).call('snapshot'), 'session-unavailable');
        t.diagnostic(`checkpoint=archive-worker-revoked shape=${shape}`);
      }
      if (shape === 'legacy') {
        assert.equal(rows.length, 0, 'legacy control must have no read effect');
        assert.equal(savedSnapshots(fixture.paths.database).length, 0);
        assert.deepEqual(fixture.events, []);
        await incomplete(fixture.paths.data, 'exit-before-call');
        await incompleteWindow(fixture.ownerPage);
        noRaw(await fixture.ownerPage.locator('body').innerText());
        await revoked();
        t.diagnostic('checkpoint=legacy-host-refusal');
        await worker.stop();
        return;
      }
      const initialization = allWire.findIndex(
        ({ request, reply }) =>
          request.method === 'initialize' &&
          request.id !== undefined &&
          reply?.id === request.id &&
          reply.jsonrpc === '2.0' &&
          !reply.error &&
          !reply.result?.isError &&
          !!reply.result?.protocolVersion,
      );
      const discovery = allWire.findIndex(
        ({ request, reply }, index) =>
          index > initialization &&
          request.method === 'tools/list' &&
          request.id !== undefined &&
          reply?.id === request.id &&
          reply.jsonrpc === '2.0' &&
          !reply.error &&
          !reply.result?.isError &&
          JSON.stringify(reply.result?.tools?.map(({ name }) => name).sort()) ===
            JSON.stringify(['current_task', 'readText', 'snapshot']),
      );
      const firstCall = allWire.findIndex(({ request }) => request.method === 'tools/call');
      assert.ok(initialization >= 0 && discovery > initialization && discovery < firstCall);
      t.diagnostic('checkpoint=archive-mcp-discovery shape=' + shape);
      const wire = receipts[2].wire;
      const initial = receipts[1].wire.reply?.result?.content?.[0]?.text;
      const args = select(initial);
      const successor = protectedResult(wire.reply!, args.snapshotNumber);
      const before = savedSnapshot(fixture.paths.database, initial);
      const after = savedSnapshot(fixture.paths.database, wire.reply?.result?.content?.[1]?.text);
      const [row] = rows;
      assert.ok(
        rows.length === 1 &&
          row.session_id === fixture.scope.sessionId &&
          row.decision === 'allowed' &&
          row.status === 'ok' &&
          row.snapshot_number === before.snapshot_number &&
          row.node_number === args.nodeNumber,
        'HTTP receipt must match durable verdict and outcome',
      );
      assert.deepEqual(
        savedSnapshots(fixture.paths.database).filter(
          (entry) => entry.session_id === row.session_id,
        ),
        [before, after],
      );
      assert.equal(after.rowid, successor.snapshot);
      assert.equal(after.snapshot_number, Number(before.snapshot_number) + 1);
      assert.deepEqual(fixture.events, ['effect-start', 'effect']);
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
          cells[5] === String(row.snapshot_number) &&
          cells[6] === String(args.nodeNumber) &&
          cells.at(-2) === 'allowed' &&
          cells.at(-1) === 'ok'
        );
      }, 'trusted UI row for the archive verdict');
      noRaw([rows, savedSnapshots(fixture.paths.database)]);
      noRaw(await matching.innerText());
      t.diagnostic(`checkpoint=archive-worker-sqlite-ui shape=${shape}`);
      await until(
        () =>
          fixture.ownerPage
            .getByRole('button', { name: 'Открыть подготовку', exact: true })
            .isVisible(),
        'archive worker exit revokes source',
      );
      await revoked();
      t.diagnostic(`checkpoint=archive-mcp-receipt-projection-revocation shape=${shape}`);
      await worker.stop();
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

async function fixtureHttp(fixture: ReturnType<typeof archiveResponses>, body: string) {
  // Exercise the HTTP parser and response writer over an in-memory connection.
  const chunks: Buffer[] = [];
  const socket = Object.assign(
    new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk);
        done();
      },
    }),
    {
      destroySoon(this: import('node:stream').Duplex) {
        this.end(() => this.destroy());
      },
    },
  );
  const closed = once(socket, 'close');
  assert.ok(fixture.server.emit('connection', socket));
  socket.push(
    'POST /responses HTTP/1.1\r\nHost: fixture.invalid\r\nConnection: close\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
  try {
    await bounded(closed, 'in-memory HTTP response');
  } finally {
    socket.destroy();
  }
  const reply = Buffer.concat(chunks).toString();
  const status = /^HTTP\/1\.1 (\d{3}) /.exec(reply);
  assert.ok(status, 'expected an HTTP response');
  return { status: Number(status[1]), reply };
}

function fixtureRequest(
  fixture: ReturnType<typeof archiveResponses>,
  tools: unknown,
  input: unknown,
) {
  return fixtureHttp(fixture, JSON.stringify({ model: 'gpt-6.1-sol', tools, input }));
}

test('requires the direct Responses output wrapper even with matching MCP content', async (t) => {
  const content = 'Synthetic task receipt';
  const wire: Wire[] = [
    {
      request: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'current_task', _meta: { callId: 'fixture_call_1' } },
      },
      reply: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: content }] } },
    },
  ];
  const tools = ['current_task', 'snapshot', 'readText'].map((name) => ({
    type: 'function',
    name: 'mcp__foliome__' + name,
  }));
  const completeReply = wire[0].reply!;
  const incompleteReply: ToolReply = { ...completeReply, result: { content: [{ type: 'text' }] } };
  for (const [label, type, output, stage, diagnostic, reference = wire] of [
    ['valid', 'function_call_output', content],
    [
      'valid content parts',
      'function_call_output',
      [null, { type: 'input_text', text: JSON.stringify({ value: content }) }],
    ],
    [
      'custom wrapper',
      'custom_tool_call_output',
      content,
      'typed HTTP output for prior call',
      'output-wrapper-mismatch',
    ],
    [
      'search wrapper',
      'tool_search_output',
      content,
      'typed HTTP output for prior call',
      'output-wrapper-mismatch',
    ],
    [
      'custom wrapper with missing reference reply',
      'custom_tool_call_output',
      content,
      'typed HTTP output for prior call',
      'output-wrapper-mismatch',
      [{ request: wire[0].request }],
    ],
    [
      'custom wrapper with incomplete reference part',
      'custom_tool_call_output',
      content,
      'typed HTTP output for prior call',
      'output-wrapper-mismatch',
      [{ request: wire[0].request, reply: incompleteReply }],
    ],
    [
      'unrelated content',
      'function_call_output',
      'A different synthetic receipt',
      'provider received protected MCP content',
      'response-mismatch',
    ],
  ] as const) {
    await t.test(label, async () => {
      const diagnostics: string[] = [];
      const fixture = archiveResponses('tools', [...reference], (message) =>
        diagnostics.push(message),
      );
      assert.equal((await fixtureRequest(fixture, tools, [])).status, 200);
      const valid = stage === undefined;
      assert.equal(
        (await fixtureRequest(fixture, tools, [{ type, call_id: 'fixture_call_1', output }]))
          .status,
        valid ? 200 : 500,
      );
      assert.equal(fixture.receipts.length, valid ? 1 : 0);
      if (valid) {
        assert.equal(fixture.verdict().fault, undefined);
        assert.equal(await fixture.checkExit(Promise.resolve(0)), 0);
        assert.deepEqual(diagnostics, []);
      } else {
        assert.equal(fixture.verdict().fault?.product, true);
        await preservesResponseMismatch(fixture, stage);
        assert.deepEqual(diagnostics, ['checkpoint=archive-cli-' + diagnostic]);
      }
    });
  }
  for (const [label, reply, stage] of [
    [
      'missing reference content',
      { jsonrpc: '2.0', id: 1 },
      'successful MCP response before receipt',
    ],
    ...[
      ['non-array', { length: 1 }],
      ['empty list', []],
      ['null part', [null]],
      ['primitive part', [content]],
      ['unsupported part type', [{ type: 'unknown', text: content }]],
      ['missing text', [{ type: 'text' }]],
      ['non-string text', [{ type: 'text', text: 7 }]],
      ['missing image data', [{ type: 'image' }]],
      ['empty image data', [{ type: 'image', data: '' }]],
      ['non-string image data', [{ type: 'image', data: 7 }]],
      ['mixed reference with incomplete part', [{ type: 'text', text: content }, { type: 'text' }]],
    ].map(
      ([kind, parts]) =>
        [
          `incomplete reference content (${kind})`,
          { ...completeReply, result: { content: parts } },
          'successful MCP response before receipt',
        ] as const,
    ),
    ['missing reference reply', undefined, 'reference MCP reply and identifier'],
    [
      'missing reference ID',
      { ...completeReply, id: undefined },
      'reference MCP reply and identifier',
    ],
    ...[
      ['null', null],
      ['array', []],
      ['boolean', true],
      ['object', {}],
      ['fraction', 1.5],
    ].map(
      ([kind, id]) =>
        [
          `unusable reference ID (${kind})`,
          { ...completeReply, id },
          'reference MCP reply and identifier',
        ] as const,
    ),
    ['mismatched usable numeric reference ID', { ...completeReply, id: 2 }],
    ['mismatched usable string reference ID', { ...completeReply, id: 'other' }],
    ['mismatched empty string reference ID', { ...completeReply, id: '' }],
  ] as const) {
    await t.test(label, async () => {
      const diagnostics: string[] = [];
      // The reference trace can omit the reply or carry a malformed runtime ID.
      const fixtureWire = [{ request: wire[0].request, reply: reply as ToolReply | undefined }];
      const fixture = archiveResponses('tools', fixtureWire, (message) =>
        diagnostics.push(message),
      );
      assert.equal((await fixtureRequest(fixture, tools, [])).status, 200);
      const returned = await fixtureRequest(fixture, tools, [
        { type: 'function_call_output', call_id: 'fixture_call_1', output: content },
      ]);
      assert.equal(returned.status, 500);
      assert.equal(fixture.receipts.length, 0);
      assert.equal(fixture.verdict().searchReceipts, 0);
      if (stage) {
        assert.deepEqual(fixture.verdict().fault, { stage, product: false });
        await assert.rejects(fixture.checkExit(Promise.resolve(0)), {
          message: 'BLOCKED: ' + stage,
        });
        await assert.rejects(fixture.checkExit(Promise.resolve(null)), {
          message: 'BLOCKED: ' + stage,
        });
        await assert.rejects(fixture.checkExit(Promise.reject(Error('late cleanup'))), {
          message: 'BLOCKED: ' + stage,
        });
        await assert.rejects(fixture.checkExit(Promise.reject(new assert.AssertionError({}))), {
          message: 'BLOCKED: ' + stage,
        });
        assert.deepEqual(diagnostics, []);
      } else {
        assert.equal(fixture.verdict().fault?.product, true);
        await preservesResponseMismatch(
          fixture,
          'HTTP call identifier tied to MCP request and reply',
        );
        assert.deepEqual(diagnostics, ['checkpoint=archive-cli-response-mismatch']);
      }
    });
  }
});

test('requires usable snapshot and readText references before recording receipts', async (t) => {
  const methods = ['current_task', 'snapshot', 'readText'];
  const tools = methods.map((name) => ({ type: 'function', name: 'mcp__foliome__' + name }));
  const readArgs = { snapshotNumber: 1, nodeNumber: 2 };
  const target = { n: readArgs.nodeNumber, text: 'Overview heading', attrs: { id: 'overview' } };
  const snapshot = {
    type: 'text',
    text: JSON.stringify({ snapshot: readArgs.snapshotNumber, elements: [target] }),
  };
  const unselectable = {
    type: 'text',
    text: JSON.stringify({ snapshot: readArgs.snapshotNumber, elements: [] }),
  };
  const text = { type: 'text', text: target.text };
  const successor = {
    type: 'text',
    text: JSON.stringify({
      snapshot: 2,
      elements: [{ ...target, text: target.text + ' [секрет]' }],
    }),
  };
  const png = {
    type: 'image',
    mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYcOA/AAQzAlBapFDUAAAAAElFTkSuQmCC',
  };
  const differentPng = {
    ...png,
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4f2ACAAURAlBsYMi2AAAAAElFTkSuQmCC',
  };
  const readContent = [text, successor, png];
  const snapshotStage = 'reference snapshot for readText selection';
  const readStage = 'reference readText response parts';
  const mismatchStage = 'provider received protected MCP content';
  const contents = [[{ type: 'text', text: 'Synthetic task receipt' }], [snapshot], readContent];
  for (const [label, step, parts, stage] of [
    ['valid readText with text, successor and PNG', 2, readContent],
    ['snapshot without selectable target', 1, [unselectable], snapshotStage],
    ['unmatched HTTP output before snapshot selection', 1, [unselectable], mismatchStage],
    ['readText without text in the first part', 2, [png, successor, png], readStage],
    ['readText without successor or PNG', 2, [text], readStage],
    [
      'readText with an incomplete successor',
      2,
      [text, { ...successor, text: '{}' }, png],
      readStage,
    ],
    ['readText without PNG', 2, [text, successor], readStage],
    [
      'readText with a non-PNG media type',
      2,
      [text, successor, { ...png, mimeType: 'image/jpeg' }],
      readStage,
    ],
    [
      'readText without the PNG signature',
      2,
      [text, successor, { ...png, data: 'dGVzdA==' }],
      readStage,
    ],
    ['unmatched HTTP image', 2, readContent, mismatchStage],
  ] as const) {
    await t.test(label, async () => {
      const diagnostics: string[] = [];
      const wire: Wire[] = methods.map((name, index) => {
        const id = index + 1;
        return {
          request: {
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name, _meta: { callId: `fixture_call_${id}` } },
          },
          reply: {
            jsonrpc: '2.0',
            id,
            result: { content: index === step ? [...parts] : contents[index] },
          },
        };
      });
      const fixture = archiveResponses('tools', wire, (message) => diagnostics.push(message));
      const emitted = await fixtureRequest(fixture, tools, []);
      assert.equal(emitted.status, 200);
      assert.match(emitted.reply, /"name":"mcp__foliome__current_task"/);
      for (let index = 0; index <= step; index++) {
        const callId = `fixture_call_${index + 1}`;
        let content = wire[index].reply!.result!.content!;
        if (index === step && stage === mismatchStage)
          content = step === 1 ? [snapshot] : [text, successor, differentPng];
        const output = content.map((part) =>
          part.type === 'image'
            ? { type: 'input_image', image_url: `data:${part.mimeType};base64,${part.data}` }
            : { type: 'input_text', text: part.text },
        );
        const returned = await fixtureRequest(fixture, tools, [
          { type: 'function_call_output', call_id: callId, output },
        ]);
        if (stage && index === step) {
          assert.equal(returned.status, 500);
          assert.equal(fixture.receipts.length, index);
        } else {
          assert.equal(returned.status, 200);
          assert.equal(fixture.receipts[index]?.wire, wire[index]);
          if (index === 1) {
            assert.match(returned.reply, /"name":"mcp__foliome__readText"/);
            assert.ok(returned.reply.includes(JSON.stringify(JSON.stringify(readArgs))));
          }
        }
      }
      assert.equal(fixture.verdict().searchReceipts, 0);
      if (stage === mismatchStage) {
        assert.deepEqual(fixture.verdict().fault, {
          stage,
          product: true,
          reason: 'response-mismatch',
        });
        await preservesResponseMismatch(fixture, stage);
        assert.deepEqual(diagnostics, ['checkpoint=archive-cli-response-mismatch']);
      } else if (stage) {
        assert.deepEqual(fixture.verdict().fault, { stage, product: false });
        const blocked = { message: 'BLOCKED: ' + stage };
        await assert.rejects(fixture.checkExit(Promise.resolve(0)), blocked);
        await assert.rejects(fixture.checkExit(Promise.resolve(null)), blocked);
        await assert.rejects(fixture.checkExit(Promise.reject(Error('late cleanup'))), blocked);
        assert.deepEqual(diagnostics, []);
      } else {
        assert.equal(fixture.receipts.length, methods.length);
        assert.equal(fixture.verdict().fault, undefined);
        assert.equal(await fixture.checkExit(Promise.resolve(0)), 0);
        assert.deepEqual(diagnostics, []);
      }
    });
  }
});

async function preservesResponseMismatch(
  fixture: ReturnType<typeof archiveResponses>,
  stage: string,
) {
  const mismatch = { message: 'archived CLI response mismatch: ' + stage };
  await assert.rejects(fixture.checkExit(Promise.resolve(0)), mismatch);
  await assert.rejects(fixture.checkExit(Promise.resolve(null)), mismatch);
  await assert.rejects(fixture.checkExit(Promise.reject(Error('late cleanup'))), mismatch);
  await assert.rejects(fixture.checkExit(Promise.reject(new assert.AssertionError({}))), mismatch);
}

test('requires a linked tool search result containing the requested Foliome function', async (t) => {
  const tool = {
    type: 'function',
    name: 'current_task',
    defer_loading: true,
    parameters: { type: 'object', properties: {} },
  };
  const namespace = { type: 'namespace', name: 'mcp__foliome', tools: [tool] };
  const lookup = [{ type: 'tool_search' }];
  const searchStage = 'matching HTTP tool search result for prior call';
  for (const [label, result, stage] of [
    ['valid', { tools: [namespace] }],
    ['empty tools', { tools: [] }, searchStage],
    ['null tool member', { tools: [null] }, searchStage],
    ['null namespace member', { tools: [{ ...namespace, tools: [null] }] }, searchStage],
    ['object namespace list', { tools: [{ ...namespace, tools: {} }] }, searchStage],
    ['null namespace list', { tools: [{ ...namespace, tools: null }] }, searchStage],
    ['string search list', { tools: 'invalid' }, searchStage],
    ['number tool name', { tools: [{ ...tool, name: 7 }] }, searchStage],
    ['number namespace name', { tools: [{ ...namespace, name: 7 }] }, searchStage],
    ['array tool namespace', { tools: [{ ...tool, namespace: [] }] }, searchStage],
    [
      'array search parameters',
      { tools: [{ ...namespace, tools: [{ ...tool, parameters: [] }] }] },
      searchStage,
    ],
    [
      'wrong function',
      { tools: [{ ...namespace, tools: [{ ...tool, name: 'snapshot' }] }] },
      searchStage,
    ],
    [
      'wrong call ID',
      { tools: [namespace], call_id: 'unrelated' },
      'linked HTTP output for prior call',
    ],
    ['wrong execution', { tools: [namespace], execution: 'server' }, searchStage],
  ] as const) {
    await t.test(label, async () => {
      const diagnostics: string[] = [];
      const fixture = archiveResponses('tools', [], (message) => diagnostics.push(message));
      const emitted = await fixtureRequest(fixture, lookup, []);
      assert.equal(emitted.status, 200);
      assert.match(emitted.reply, /"type":"tool_search_call","call_id":"fixture_call_1"/);
      const returned = await fixtureRequest(fixture, lookup, [
        {
          type: 'tool_search_output',
          call_id: 'fixture_call_1',
          execution: 'client',
          status: 'completed',
          ...result,
        },
      ]);
      const valid = stage === undefined;
      assert.equal(returned.status, valid ? 200 : 500);
      assert.equal(fixture.verdict().searchReceipts, valid ? 1 : 0);
      assert.equal(fixture.receipts.length, 0);
      if (valid) {
        assert.match(returned.reply, /"type":"function_call".*"name":"current_task"/);
        assert.equal(fixture.verdict().fault, undefined);
        assert.equal(await fixture.checkExit(Promise.resolve(0)), 0);
        await assert.rejects(fixture.checkExit(Promise.resolve(null)), {
          message: 'BLOCKED: archived CLI was interrupted',
        });
        await assert.rejects(fixture.checkExit(Promise.reject(Error('late cleanup'))), {
          message: 'late cleanup',
        });
        assert.deepEqual(diagnostics, []);
      } else {
        assert.equal(fixture.verdict().fault?.product, true);
        await preservesResponseMismatch(fixture, stage);
        assert.deepEqual(diagnostics, ['checkpoint=archive-cli-response-mismatch']);
      }
    });
  }
});

test('validates the HTTP envelope and declared tool inventories', async (t) => {
  const shapeStage = 'local Responses request shape';
  const inventoryStage = 'HTTP tool definitions';
  const lookup = { type: 'tool_search' };
  const message = { role: 'user', content: 'Synthetic request' };
  const tool = { type: 'function', name: 'another_tool' };
  const body = { model: 'gpt-6.1-sol', tools: [lookup], input: [message] };
  for (const [label, raw, stage] of [
    ['valid top-level list and untyped message', JSON.stringify(body)],
    [
      'valid additional tools and omitted top-level list',
      JSON.stringify({
        ...body,
        tools: undefined,
        input: [
          message,
          { type: 'additional_tools', tools: [lookup, { ...tool, parameters: null }] },
        ],
      }),
    ],
    ['invalid JSON', '{', shapeStage],
    ['null envelope', 'null', shapeStage],
    ['array envelope', '[]', shapeStage],
    ['null model', JSON.stringify({ ...body, model: null }), shapeStage],
    ['number input', JSON.stringify({ ...body, input: 7 }), shapeStage],
    ['null input', JSON.stringify({ ...body, input: null }), shapeStage],
    ['null input member', JSON.stringify({ ...body, input: [null] }), shapeStage],
    ['array input member', JSON.stringify({ ...body, input: [[]] }), shapeStage],
    ['string input member', JSON.stringify({ ...body, input: ['invalid'] }), shapeStage],
    ['null top-level list', JSON.stringify({ ...body, tools: null }), inventoryStage],
    ['string top-level list', JSON.stringify({ ...body, tools: 'invalid' }), inventoryStage],
    ['null top-level member', JSON.stringify({ ...body, tools: [null] }), inventoryStage],
    ['array top-level member', JSON.stringify({ ...body, tools: [[]] }), inventoryStage],
    ['number top-level member', JSON.stringify({ ...body, tools: [7] }), inventoryStage],
    [
      'null tool kind',
      JSON.stringify({ ...body, tools: [{ ...tool, type: null }] }),
      inventoryStage,
    ],
    [
      'number function name',
      JSON.stringify({ ...body, tools: [{ ...tool, name: 7 }] }),
      inventoryStage,
    ],
    [
      'null function namespace',
      JSON.stringify({ ...body, tools: [{ ...tool, namespace: null }] }),
      inventoryStage,
    ],
    [
      'object additional list',
      JSON.stringify({ ...body, input: [{ type: 'additional_tools', tools: {} }] }),
      inventoryStage,
    ],
    [
      'null additional member',
      JSON.stringify({ ...body, input: [{ type: 'additional_tools', tools: [null] }] }),
      inventoryStage,
    ],
  ] as const) {
    await t.test(label, async () => {
      const diagnostics: string[] = [];
      const fixture = archiveResponses('tools', [], (message) => diagnostics.push(message));
      const returned = await fixtureHttp(fixture, raw);
      assert.equal(returned.status, stage ? 500 : 200);
      assert.equal(fixture.receipts.length, 0);
      assert.equal(fixture.verdict().searchReceipts, 0);
      if (stage) {
        assert.equal(fixture.verdict().fault?.product, true);
        await preservesResponseMismatch(fixture, stage);
        assert.deepEqual(diagnostics, ['checkpoint=archive-cli-response-mismatch']);
      } else {
        assert.match(returned.reply, /"type":"tool_search_call"/);
        assert.equal(fixture.verdict().fault, undefined);
        assert.equal(await fixture.checkExit(Promise.resolve(0)), 0);
        assert.deepEqual(diagnostics, []);
      }
    });
  }
});

test('requires a textual legacy host failure', async (t) => {
  const stage = 'Code Mode host failure returned to provider';
  const message = 'Host executable was not found';
  const tools = [{ type: 'custom', name: 'exec' }];
  for (const [label, output, valid] of [
    ['text', message, true],
    ['typed part', [{ type: 'input_text', text: message }], true],
    ['object part type', [{ type: { toString: null }, text: message }], false],
    ['array part type', [{ type: ['text'], text: message }], false],
  ] as const) {
    await t.test(label, async () => {
      const diagnostics: string[] = [];
      const fixture = archiveResponses('legacy', [], (value) => diagnostics.push(value));
      assert.equal((await fixtureRequest(fixture, tools, [])).status, 200);
      const returned = await fixtureRequest(fixture, tools, [
        { type: 'custom_tool_call_output', call_id: 'fixture_call_1', output },
      ]);
      assert.equal(returned.status, valid ? 200 : 500);
      assert.equal(fixture.receipts.length, 0);
      assert.equal(fixture.verdict().searchReceipts, 0);
      assert.equal(fixture.verdict().legacyFailure, valid);
      if (valid) {
        assert.equal(fixture.verdict().fault, undefined);
        assert.equal(await fixture.checkExit(Promise.resolve(0)), 0);
        assert.deepEqual(diagnostics, []);
      } else {
        assert.equal(fixture.verdict().fault?.product, true);
        await preservesResponseMismatch(fixture, stage);
        assert.deepEqual(diagnostics, ['checkpoint=archive-cli-response-mismatch']);
      }
    });
  }
});

async function incomplete(file: string, reason: 'exit-before-call' | 'exit-before-read') {
  await until(
    async () => (await traces(file)).some((row) => row.operation === 'worker-exit'),
    'worker-exit checkpoint',
  );
  const exits = (await traces(file)).filter((row) => row.operation === 'worker-exit');
  assert.ok(
    exits.length === 1 &&
      exits[0].exitCode === 0 &&
      exits[0].outcome === 'failed' &&
      exits[0].reason === reason &&
      exits[0].delivered === 0,
    'worker exit zero without receipt must have the expected closed incomplete reason',
  );
}

async function incompleteWindow(page: import('playwright-core').Page) {
  await page.getByText('read-incomplete', { exact: true }).waitFor();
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
        await incompleteWindow(fixture.ownerPage);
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
      await incompleteWindow(fixture.ownerPage);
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
                ? { ...args, snapshotNumber: Number.MAX_SAFE_INTEGER }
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
          );
          await incompleteWindow(fixture.ownerPage);
          await until(() => page.isClosed(), 'source closed after incomplete worker exit');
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
      let coordinates: { snapshotNumber: unknown; nodeNumber: number } | undefined;
      let prior: ReturnType<typeof select> | undefined;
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
        const initial = savedSnapshot(fixture.paths.database, before[0]?.text);
        const local = { snapshotNumber: initial.snapshot_number, nodeNumber: args.nodeNumber };
        if (coordinates)
          assert.deepEqual(local, coordinates, 'two sessions reuse both local numbers');
        coordinates = local;
        if (prior) {
          assert.notEqual(args.snapshotNumber, prior.snapshotNumber);
          const effectsBefore = [...fixture.events];
          const snapshotsBefore = savedSnapshots(fixture.paths.database);
          const outcomesBefore = reads(fixture.paths.database).filter((row) => row.status !== null);
          refused(await client.call('readText', prior), 'stale');
          assert.deepEqual(fixture.events, effectsBefore);
          assert.deepEqual(savedSnapshots(fixture.paths.database), snapshotsBefore);
          assert.deepEqual(
            reads(fixture.paths.database).filter((row) => row.status !== null),
            outcomesBefore,
          );
          const stale = reads(fixture.paths.database).at(-1);
          assert.equal(stale?.session_id, initial.session_id);
          assert.equal(stale?.decision, 'blocked');
          assert.equal(stale?.reason, 'stale');
          t.diagnostic('checkpoint=old-wire-reference-refused-on-current-channel');
        }
        prior = args;
        timeline.length = 0;
        sent = undefined;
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
            row.snapshot_number === initial.snapshot_number &&
            row.node_number === args.nodeNumber &&
            !seen.has(row.session_id),
          'each receipt belongs to its own session and verdict',
        );
        seen.add(row.session_id);
        const commits = savedSnapshots(fixture.paths.database).filter(
          (entry) => entry.session_id === row.session_id,
        );
        const saved = savedSnapshot(fixture.paths.database, reply.result?.content?.[1]?.text);
        assert.deepEqual(commits, [initial, saved]);
        assert.equal(saved.rowid, successor.snapshot);
        assert.equal(saved.snapshot_number, Number(initial.snapshot_number) + 1);
        assert.equal(fixture.events.filter((event) => event === 'effect-start').length, index + 1);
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
            cells[5] === String(row.snapshot_number) &&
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
          index === 0 ? 1 : 3,
          'allowed and stale verdicts must remain distinct after closing',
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
