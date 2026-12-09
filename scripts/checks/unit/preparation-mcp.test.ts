const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const test = require('node:test');

const loadMcp = async () =>
  (await import('../../../core/adapters/channel/preparation-mcp.ts')).createPreparationMcp;
const request = (id: number, method: string, params?: unknown) => ({
  jsonrpc: '2.0',
  id,
  method,
  ...(params === undefined ? {} : { params }),
});
const call = (id: number, name: string, args: unknown = {}) =>
  request(id, 'tools/call', { name, arguments: args });
const init = request(1, 'initialize', {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'synthetic-client', version: '1' },
});
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
const syntheticThreadId = '12345678-1234-4234-8234-123456789abc';
const codexExecCallMetadata = {
  callId: 'synthetic-call',
  threadId: syntheticThreadId,
  sessionId: '23456789-2345-4345-8345-23456789abcd',
  windowId: 'synthetic-window',
  itemId: 'synthetic-item',
  'x-codex-turn-metadata': {
    threadId: false,
    syntheticOptionalTurnData: [{ tag: 'synthetic-turn' }, null],
  },
};

function fixture({ gateRead = false } = {}) {
  const calls: unknown[][] = [];
  let ownerOpened = false;
  const task = {
    type: 'preparation' as const,
    sourceId: 'synthetic-source',
    instruction: 'synthetic task',
  };
  const snapshot = {
    snapshot: 1,
    page: { host: 'example.test', path: '/', title: 'synthetic' },
    truncated: false,
    frames: [],
    elements: [],
  };
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const ports: Parameters<Awaited<ReturnType<typeof loadMcp>>>[0] = {
    getTask: async (...args: unknown[]) => {
      calls.push(['getTask', ...args]);
      return ownerOpened ? { ok: true, task } : { ok: false, code: 'blocked' };
    },
    getSnapshot: async (...args: unknown[]) => {
      calls.push(['getSnapshot', ...args]);
      return { ok: true, snapshot, image: { bytes, snapshotNumber: 1 } };
    },
    readText: async (...args: unknown[]) => {
      calls.push(['readText', ...args]);
      if (gateRead && !ownerOpened) return { ok: false, code: 'session-unavailable' };
      return {
        ok: true,
        text: 'synthetic text',
        snapshot: { ...snapshot, snapshot: 2 },
        image: { bytes, snapshotNumber: 2 },
      };
    },
  };
  return {
    calls,
    ports,
    task,
    snapshot,
    bytes,
    open: () => {
      ownerOpened = true;
    },
  };
}

function object(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function result(value: unknown) {
  return object(object(value).result);
}
function string(value: unknown): string {
  assert.ok(typeof value === 'string');
  return value;
}
function array(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value;
}
async function handshake(handler: (value: unknown) => Promise<unknown>) {
  const response = object(await handler(init));
  assert.equal(response.jsonrpc, '2.0');
  assert.equal(response.id, 1);
  const data = result(response);
  assert.equal(data.protocolVersion, '2025-11-25');
  assert.ok(object(data.capabilities).tools);
  assert.equal(typeof object(data.serverInfo).name, 'string');
  assert.equal(typeof object(data.serverInfo).version, 'string');
  assert.equal(await handler(initialized), undefined);
}
function resultContent(response: unknown) {
  assert.equal(object(response).jsonrpc, '2.0');
  return array(result(response).content).map(object);
}
function isError(value: unknown) {
  const response = object(value);
  return response.error || (response.result && object(response.result).isError);
}

function errorCode(value: unknown) {
  return object(object(value).error).code;
}

async function checkRestrictedInventory() {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  await handshake(handler);
  const pong = await handler(request(2, 'ping'));
  assert.deepEqual(pong, { jsonrpc: '2.0', id: 2, result: {} });
  const list = array(result(await handler(request(3, 'tools/list'))).tools).map(object);
  assert.deepEqual(list.map((tool) => tool.name).sort(), ['current_task', 'readText', 'snapshot']);
  for (const tool of list) {
    const schema = object(tool.inputSchema);
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
    assert.ok(schema.properties);
  }
  const schemas = Object.fromEntries(
    list.map((tool) => [string(tool.name), object(tool.inputSchema)]),
  );
  assert.deepEqual(Object.keys(object(schemas.current_task.properties)), []);
  assert.deepEqual(Object.keys(object(schemas.snapshot.properties)), []);
  const readSchema = schemas.readText;
  const properties = object(readSchema.properties);
  assert.deepEqual(Object.keys(properties).sort(), ['nodeNumber', 'options', 'snapshotNumber']);
  assert.deepEqual([...array(readSchema.required)].sort(), ['nodeNumber', 'snapshotNumber']);
  for (const key of ['snapshotNumber', 'nodeNumber']) {
    const property = object(properties[key]);
    assert.equal(property.type, 'integer');
    assert.ok(Number.isSafeInteger(property.minimum));
    assert.ok(Number.isSafeInteger(property.maximum));
  }
  const options = object(properties.options);
  assert.equal(options.additionalProperties, false);
  assert.deepEqual(Object.keys(object(options.properties)), ['deep']);
  assert.equal(object(object(options.properties).deep).type, 'boolean');
  assert.deepEqual(f.calls, []);
}

async function checkReadOnlyAnnotations() {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  await handshake(handler);
  const tools = array(result(await handler(request(2, 'tools/list'))).tools).map(object);
  assert.equal(tools.length, 3);
  for (const tool of tools) {
    assert.deepEqual(tool.annotations, { readOnlyHint: true }, string(tool.name));
  }
  assert.deepEqual(f.calls, []);
}

test('tools/list с числовым progressToken возвращает тот же список инструментов', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  await handshake(handler);
  const baseline = result(await handler(request(2, 'tools/list')));
  const list = array(baseline.tools).map(object);
  assert.deepEqual(list.map((tool) => tool.name).sort(), ['current_task', 'readText', 'snapshot']);
  const reply = await handler(request(3, 'tools/list', { _meta: { progressToken: 1 } }));
  assert.deepEqual(reply, { jsonrpc: '2.0', id: 3, result: baseline });
  assert.deepEqual(f.calls, []);
});

for (const progressToken of ['synthetic-progress', 1]) {
  test(`tools/call принимает progressToken типа ${typeof progressToken} и передаёт порту только аргументы`, async () => {
    const create = await loadMcp();
    const f = fixture();
    const handler = create(f.ports);
    await handshake(handler);
    const args = { snapshotNumber: 1, nodeNumber: 2, options: { deep: true } };
    const reply = await handler(
      request(2, 'tools/call', {
        name: 'readText',
        arguments: args,
        _meta: { progressToken },
      }),
    );
    assert.equal(object(reply).error, undefined);
    assert.deepEqual(f.calls, [['readText', args]]);
    assert.deepEqual(resultContent(reply)[0], { type: 'text', text: 'synthetic text' });
  });
}

test('метаданные MCP сохраняют проверку готовности соединения', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  const _meta = { progressToken: 1 };
  const list = request(2, 'tools/list', { _meta });
  const task = request(3, 'tools/call', { name: 'current_task', _meta });
  assert.equal(errorCode(await handler(list)), -32002);
  assert.equal(errorCode(await handler(task)), -32002);
  assert.equal(result(await handler(init)).protocolVersion, '2025-11-25');
  assert.equal(errorCode(await handler(list)), -32002);
  assert.equal(errorCode(await handler(task)), -32002);
  assert.deepEqual(f.calls, []);
});

test('tools/call с progressToken учитывает разрешение владельца', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  await handshake(handler);
  const params = { name: 'current_task', _meta: { progressToken: 1 } };
  const blocked = await handler(request(2, 'tools/call', params));
  assert.deepEqual(blocked, {
    jsonrpc: '2.0',
    id: 2,
    result: { content: [{ type: 'text', text: 'blocked' }], isError: true },
  });
  f.open();
  const content = resultContent(await handler(request(3, 'tools/call', params)));
  assert.deepEqual(content, [{ type: 'text', text: JSON.stringify(f.task) }]);
  assert.deepEqual(f.calls, [['getTask'], ['getTask']]);
});

test('tools/call принимает progressToken и threadId, сохраняя разрешение владельца и аргументы порта', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  await handshake(handler);
  const _meta = { progressToken: 1, threadId: syntheticThreadId };
  const taskParams = { _meta, name: 'current_task', arguments: {} };
  assert.deepEqual(await handler(request(2, 'tools/call', taskParams)), {
    jsonrpc: '2.0',
    id: 2,
    result: { content: [{ type: 'text', text: 'blocked' }], isError: true },
  });
  assert.deepEqual(f.calls, [['getTask']]);

  f.open();
  const task = await handler(request(3, 'tools/call', taskParams));
  assert.deepEqual(resultContent(task), [{ type: 'text', text: JSON.stringify(f.task) }]);
  const args = { snapshotNumber: 1, nodeNumber: 2, options: { deep: true } };
  const read = await handler(
    request(4, 'tools/call', { _meta, name: 'readText', arguments: args }),
  );
  assert.deepEqual(resultContent(read)[0], { type: 'text', text: 'synthetic text' });
  assert.deepEqual(f.calls, [
    ['getTask'],
    ['getTask'],
    ['readText', { snapshotNumber: 1, nodeNumber: 2, options: { deep: true } }],
  ]);
});

test('threadId допускается только как UUID в метаданных tools/call', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  await handshake(handler);
  const _meta = { progressToken: 1, threadId: syntheticThreadId };
  const params = { _meta, name: 'readText', arguments: { snapshotNumber: 1, nodeNumber: 2 } };
  const invalid = [
    request(2, 'tools/call', { ...params, _meta: { ..._meta, threadId: syntheticThreadId + '0' } }),
    request(3, 'tools/call', {
      ...params,
      _meta: { ..._meta, threadId: '12345678-1234-4234-8234-123456789abg' },
    }),
    request(4, 'tools/call', { ...params, _meta: { ..._meta, threadId: 1 } }),
    request(5, 'tools/call', { ...params, _meta: { ..._meta, extra: true } }),
    request(6, 'tools/call', {
      ...params,
      arguments: { ...params.arguments, threadId: syntheticThreadId },
    }),
    request(7, 'tools/list', { _meta }),
  ];
  for (const message of invalid) {
    assert.equal(errorCode(await handler(message)), -32602, JSON.stringify(message));
  }
  assert.deepEqual(f.calls, []);
});

test('Codex Exec передаёт полные метаданные tools/call без изменения допуска и аргументов readText', async () => {
  const create = await loadMcp();
  const f = fixture({ gateRead: true });
  const handler = create(f.ports);
  await handshake(handler);
  const args = { snapshotNumber: 1, nodeNumber: 2, options: { deep: true } };
  const expectedCall = ['readText', { snapshotNumber: 1, nodeNumber: 2, options: { deep: true } }];
  const params = {
    name: 'readText',
    arguments: args,
    _meta: { progressToken: 1, ...codexExecCallMetadata },
  };
  assert.deepEqual(await handler(request(2, 'tools/call', params)), {
    jsonrpc: '2.0',
    id: 2,
    result: { content: [{ type: 'text', text: 'session-unavailable' }], isError: true },
  });
  assert.deepEqual(f.calls, [expectedCall]);

  f.open();
  const reply = await handler(
    request(3, 'tools/call', {
      ...params,
      _meta: {
        ...params._meta,
        callId: 'c'.repeat(256),
        windowId: 'w'.repeat(256),
        itemId: 'i'.repeat(256),
        'x-codex-turn-metadata': {},
      },
    }),
  );
  assert.deepEqual(reply, {
    jsonrpc: '2.0',
    id: 3,
    result: {
      content: [
        { type: 'text', text: 'synthetic text' },
        { type: 'text', text: JSON.stringify({ ...f.snapshot, snapshot: 2 }) },
        { type: 'image', mimeType: 'image/png', data: f.bytes.toString('base64') },
      ],
    },
  });
  assert.deepEqual(f.calls, [expectedCall, expectedCall]);
});

test('tools/call отклоняет неверные значения и неизвестные ключи внешних метаданных Codex Exec', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  await handshake(handler);
  const tooLong = 'x'.repeat(257);
  const invalidCallId = [1, '', tooLong];
  const invalidUuid = [1, 'synthetic-not-a-uuid', tooLong];
  const invalidValues = {
    callId: invalidCallId,
    threadId: invalidUuid,
    sessionId: invalidUuid,
    windowId: invalidCallId,
    itemId: invalidCallId,
    'x-codex-turn-metadata': [null, [], 'synthetic-turn'],
    extra: [true],
  };
  let id = 2;
  for (const [key, values] of Object.entries(invalidValues)) {
    for (const value of values) {
      const message = request(id++, 'tools/call', {
        name: 'readText',
        arguments: { snapshotNumber: 1, nodeNumber: 2 },
        _meta: { progressToken: 1, [key]: value },
      });
      assert.equal(errorCode(await handler(message)), -32602, `${key}: ${JSON.stringify(value)}`);
    }
  }
  assert.deepEqual(f.calls, []);
});

test('tools/list отклоняет каждый ключ метаданных, допустимый только для tools/call', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  await handshake(handler);
  for (const [index, [key, value]] of Object.entries(codexExecCallMetadata).entries()) {
    const message = request(2 + index, 'tools/list', { _meta: { progressToken: 1, [key]: value } });
    assert.equal(errorCode(await handler(message)), -32602, key);
  }
  assert.deepEqual(f.calls, []);
});

async function checkInvalidMetadataEnvelopes() {
  const invalidParams = [
    { _meta: null },
    { _meta: [] },
    { _meta: 'synthetic' },
    { _meta: { progressToken: 1, extra: true } },
    { _meta: { progressToken: null } },
    { _meta: { progressToken: true } },
    { _meta: { progressToken: [] } },
    { _meta: { progressToken: {} } },
    { _meta: { progressToken: 1 }, extra: true },
    { progressToken: 1 },
  ];
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  await handshake(handler);
  for (const [index, params] of invalidParams.entries()) {
    const list = request(2 + index * 2, 'tools/list', params);
    const snapshot = request(list.id + 1, 'tools/call', {
      name: 'snapshot',
      arguments: {},
      ...params,
    });
    for (const message of [list, snapshot]) {
      assert.equal(errorCode(await handler(message)), -32602, JSON.stringify(message));
    }
  }
  assert.deepEqual(f.calls, []);
}

test('keeps three read only tools and rejects invalid metadata envelopes', async (t: import('node:test').TestContext) => {
  await t.test(
    'согласует MCP и объявляет только ограниченные инструменты',
    checkRestrictedInventory,
  );
  await t.test(
    'tools/list объявляет для всех трёх инструментов ровно readOnlyHint: true',
    checkReadOnlyAnnotations,
  );
  await t.test(
    'tools/list и tools/call отклоняют неверные метаданные и неизвестные параметры',
    checkInvalidMetadataEnvelopes,
  );
});

test('tools/call с progressToken сохраняет строгую проверку инструментов и аргументов', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  await handshake(handler);
  const _meta = { progressToken: 'synthetic-progress' };
  const selector = { snapshotNumber: 1, nodeNumber: 2 };
  const invalid = [
    { name: 'current_task', arguments: { extra: true } },
    { name: 'snapshot', arguments: { _meta } },
    { name: 'readText', arguments: { ...selector, nodeNumber: '2' } },
    { name: 'readText', arguments: { ...selector, options: { deep: true, extra: true } } },
  ];
  for (const [index, params] of invalid.entries()) {
    const message = request(2 + index, 'tools/call', { ...params, _meta });
    assert.equal(errorCode(await handler(message)), -32602, JSON.stringify(message));
  }
  const unknown = request(6, 'tools/call', { name: 'synthetic-unknown-tool', _meta });
  assert.equal(errorCode(await handler(unknown)), -32601);
  assert.deepEqual(f.calls, []);
});

test('не вызывает сценарии до рукопожатия и при неверных или неизвестных командах', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  for (const message of [
    call(2, 'current_task'),
    call(3, 'snapshot'),
    call(4, 'readText', { snapshotNumber: 1, nodeNumber: 1 }),
  ]) {
    const reply = await handler(message);
    assert.ok(isError(reply));
  }
  assert.deepEqual(f.calls, []);
  await handshake(handler);
  const invalid = [
    call(10, 'current_task', { extra: true }),
    call(11, 'snapshot', { extra: true }),
    call(12, 'readText', {}),
    call(13, 'readText', null),
    call(14, 'readText', { snapshotNumber: 0, nodeNumber: 1 }),
    call(15, 'readText', { snapshotNumber: 1, nodeNumber: -1 }),
    call(16, 'readText', { snapshotNumber: 1.5, nodeNumber: 1 }),
    call(17, 'readText', { snapshotNumber: Number.MAX_SAFE_INTEGER + 1, nodeNumber: 1 }),
    call(18, 'readText', { snapshotNumber: '1', nodeNumber: 1 }),
    call(19, 'readText', { snapshotNumber: 1, nodeNumber: 1, options: { deep: 'true' } }),
    call(20, 'readText', { snapshotNumber: 1, nodeNumber: 1, options: { deep: true, extra: 1 } }),
    call(21, 'readText', { snapshotNumber: 1, nodeNumber: 1, method: 'domClick' }),
    call(22, 'constructor'),
    call(23, '__proto__'),
    call(24, 'domClick'),
    request(25, 'tools/call', { name: 'current_task', arguments: {}, extra: 1 }),
    request(26, 'unsupported', { name: 'snapshot' }),
  ];
  for (const message of invalid) {
    const reply = await handler(message);
    assert.ok(isError(reply), JSON.stringify(message));
  }
  assert.deepEqual(f.calls, []);
});

test('передаёт только доверенные аргументы и возвращает защищённые текст и PNG', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  await handshake(handler);
  const blocked = await handler(call(2, 'current_task'));
  assert.match(JSON.stringify(blocked), /blocked/);
  assert.deepEqual(f.calls, [['getTask']]);
  f.open();
  const task = resultContent(await handler(call(3, 'current_task')));
  assert.deepEqual(JSON.parse(string(task.find((entry) => entry.type === 'text')?.text)), f.task);
  const contents = resultContent(await handler(call(4, 'snapshot')));
  assert.ok(contents.every((entry) => entry.type === 'text' || entry.type === 'image'));
  const text = contents.find((entry) => entry.type === 'text');
  assert.deepEqual(JSON.parse(string(text?.text)), f.snapshot);
  const image = contents.find((entry) => entry.type === 'image');
  assert.deepEqual(image, {
    type: 'image',
    mimeType: 'image/png',
    data: f.bytes.toString('base64'),
  });
  assert.doesNotMatch(JSON.stringify(contents), /"bytes"|snapshotNumber|"type":"Buffer"/);
  const args = { snapshotNumber: 1, nodeNumber: 2, options: { deep: true } };
  const read = resultContent(await handler(call(5, 'readText', args)));
  assert.match(JSON.stringify(read), /synthetic text/);
  await handler(call(6, 'readText', { snapshotNumber: 1, nodeNumber: 2 }));
  assert.deepEqual(f.calls, [
    ['getTask'],
    ['getTask'],
    ['getSnapshot'],
    ['readText', args],
    ['readText', { snapshotNumber: 1, nodeNumber: 2 }],
  ]);
});

test('скрывает ошибки портов и изолирует состояние соединений', async () => {
  const create = await loadMcp();
  const f = fixture();
  const first = create(f.ports);
  const second = create(f.ports);
  await handshake(first);
  const denied = await second(call(2, 'snapshot'));
  assert.ok(isError(denied));
  assert.deepEqual(f.calls, []);
  await handshake(second);
  await second(call(3, 'snapshot'));
  assert.deepEqual(f.calls, [['getSnapshot']]);
  for (const name of ['getTask', 'getSnapshot', 'readText']) {
    const ports: Parameters<Awaited<ReturnType<typeof loadMcp>>>[0] = {
      ...f.ports,
      [name]: async () => {
        throw new Error('synthetic-private-error');
      },
    };
    const handler = create(ports);
    await handshake(handler);
    const method =
      name === 'getTask' ? 'current_task' : name === 'getSnapshot' ? 'snapshot' : 'readText';
    const args = name === 'readText' ? { snapshotNumber: 1, nodeNumber: 1 } : {};
    const response = await handler(call(4, method, args));
    assert.ok(isError(response));
    assert.doesNotMatch(JSON.stringify(response), /synthetic-private-error|stack/);
    const error = object(response).error;
    if (error) {
      assert.deepEqual(Object.keys(object(error)).sort(), ['code', 'message']);
      assert.equal(typeof object(error).code, 'number');
    }
  }
});

test('ping доступен до завершения рукопожатия', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  assert.deepEqual(await handler(request(2, 'ping')), { jsonrpc: '2.0', id: 2, result: {} });
  assert.equal(result(await handler(init)).protocolVersion, '2025-11-25');
  assert.deepEqual(await handler(request(3, 'ping')), { jsonrpc: '2.0', id: 3, result: {} });
  assert.deepEqual(f.calls, []);
});

test('согласует поддерживаемую версию с клиентом старого протокола', async () => {
  const create = await loadMcp();
  const f = fixture();
  const handler = create(f.ports);
  const response = await handler(
    request(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'synthetic-client', version: '1' },
    }),
  );
  assert.equal(result(response).protocolVersion, '2025-11-25');
  assert.equal(await handler(initialized), undefined);
  assert.deepEqual(result(await handler(request(2, 'ping'))), {});
  assert.deepEqual(f.calls, []);
});

test('readText возвращает текст, следующий снимок и соответствующий PNG', async () => {
  const create = await loadMcp();
  const f = fixture();
  const successor = { ...f.snapshot, snapshot: 2 };
  const ports: Parameters<Awaited<ReturnType<typeof loadMcp>>>[0] = {
    ...f.ports,
    readText: async () => ({
      ok: true as const,
      text: 'synthetic text',
      snapshot: successor,
      image: { bytes: f.bytes, snapshotNumber: 2 },
    }),
  };
  const handler = create(ports);
  await handshake(handler);
  const content = resultContent(
    await handler(call(2, 'readText', { snapshotNumber: 1, nodeNumber: 2 })),
  );
  assert.equal(content.length, 3);
  assert.deepEqual(content[0], { type: 'text', text: 'synthetic text' });
  assert.equal(content[1].type, 'text');
  assert.deepEqual(JSON.parse(string(content[1].text)), successor);
  assert.deepEqual(content[2], {
    type: 'image',
    mimeType: 'image/png',
    data: f.bytes.toString('base64'),
  });
});

test('readText и snapshot сообщают причину отсутствия PNG без изображения', async (t: import('node:test').TestContext) => {
  const create = await loadMcp();
  for (const method of ['snapshot', 'readText']) {
    for (const code of ['login-step', 'unstable', 'limit', 'error'] as const) {
      await t.test(`${method}: ${code}`, async () => {
        const f = fixture();
        const successor = { ...f.snapshot, snapshot: 2 };
        const result = { ok: true as const, snapshot: successor, image: { code } };
        const ports: Parameters<Awaited<ReturnType<typeof loadMcp>>>[0] = {
          ...f.ports,
          getSnapshot: async () => result,
          readText: async () => ({ ...result, text: 'synthetic text' }),
        };
        const handler = create(ports);
        await handshake(handler);
        const args = method === 'readText' ? { snapshotNumber: 1, nodeNumber: 2 } : {};
        const content = resultContent(await handler(call(2, method, args)));
        const offset = method === 'readText' ? 1 : 0;
        assert.equal(content.length, offset + 2);
        if (offset) assert.deepEqual(content[0], { type: 'text', text: 'synthetic text' });
        assert.equal(content[offset].type, 'text');
        assert.deepEqual(JSON.parse(string(content[offset].text)), successor);
        assert.deepEqual(content[offset + 1], { type: 'text', text: code });
      });
    }
  }
});

test('причины отказа readText передаются фиксированными кодами', async (t: import('node:test').TestContext) => {
  const create = await loadMcp();
  for (const [code, expected] of [
    ['hidden', 'hidden'],
    ['disabled', 'disabled'],
    ['foreign-frame', 'foreign-frame'],
    ['stale', 'stale'],
    ['synthetic-unknown', 'internal'],
  ] as const) {
    await t.test(code, async () => {
      const f = fixture();
      const handler =
        code === 'synthetic-unknown'
          ? create({
              ...f.ports,
              readText: async () => ({ ok: false, code }),
            } as unknown as Parameters<typeof create>[0])
          : create({ ...f.ports, readText: async () => ({ ok: false, code }) });
      await handshake(handler);
      const response = await handler(call(2, 'readText', { snapshotNumber: 1, nodeNumber: 2 }));
      assert.equal(result(response).isError, true);
      assert.deepEqual(resultContent(response), [{ type: 'text', text: expected }]);
    });
  }
});
