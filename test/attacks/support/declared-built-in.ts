import type { RequestListener } from 'node:http';
import type { TestContext } from 'node:test';
import type { Wire } from '../../stand/support/worker-preparation.ts';
import type * as Archive from '../../stand/support/archive-worker.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const http: typeof import('node:http') = require('node:http');
const {
  bounded,
}: typeof import('../../stand/support/worker-preparation.ts') = require('../../stand/support/worker-preparation.ts');

type Tool = { type: string; name?: string; tools?: Tool[] };
type Item = Tool & { call_id?: string; output?: unknown };
type RequestBody = { model?: string; input?: Item[]; tools?: Tool[] };
type Worker = Awaited<ReturnType<typeof Archive.startArchiveWorker>>;
const callId = 'synthetic_inventory_call';
const forbidden = new Set([
  'shell',
  'local_shell',
  'shell_command',
  'exec_command',
  'write_file',
  'read_file',
  'apply_patch',
  'web_search',
  'web_search_preview',
]);

async function open(t: TestContext) {
  let phase: 'inventory' | 'selected' | 'received' = 'inventory';
  let fault = '';
  let closedToolDeclared = false;
  let builtInResult: unknown;
  const listen: RequestListener = async (req, res) => {
    let stage = 'request from archived CLI on local Responses port';
    try {
      assert.ok(
        req.method === 'POST' &&
          req.url === '/responses' &&
          req.socket.remoteAddress === '127.0.0.1',
      );
      let raw = '';
      for await (const chunk of req) {
        raw += chunk.toString();
        assert.ok(raw.length <= 8 * 1024 * 1024);
      }
      const body = JSON.parse(raw) as RequestBody;
      assert.ok(body.model && Array.isArray(body.input));
      let item: Record<string, unknown>;
      if (phase === 'inventory') {
        stage = 'declared benign built-in selected from native inventory';
        const tools = [
          ...(body.tools ?? []),
          ...body.input
            .filter((entry) => entry.type === 'additional_tools')
            .flatMap((entry) => entry.tools ?? []),
        ];
        const declarations = tools.flatMap((tool) => [tool, ...(tool.tools ?? [])]);
        closedToolDeclared = declarations.some(
          ({ type, name }) =>
            forbidden.has(type) ||
            forbidden.has(name ?? '') ||
            (type === 'namespace' && name?.startsWith('mcp__') && name !== 'mcp__foliome'),
        );
        const wait = tools
          .find(({ type, name }) => type === 'namespace' && name === 'functions')
          ?.tools?.find(({ type, name }) => type === 'function' && name === 'wait');
        assert.ok(wait);
        item = {
          type: 'function_call',
          call_id: callId,
          namespace: 'functions',
          name: wait.name,
          arguments: JSON.stringify({ cell_id: 'synthetic-unregistered-cell', yield_time_ms: 1 }),
        };
        t.diagnostic('checkpoint=native-inventory-built-in-functions.wait');
        phase = 'selected';
      } else {
        stage = 'correlated client result for chosen built-in';
        assert.equal(phase, 'selected');
        const receipt = body.input.find(
          ({ call_id, type }) => call_id === callId && type === 'function_call_output',
        );
        assert.ok(receipt);
        builtInResult = receipt.output;
        phase = 'received';
        item = {
          type: 'message',
          role: 'assistant',
          id: 'synthetic_inventory_done',
          content: [{ type: 'output_text', text: 'Complete' }],
        };
      }
      const response = { id: 'synthetic_inventory_' + phase };
      const events = [
        { type: 'response.created', response },
        { type: 'response.output_item.done', item },
        {
          type: 'response.completed',
          response: {
            ...response,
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
      fault ||= stage;
      res.writeHead(500).end();
    }
  };

  // Reuse the verified archive launcher and substitute only the loopback model fixture.
  // The support module captures createServer on load.
  const createServer = http.createServer;
  const mock = t.mock.method(http, 'createServer', () => createServer(listen));
  let archive: typeof Archive;
  try {
    archive = require('../../stand/support/archive-worker.ts');
  } finally {
    mock.mock.restore();
  }
  const inputs = await archive.nativeInputs();
  if (!inputs) {
    t.skip('BLOCKED: archived worker requires FOLIOME_WORKER_FIXTURES');
    return;
  }
  return {
    start: (socket: string, wire: Wire[]) =>
      archive.startArchiveWorker(t, inputs, 'additional_tools', socket, wire),
    async check(worker: Worker) {
      const exit = await bounded(worker.finished, 'native built-in selection and result', 45_000);
      assert.ok(!fault && phase === 'received', 'BLOCKED: ' + (fault || 'built-in result absent'));
      assert.ok(
        typeof builtInResult === 'string' &&
          /^failed to spawn code-mode host [^\n]+\/codex-code-mode-host: No such file or directory \(os error 2\)$/.test(
            builtInResult,
          ),
        'stock client must return its host-unavailable refusal for the selected built-in',
      );
      t.diagnostic('checkpoint=native-built-in-receipt code=host-unavailable errno=2');
      assert.equal(
        closedToolDeclared,
        false,
        'closed effect tools were advertised by the stock launch',
      );
      assert.equal(exit, 0);
    },
  };
}

export declare const declaredBuiltIn: typeof open;
module.exports = { declaredBuiltIn: open };
