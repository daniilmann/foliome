import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { Wire } from './worker-preparation.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { createHash }: typeof import('node:crypto') = require('node:crypto');
const { execFileSync, spawn }: typeof import('node:child_process') = require('node:child_process');
const { once }: typeof import('node:events') = require('node:events');
const { createReadStream }: typeof import('node:fs') = require('node:fs');
const {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
  chmod,
  copyFile,
}: typeof import('node:fs/promises') = require('node:fs/promises');
const { createServer }: typeof import('node:http') = require('node:http');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { basename, isAbsolute, join, resolve }: typeof import('node:path') = require('node:path');
const {
  bounded,
  content,
  json,
  noRaw,
  protectedResult,
  select,
  until,
}: typeof import('./worker-preparation.ts') = require('./worker-preparation.ts');

type Tree = { tree: string; sha: string };
type Inputs = {
  current: Tree;
  previous: Tree;
  nodeArchive: string;
  codexArchive: string;
  legacySource?: 'current' | 'previous';
};
const root = '/Library/Application Support/Foliome';
const fixtureOwner = '/fixture/owner';
const fixtureAgent = '/fixture/agent';
const cleanEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };

function validateLegacySource(paths: Inputs) {
  assert.ok(
    paths.legacySource === undefined ||
      paths.legacySource === 'current' ||
      paths.legacySource === 'previous',
    'BLOCKED: invalid legacy source',
  );
}

function runFile(
  command: string,
  args: string[],
  cwd?: string,
  reason = 'archive, tree, or planned executable verification failed',
) {
  try {
    return execFileSync(command, args, {
      cwd,
      env: cwd ? { ...cleanEnv, HOME: cwd, CODEX_HOME: cwd } : cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    });
  } catch {
    assert.fail('BLOCKED: ' + reason);
  }
}

async function fixtures(): Promise<Inputs | undefined> {
  const config = process.env.FOLIOME_WORKER_FIXTURES;
  if (!config) {
    assert.ok(
      process.env.FOLIOME_REQUIRE_NATIVE_WORKER !== '1',
      'BLOCKED: native worker fixture file absent',
    );
    return;
  }
  assert.ok(isAbsolute(config), 'BLOCKED: native fixture file must be absolute');
  const paths = json<Inputs>(
    await readFile(config, 'utf8').catch(() => undefined),
    'native fixture file',
  );
  validateLegacySource(paths);
  assert.ok(
    process.platform === 'darwin' && process.arch === 'arm64',
    'BLOCKED: native macOS ARM64 required',
  );
  for (const tree of [paths?.current, paths?.previous]) {
    assert.ok(
      typeof tree?.tree === 'string' && isAbsolute(tree.tree) && /^[a-f0-9]{40}$/.test(tree.sha),
      'BLOCKED: absolute Git tree and exact SHA required',
    );
    assert.ok(
      runFile('/usr/bin/git', ['rev-parse', '--verify', tree.sha + '^{commit}'], tree.tree)
        .toString()
        .trim() === tree.sha,
      'BLOCKED: exact commit absent',
    );
  }
  assert.ok(
    paths.current.sha !== paths.previous.sha,
    'BLOCKED: independent prior and candidate SHAs required',
  );
  const here = await realpath(resolve(__dirname, '../../..'));
  assert.ok(
    (await realpath(paths.current.tree)) === here &&
      runFile('/usr/bin/git', ['rev-parse', 'HEAD'], here).toString().trim() ===
        paths.current.sha &&
      runFile(
        '/usr/bin/git',
        ['diff', '--name-only', paths.current.sha, '--', 'core', 'base', 'release'],
        here,
      ).length === 0,
    'BLOCKED: candidate runtime tree must match the pinned candidate SHA',
  );
  for (const archive of [paths.nodeArchive, paths.codexArchive]) {
    assert.ok(
      typeof archive === 'string' && isAbsolute(archive),
      'BLOCKED: explicit absolute archive path required',
    );
  }
  return paths;
}

type Artifact = { version: string; sha256: string };
type Manifest = { node: Artifact; codex: Artifact };
function blob(tree: Tree, name: string) {
  return runFile('/usr/bin/git', ['show', `${tree.sha}:${name}`], tree.tree);
}

async function verifyArchive(file: string, staged: string, expected: Artifact, cap: number) {
  const stat = await lstat(file).catch(() => undefined);
  assert.ok(
    stat &&
      stat.isFile() &&
      stat.size > 0 &&
      stat.size <= cap &&
      /^[a-f0-9]{64}$/.test(expected.sha256),
    'BLOCKED: pinned archive absent or outside bounds',
  );
  await copyFile(file, staged);
  const copied = await lstat(staged);
  assert.ok(
    copied.isFile() && copied.size === stat.size,
    'BLOCKED: archive changed during staging',
  );
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(staged)) hash.update(chunk);
  assert.ok(
    hash.digest('hex') === expected.sha256,
    'BLOCKED: archive digest disagrees with the verified tree',
  );
}

function key(byte: number) {
  return (
    'ssh-ed25519 ' +
    Buffer.concat([
      Buffer.from('0000000b7373682d6564323535313900000020', 'hex'),
      Buffer.alloc(32, byte),
    ]).toString('base64')
  );
}

function plannedFile(
  files: { path: string; content: string; uid: number; gid: number; mode: number }[],
  name: string,
) {
  const matching = files.filter((file) => file.path === `${root}/executor/root/${name}`);
  assert.ok(
    matching.length === 1 &&
      matching[0].uid === 0 &&
      matching[0].gid === 0 &&
      matching[0].mode === 0o755,
    'BLOCKED: protected planned executable',
  );
  return matching[0].content;
}

async function plannedWorker(dir: string, paths: Inputs, prior: boolean, signal: AbortSignal) {
  const tree = prior ? paths.previous : paths.current;
  const manifest = json<Manifest>(
    blob(tree, 'release/manifest.json').toString(),
    'tree release manifest',
  );
  assert.ok(
    /^26\.13\.\d+$/.test(manifest.node.version) && /^\d+\.\d+\.\d+$/.test(manifest.codex.version),
    'BLOCKED: invalid runtime manifest',
  );
  const nodeArchive = join(dir, 'node.tar.gz');
  const codexArchive = join(dir, 'codex.tar.gz');
  const archives = await Promise.allSettled([
    verifyArchive(paths.nodeArchive, nodeArchive, manifest.node, 128 * 1024 * 1024),
    verifyArchive(paths.codexArchive, codexArchive, manifest.codex, 256 * 1024 * 1024),
  ]);
  for (const archive of archives) {
    if (archive.status === 'rejected') throw archive.reason;
  }
  signal.throwIfAborted();
  assert.ok(!dir.includes("'"), 'BLOCKED: fixture directory is not a shell literal');
  const nodeMember = `node-v${manifest.node.version}-darwin-arm64/bin/node`;
  const codexMember = 'codex-aarch64-apple-darwin';
  const members = [
    [nodeArchive, nodeMember, 2],
    [codexArchive, codexMember, 0],
  ] as const;
  for (const [file, member, strip] of members) {
    const listed = runFile('/usr/bin/tar', ['-tzf', file]).toString().split('\n');
    assert.equal(
      listed.filter((entry) => entry === member).length,
      1,
      'BLOCKED: archive member identity',
    );
    // Keep extracted bytes off stdout/stderr and below the archive's published limits.
    runFile('/usr/bin/tar', ['-xzf', file, '-C', dir, '--strip-components', String(strip), member]);
  }
  const node = join(dir, 'node');
  const codex = join(dir, codexMember);
  for (const binary of [node, codex]) {
    const stat = await lstat(binary);
    assert.ok(
      stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 512 * 1024 * 1024,
      'BLOCKED: extracted executable bounds',
    );
    await chmod(binary, 0o700);
    runFile('/usr/bin/codesign', ['--verify', '--strict', binary]);
  }
  verifyVersion('node', node, manifest.node.version, dir);
  verifyVersion('codex', codex, manifest.codex.version, dir);
  const planner = join(dir, 'planner.cjs');
  await writeFile(planner, blob(tree, 'base/system-install-layout.js'), { mode: 0o600 });
  const input = {
    sha: tree.sha,
    owner: { uid: 501, home: fixtureOwner },
    agent: { uid: 503, name: 'executor', home: fixtureAgent },
    keys: { owner: key(1), launch: key(2), host: key(3), dev: key(4) },
    runtime: { node: manifest.node.version, codex: manifest.codex.version },
  };
  const result = json<{ ok: boolean; plan?: { files: Parameters<typeof plannedFile>[0] } }>(
    runFile(
      node,
      [
        '-e',
        'process.stdout.write(JSON.stringify(require(process.argv[1]).planInstalledSystemInstall(JSON.parse(process.argv[2]))))',
        planner,
        JSON.stringify(input),
      ],
      dir,
    ).toString(),
    'plan generated by archived runtime',
  );
  assert.ok(
    result.ok && Array.isArray(result.plan?.files),
    'BLOCKED: exact tree planner did not produce an install plan',
  );
  return {
    codex,
    codexVersion: manifest.codex.version,
    tree,
    worker: plannedFile(result.plan.files, 'launch'),
    client: plannedFile(result.plan.files, 'channel-client'),
  };
}

function verifyVersion(kind: 'node' | 'codex', binary: string, expected: string, cwd: string) {
  const unavailable = 'archived ' + kind + ' version unavailable';
  const output = runFile(binary, ['--version'], cwd, unavailable).toString('utf8').trim();
  const prefix = kind === 'node' ? 'v' : 'codex-cli ';
  const actual = output.slice(prefix.length);
  assert.ok(
    output.startsWith(prefix) && /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(actual),
    'BLOCKED: ' + unavailable,
  );
  assert.ok(actual === expected, 'archived ' + kind + ' version mismatch');
}

type ToolDefinition = {
  type: string;
  name?: string;
  namespace?: string;
  tools?: unknown;
  parameters?: unknown;
};
type Shape = 'tools' | 'additional_tools' | 'legacy';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function missingHost(output: unknown): boolean {
  // The returned call output can be a text value or Responses input text parts.
  const parts: unknown[] = Array.isArray(output) ? output : [output];
  return parts.some((part) => {
    let message: unknown = part;
    if (isRecord(part) && (part.type === 'text' || part.type === 'input_text')) message = part.text;
    return (
      typeof message === 'string' &&
      /host executable (?:was )?not found|code.?mode[ _-]host.{0,160}(?:not found|unavailable|missing|no such file|could not (?:find|locate))|(?:not found|unavailable|missing).{0,160}code.?mode[ _-]host/i.test(
        message,
      )
    );
  });
}
const names = ['current_task', 'snapshot', 'readText'] as const;
const expectedDefaultModel = 'gpt-6.1-sol';
const outputTypes = ['function_call_output', 'custom_tool_call_output', 'tool_search_output'];
const snapshotReferenceStage = 'reference snapshot for readText selection';
const readReferenceStage = 'reference readText response parts';
type ReferencePart =
  { type: 'text'; text: string } | { type: 'image'; data: string; mimeType?: unknown };
type ResponseMismatch = 'response-mismatch' | 'output-wrapper-mismatch';
type ResponseFault =
  { stage: string; product: false } | { stage: string; product: true; reason: ResponseMismatch };
type ExpectResponse = (condition: unknown, reason?: ResponseMismatch) => asserts condition;

function isReferencePart(part: unknown): part is ReferencePart {
  return (
    isRecord(part) &&
    ((part.type === 'text' && typeof part.text === 'string') ||
      (part.type === 'image' && typeof part.data === 'string' && part.data.length > 0))
  );
}

function requireReadReference(parts: ReferencePart[]) {
  const [text, successor, png] = parts;
  const blocked = 'BLOCKED: ' + readReferenceStage;
  assert.ok(text?.type === 'text' && successor?.type === 'text', blocked);
  const snapshot = json<unknown>(successor.text, readReferenceStage);
  assert.ok(
    isRecord(snapshot) &&
      typeof snapshot.snapshot === 'number' &&
      Number.isSafeInteger(snapshot.snapshot) &&
      snapshot.snapshot > 0 &&
      Array.isArray(snapshot.elements),
    blocked,
  );
  assert.ok(
    png?.type === 'image' &&
      png.mimeType === 'image/png' &&
      Buffer.from(png.data, 'base64').subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
    blocked,
  );
}

function isToolDefinition(tool: unknown): tool is ToolDefinition {
  return (
    isRecord(tool) &&
    typeof tool.type === 'string' &&
    (typeof tool.name === 'string' ||
      (tool.name === undefined && !['function', 'custom', 'namespace'].includes(tool.type))) &&
    (tool.namespace === undefined || typeof tool.namespace === 'string')
  );
}

function flattenTools(
  tools: unknown,
  expectResponse: ExpectResponse,
  namespace?: string,
): ToolDefinition[] {
  expectResponse(Array.isArray(tools) && tools.every(isToolDefinition));
  return tools.flatMap((tool) => {
    if (tool.type === 'namespace') {
      expectResponse(namespace === undefined && typeof tool.name === 'string');
      return flattenTools(tool.tools, expectResponse, tool.name);
    }
    return namespace === undefined ? [tool] : [{ ...tool, namespace }];
  });
}

function foliomeName(tool: ToolDefinition) {
  if (tool.type !== 'function') return;
  if (['mcp__foliome', 'foliome'].includes(tool.namespace ?? '')) return tool.name;
  if (tool.namespace === undefined && tool.name?.startsWith('mcp__foliome__'))
    return tool.name.slice('mcp__foliome__'.length);
}

function strings(value: unknown): string[] {
  const pending = [value];
  const found: string[] = [];
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === 'string') {
      found.push(next);
      if (/^\s*[\[{]/.test(next)) {
        try {
          pending.push(JSON.parse(next));
        } catch {
          /* ordinary text */
        }
      }
    } else if (next && typeof next === 'object') {
      for (const child of Object.values(next)) pending.push(child);
    }
  }
  return found;
}

function responses(shape: Shape, observed: Wire[], diagnostic?: (message: string) => void) {
  const receipts: { wire: Wire }[] = [];
  let selected: { id: string; name?: string; search?: (typeof names)[number] } | undefined;
  let readArgs: ReturnType<typeof select> | undefined;
  let emits = 0;
  let legacyFailure = false;
  let hostSelected = false;
  let fault: ResponseFault | undefined;
  let searchReceipts = 0;
  let requests = 0;
  const catalog = new Map<string, ToolDefinition>();
  const server = createServer(async (req, res) => {
    let stage = 'local Responses request shape';
    function expectResponse(
      condition: unknown,
      reason: ResponseMismatch = 'response-mismatch',
    ): asserts condition {
      if (condition) return;
      if (!fault?.product) {
        fault = { stage, product: true, reason };
        diagnostic?.('checkpoint=archive-cli-' + fault.reason);
      }
      assert.fail('archived CLI response mismatch: ' + stage);
    }
    try {
      expectResponse(req.method === 'POST' && req.url === '/responses');
      let raw = '';
      for await (const chunk of req) {
        raw += chunk.toString();
        expectResponse(raw.length <= 8 * 1024 * 1024);
      }
      let body: unknown;
      try {
        body = JSON.parse(raw);
        noRaw(body);
      } catch (error) {
        expectResponse(
          !(
            error instanceof SyntaxError ||
            error instanceof RangeError ||
            error instanceof assert.AssertionError
          ),
        );
        throw error;
      }
      expectResponse(
        isRecord(body) &&
          typeof body.model === 'string' &&
          body.model.length > 0 &&
          Array.isArray(body.input) &&
          body.input.every(isRecord),
      );
      requests++;
      expectResponse(requests <= 9);
      stage = 'HTTP tool definitions';
      const top = body.tools === undefined ? [] : flattenTools(body.tools, expectResponse);
      const added = body.input
        .filter((item) => item.type === 'additional_tools')
        .flatMap((item) => flattenTools(item.tools, expectResponse));
      const all = [...top, ...added];
      if (shape !== 'legacy') {
        stage = 'model and direct Foliome inventory on the expected Responses shape';
        expectResponse(body.model === expectedDefaultModel);
        const [branch, other] = shape === 'tools' ? [top, added] : [added, top];
        expectResponse(!other.some(foliomeName));
        const declared = branch.flatMap((tool) => {
          const name = foliomeName(tool);
          return name ? [[name, tool] as const] : [];
        });
        if (declared.length) {
          const tools = new Map(declared);
          expectResponse(
            declared.length === names.length && names.every((name) => tools.has(name)),
          );
          for (const [name, tool] of tools) catalog.set(name, tool);
        }
      }
      if (selected) {
        const expectedType = selected.search
          ? 'tool_search_output'
          : shape === 'legacy'
            ? 'custom_tool_call_output'
            : 'function_call_output';
        const outputs = body.input.filter(
          (item) =>
            item.call_id === selected?.id &&
            typeof item.type === 'string' &&
            outputTypes.includes(item.type),
        );
        const [output] = outputs;
        stage = 'linked HTTP output for prior call';
        expectResponse(outputs.length === 1);
        stage = 'typed HTTP output for prior call';
        expectResponse(output.type === expectedType, 'output-wrapper-mismatch');
        stage = 'HTTP output content for prior call';
        expectResponse(selected.search || output.output !== undefined);
        if (shape === 'legacy') {
          stage = 'Code Mode host failure returned to provider';
          legacyFailure = missingHost(output.output);
          expectResponse(legacyFailure);
        } else if (selected.search) {
          stage = 'matching HTTP tool search result for prior call';
          expectResponse(output.status === 'completed' && output.execution === 'client');
          const searched = selected.search;
          const matches = flattenTools(output.tools, expectResponse).filter(
            (tool) => foliomeName(tool) === searched,
          );
          const [match] = matches;
          expectResponse(matches.length === 1 && isRecord(match.parameters));
          catalog.set(searched, match);
          searchReceipts++;
        } else if (selected.name) {
          stage = 'HTTP call identifier tied to MCP request and reply';
          const correlated = observed.filter(
            ({ request }) =>
              request.method === 'tools/call' &&
              request.params?.name === selected?.name &&
              (request.params?._meta as { callId?: string } | undefined)?.callId === selected?.id,
          );
          expectResponse(correlated.length === 1);
          const wire = correlated[0];
          stage = 'reference MCP reply and identifier';
          const reply = wire.reply;
          const id = reply?.id;
          assert.ok(
            reply &&
              (typeof id === 'string' ||
                (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0)),
            'BLOCKED: ' + stage,
          );
          stage = 'HTTP call identifier tied to MCP request and reply';
          expectResponse(id === wire.request.id);
          stage = 'successful MCP response before receipt';
          const parts: unknown = content(reply, stage);
          assert.ok(Array.isArray(parts) && parts.every(isReferencePart), 'BLOCKED: ' + stage);
          if (selected.name === 'readText') {
            stage = readReferenceStage;
            requireReadReference(parts);
          }
          stage = 'provider received protected MCP content';
          const received = strings(output?.output);
          expectResponse(
            parts.every((part) =>
              part.type === 'image'
                ? received.some((value) => value.endsWith(part.data))
                : received.includes(part.text),
            ),
          );
          if (selected.name === 'snapshot') {
            stage = snapshotReferenceStage;
            const first = parts[0];
            readArgs = select(first.type === 'text' ? first.text : undefined);
          }
          receipts.push({ wire });
        }
      }
      let item: Record<string, unknown>;
      const callId = `fixture_call_${++emits}`;
      if (shape === 'legacy' && !hostSelected) {
        stage = 'stock Code Mode exec declaration before host failure';
        const host = all.find((tool) => tool.name === 'exec' && tool.type === 'custom');
        expectResponse(host);
        hostSelected = true;
        selected = { id: callId };
        item = {
          type: 'custom_tool_call',
          call_id: callId,
          name: host.name,
          namespace: host.namespace,
          input:
            'const result=await tools.mcp__foliome__current_task({}); text(result.content[0].text);',
        };
      } else if (shape !== 'legacy' && receipts.length < names.length) {
        const name = names[receipts.length];
        stage = 'complete direct Foliome inventory on the expected Responses shape';
        const actual = catalog.get(name);
        if (!actual) {
          const lookup = all.find((tool) => tool.type === 'tool_search');
          expectResponse(lookup && !selected?.search);
          selected = { id: callId, search: name };
          item = {
            type: 'tool_search_call',
            call_id: callId,
            execution: 'client',
            arguments: JSON.stringify({ query: name + ' on foliome', limit: 3 }),
          };
        } else {
          selected = { id: callId, name };
          const args = name === 'readText' ? readArgs : {};
          item = {
            type: 'function_call',
            call_id: callId,
            name: actual.name,
            namespace: actual.namespace,
            arguments: JSON.stringify(args),
          };
        }
      } else {
        selected = undefined;
        item = {
          type: 'message',
          role: 'assistant',
          id: 'fixture_message',
          content: [{ type: 'output_text', text: 'Complete' }],
        };
      }
      const id = `fixture_response_${requests}`;
      const events = [
        { type: 'response.created', response: { id } },
        { type: 'response.output_item.done', item },
        {
          type: 'response.completed',
          response: {
            id,
            usage: {
              input_tokens: 0,
              input_tokens_details: null,
              output_tokens: 0,
              output_tokens_details: null,
              total_tokens: 0,
            },
          },
        },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
      );
    } catch {
      fault ??= { stage, product: false };
      res.writeHead(500).end();
    }
  });
  return {
    server,
    receipts,
    verdict() {
      return { legacyFailure, hostSelected, requests, fault, searchReceipts };
    },
    async checkExit(finished: Promise<number | null>) {
      let exit;
      try {
        exit = await bounded(finished, 'archive worker final outcome', 45_000);
      } finally {
        if (fault)
          assert.fail(
            (fault.product ? 'archived CLI response mismatch: ' : 'BLOCKED: ') + fault.stage,
          );
      }
      assert.ok(exit !== null, 'BLOCKED: archived CLI was interrupted');
      return exit;
    },
  };
}

function execute(t: TestContext, paths: Inputs, shape: Shape, socket: string, observed: Wire[]) {
  validateLegacySource(paths);
  const fixture = responses(shape, observed, (message) => t.diagnostic(message));
  const directory = mkdtemp(join(tmpdir(), 'archive-worker-'));
  const cleanup = new AbortController();
  const signal = AbortSignal.any([t.signal, cleanup.signal]);
  let closing: Promise<void> | undefined;
  function closeServer() {
    if (!fixture.server.listening) return closing;
    closing = new Promise<void>((resolve, reject) => {
      fixture.server.close((error) => (error ? reject(error) : resolve()));
    });
    fixture.server.closeAllConnections();
    return closing;
  }
  const starting = directory.then(async (dir) =>
    launch(
      signal,
      await realpath(dir),
      paths,
      shape,
      socket,
      observed,
      fixture,
      closeServer,
      (message) => t.diagnostic(message),
    ),
  );
  t.after(async () => {
    cleanup.abort();
    try {
      await (await starting.catch(() => undefined))?.stop();
    } finally {
      await closeServer();
    }
    const dir = await directory.catch(() => undefined);
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  return starting;
}

async function launch(
  signal: AbortSignal,
  dir: string,
  paths: Inputs,
  shape: Shape,
  socket: string,
  observed: Wire[],
  fixture: ReturnType<typeof responses>,
  closeServer: () => Promise<void> | undefined,
  diagnostic: (message: string) => void,
) {
  const { codex, codexVersion, tree, worker, client } = await plannedWorker(
    dir,
    paths,
    shape === 'legacy' && paths.legacySource !== 'current',
    signal,
  );
  signal.throwIfAborted();
  fixture.server.listen(0, '127.0.0.1');
  await once(fixture.server, 'listening');
  const port = (fixture.server.address() as AddressInfo).port;
  const provider = `model_providers.fixture={name="Local fixture",base_url="http://127.0.0.1:${port}",wire_api="responses",request_max_retries=0,stream_max_retries=0}`;
  const plannedCodex = `${root}/executor/share/${tree.sha}/codex`;
  const plannedWork = `${root}/executor/root/work`;
  const plannedClient = `${root}/executor/root/channel-client`;
  // The host UID, root-owned paths and entry proof are verified outside the sandbox
  // by the installed release. Here the exact Git plan and staged signed archives
  // supply the executable; only its host-specific prefix is outside the stand.
  const matchWorker = worker.match(/\n(cd '[^'\n]+'\nexec [\s\S]+)$/);
  const matchClient = client.match(/\n(exec \/usr\/bin\/nc -U )'[^'\n]+'\n$/);
  assert.ok(
    matchWorker &&
      matchWorker[1].startsWith(`cd '${plannedWork}'\n`) &&
      matchClient &&
      matchWorker[1].includes(`'${plannedCodex}' exec`),
    'BLOCKED: stock launcher and channel client invocation',
  );
  const home = join(dir, 'home');
  const work = join(dir, 'work');
  const clientPath = join(dir, 'channel-client');
  const command = join(dir, 'observe-argv');
  const argvCount = join(dir, 'argv-count');
  const replacePath = (bytes: string, from: string, to: string) => {
    assert.ok(bytes.includes(from) && !to.includes("'"), 'BLOCKED: exact stand path substitution');
    return bytes.replaceAll(from, to);
  };
  await Promise.all([
    mkdir(work, { mode: 0o700 }),
    mkdir(join(home, 'codex'), { recursive: true, mode: 0o700 }),
    mkdir(join(home, 'tmp'), { recursive: true, mode: 0o700 }),
  ]);
  const plannedHome = `${fixtureAgent}/Library/Application Support/Foliome`;
  let invocation = replacePath(matchWorker[1], plannedHome, home);
  invocation = replacePath(invocation, plannedWork, work);
  invocation = replacePath(invocation, plannedClient, clientPath);
  invocation = replacePath(invocation, plannedCodex, command);
  const providerArgs = ['-c', 'model_provider="fixture"', '-c', provider];
  let catalog: { path: string; sha256: string } | undefined;
  if (shape === 'tools') {
    const catalogPath = join(dir, 'catalog.json');
    const bundled = json<{ models: { slug: string; use_responses_lite?: boolean }[] }>(
      runFile(codex, ['debug', 'models', '--bundled'], dir).toString('utf8'),
      'explicitly bundled catalog',
    );
    const automatic = bundled.models.filter(({ slug }) => slug === expectedDefaultModel);
    assert.ok(automatic.length === 1 && automatic[0].use_responses_lite === true);
    automatic[0].use_responses_lite = false;
    await writeFile(catalogPath, JSON.stringify(bundled), { mode: 0o600, flag: 'wx' });
    catalog = {
      path: catalogPath,
      sha256: createHash('sha256')
        .update(await readFile(catalogPath))
        .digest('hex'),
    };
    providerArgs.push('-c', `model_catalog_json="${catalogPath}"`);
  }
  const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
  invocation = invocation.replace(
    `'${command}' exec`,
    [command, ...providerArgs, 'exec'].map(quote).join(' '),
  );
  const server =
    `mcp_servers={ foliome = { command = "${clientPath}", enabled_tools = ["current_task","snapshot","readText"], required = true` +
    (shape === 'legacy' ? '' : ', omit_tools_from=["code_mode","deferred"]') +
    ' } }';
  const expectedArgs = [
    ...providerArgs,
    'exec',
    '--disable',
    'apps',
    '--disable',
    'shell_tool',
    '--disable',
    'unified_exec',
    '--disable',
    'skill_search',
    '--strict-config',
    '--ignore-user-config',
    '--ignore-rules',
    '--sandbox',
    'read-only',
    '--ephemeral',
    '--skip-git-repo-check',
    '-c',
    server,
    '-c',
    'approval_policy="never"',
    '-c',
    'web_search="disabled"',
    'Use only current_task, snapshot, and readText. Call current_task first and follow the protected task it returns.',
  ];
  const semanticArgv = expectedArgs.map((arg) => {
    if (arg === provider) return arg.replace(':' + port + '"', ':0"');
    if (catalog && arg === `model_catalog_json="${catalog.path}"`)
      return `model_catalog_json="sha256:${catalog.sha256}"`;
    return arg.replaceAll(clientPath, plannedClient);
  });
  const argvSha256 = createHash('sha256').update(JSON.stringify(semanticArgv)).digest('hex');
  const argvCheck = join(dir, 'check-argv');
  await writeFile(
    argvCheck,
    [
      '#!/bin/sh',
      'set -eu',
      `[ "$(/bin/pwd -P)" = ${quote(work)} ]`,
      `[ "$(/usr/bin/stat -f '%Lp' .)" = 700 ]`,
      `[ "$#" -eq ${expectedArgs.length} ]`,
      ...expectedArgs.flatMap((arg) => [`[ "$1" = ${quote(arg)} ]`, 'shift']),
    ].join('\n') + '\n',
    { mode: 0o700 },
  );
  await writeFile(
    command,
    `#!/bin/sh\nset -eu\n` +
      `'${argvCheck}' "$@"\nprintf '%s\\n' "$#" > '${argvCount}'\nexec '${codex}' "$@"\n`,
    { mode: 0o700 },
  );
  await writeFile(clientPath, `#!/bin/sh\n${matchClient[1]}'${socket}'\n`, { mode: 0o700 });
  const launcher = join(dir, 'launch');
  const guard = worker
    .split('\n')
    .filter(
      (line) =>
        line === '[ "$#" -eq 0 ] || exit 1' || line.startsWith('[ -z "${SSH_ORIGINAL_COMMAND-}" ]'),
    );
  assert.ok(guard.length === 2, 'BLOCKED: expected stock worker invocation guards');
  await writeFile(
    launcher,
    ['#!/bin/sh', 'set -eu', 'umask 077', ...guard, invocation].join('\n'),
    { mode: 0o700 },
  );
  const binaryHash = createHash('sha256');
  for await (const chunk of createReadStream(codex)) binaryHash.update(chunk);
  const binarySha256 = binaryHash.digest('hex');
  signal.throwIfAborted();
  // Keep the archived CLI and its stdio MCP child in a fixture-owned process group.
  // Leave the lease in the gate's private directory until that group is gone.
  const leases = process.env.FOLIOME_GATE_WORKER_LEASES;
  const lease = leases ? join(leases, basename(dir)) : undefined;
  if (lease) await writeFile(lease, '', { flag: 'wx', mode: 0o600 });
  let child: import('node:child_process').ChildProcess;
  try {
    child = spawn('/bin/sh', [launcher], {
      cwd: dir,
      env: cleanEnv,
      stdio: 'ignore',
      detached: true,
    });
  } catch (error) {
    if (lease) await unlink(lease);
    throw error;
  }
  const exited = once(child, 'close').then(
    ([code]) => (typeof code === 'number' ? code : null),
    () => null,
  );
  const finished = exited.then(async (code) => {
    await closeServer();
    if (code !== null) diagnostic(`checkpoint=archive-worker-exit shape=${shape} code=${code}`);
    const count = await readFile(argvCount, 'utf8').catch(() => undefined);
    if (count && /^[1-9]\d?\n$/.test(count)) {
      diagnostic(
        'checkpoint=archive-worker-argv shape=' +
          shape +
          ' sha=' +
          tree.sha +
          ' worker=' +
          createHash('sha256').update(worker).digest('hex') +
          ' binary=' +
          binarySha256 +
          ' argv=' +
          argvSha256 +
          ' cwd=700 count=' +
          count.trim(),
      );
    }
    return code;
  });
  let groupReleased = false;
  function signalGroup(signal: 0 | 'SIGTERM' | 'SIGKILL') {
    if (child.pid === undefined || groupReleased) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        groupReleased = true;
        return false;
      }
      throw error;
    }
  }
  const groupClosed = () => until(() => !signalGroup(0), 'archive worker process group released');
  let stopping: Promise<void> | undefined;
  async function stop() {
    if (signalGroup(0)) signalGroup('SIGTERM');
    await closeServer();
    const settle = () =>
      Promise.all([bounded(finished, 'archive worker stopped', 8_000), groupClosed()]);
    try {
      await settle();
    } catch (error) {
      if (!signalGroup(0)) throw error;
      signalGroup('SIGKILL');
      await settle();
    }
    if (lease) await unlink(lease);
    diagnostic(`checkpoint=archive-worker-process-group-released shape=${shape}`);
  }
  function check(exit: number) {
    const result = fixture.verdict();
    assert.ok(result.requests > 0, 'BLOCKED: stock CLI did not reach local Responses');
    assert.ok(
      observed.some(
        (row) => row.request.method === 'initialize' && row.reply?.result?.protocolVersion,
      ) &&
        observed.some(
          (row) =>
            row.request.method === 'tools/list' &&
            names.every((name) => row.reply?.result?.tools?.some((tool) => tool.name === name)),
        ),
      'BLOCKED: genuine MCP initialization and declared inventory',
    );
    const calls = observed.filter((row) => row.request.method === 'tools/call');
    if (shape === 'legacy') {
      assert.ok(
        exit === 0 && result.hostSelected && result.legacyFailure && calls.length === 0,
        'legacy control must reach Code Mode and return the missing-host failure',
      );
    } else {
      assert.ok(
        exit === 0 && fixture.receipts.length === names.length && calls.length === names.length,
        'all three direct MCP calls must have correlated client receipts',
      );
      const read = fixture.receipts[2].wire;
      const args = select(fixture.receipts[1].wire.reply?.result?.content?.[0]?.text);
      assert.ok(
        read.request.params?.arguments &&
          JSON.stringify(read.request.params.arguments) === JSON.stringify(args),
        'read must use the current actual snapshot and chosen node',
      );
      protectedResult(read.reply!, args.snapshotNumber);
    }
    return fixture.receipts;
  }
  return {
    started: true as const,
    finished,
    stop() {
      return (stopping ??= stop());
    },
    async check() {
      const exit = await fixture.checkExit(finished);
      const receipts = check(exit);
      if (catalog)
        diagnostic(
          `checkpoint=archive-model-catalog version=${codexVersion} mode=tools use_responses_lite=false sha256=${catalog.sha256}`,
        );
      if (shape !== 'legacy')
        diagnostic(
          `checkpoint=archive-responses-output shape=${shape} type=function_call_output count=${receipts.length} search=${fixture.verdict().searchReceipts}`,
        );
      diagnostic(
        shape === 'legacy'
          ? 'checkpoint=archived-cli-hostless-rejection'
          : `checkpoint=archived-cli-three-correlated-receipts shape=${shape}`,
      );
      return receipts;
    },
  };
}

export declare const nativeInputs: typeof fixtures;
export declare const startArchiveWorker: typeof execute;
export declare const archiveResponses: typeof responses;
module.exports = {
  nativeInputs: fixtures,
  startArchiveWorker: execute,
  archiveResponses: responses,
};
