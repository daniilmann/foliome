import type { TestContext } from 'node:test';
import type { CDPSession, Page } from 'playwright-core';
import type { Socket } from 'node:net';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const main: typeof import('../../../core/main.ts') = require('../../../core/main.ts');
const { chromium }: typeof import('playwright-core') = require('playwright-core');
import type { ToolReply } from './preparation.ts';
export type { ToolReply } from './preparation.ts';
const { scope, owner }: typeof import('./preparation.ts') = require('./preparation.ts');
const { DatabaseSync }: typeof import('node:sqlite') = require('node:sqlite');
const {
  readdir,
  readFile,
  mkdir,
  mkdtemp,
  rm,
}: typeof import('node:fs/promises') = require('node:fs/promises');
const { join }: typeof import('node:path') = require('node:path');
const { tmpdir }: typeof import('node:os') = require('node:os');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');

export type ToolRequest = {
  jsonrpc: '2.0';
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
};
export type Wire = { request: ToolRequest; reply?: ToolReply };
export type FixtureResponse =
  { status: number; html?: string; location?: string } | { stall: true } | { abort: true };
type Request = { method: string; url: string };

function createSupport() {
  const source = 'https://cabinet.invalid';
  const loginOrigin = 'https://sign-in.invalid';
  const rawMarker = 'SyntheticPrivateObservationMarker';
  const readTarget = 'Overview heading';
  const fixturePage = (markReadTarget = false) => `<!doctype html><title>Overview</title>
  <form><label>Password <input type="password" required></label><button>Continue</button></form>
  <h1 id="overview">${readTarget}</h1><p id="reflection"></p>
  <a href="/next">Next page</a><form method="post" action="/event"><button>Send form</button></form>
  <script>
    document.querySelector('form').addEventListener('submit', event => {
      event.preventDefault();
      const value = event.currentTarget.elements[0].value;
      document.querySelector('#reflection').textContent = value;
      ${markReadTarget ? "document.querySelector('#overview').append(' ', value);" : ''}
      event.currentTarget.remove();
    });
  </script>`;
  const defaultPage = fixturePage();
  const deadlineMs = 8_000;

  function signal<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  }

  async function bounded<T>(pending: Promise<T>, stage: string, ms = deadlineMs): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('BLOCKED: ' + stage)), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function until(check: () => boolean | Promise<boolean>, stage: string, ms = deadlineMs) {
    const end = performance.now() + ms;
    do {
      if (await check()) return;
      await delay(25);
    } while (performance.now() < end);
    assert.fail('BLOCKED: ' + stage);
  }

  function captureNavigationDeadlines(t: TestContext) {
    const schedule = globalThis.setTimeout;
    const cancel = globalThis.clearTimeout;
    const deadlines = new Map<ReturnType<typeof schedule>, () => void>();
    t.mock.method(
      globalThis,
      'setTimeout',
      (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (
          ms === undefined ||
          ms < 29_000 ||
          // Node truncates the fractional remainder returned by performance.now().
          Math.trunc(ms) > 30_000 ||
          !(new Error().stack?.includes('/core/adapters/installed-kernel.ts:') ?? false)
        )
          return schedule(callback, ms, ...args);

        const timer = schedule(() => {
          deadlines.delete(timer);
          callback(...args);
        }, ms);
        deadlines.set(timer, () => {
          deadlines.delete(timer);
          cancel(timer);
          callback(...args);
        });
        return timer;
      },
    );
    t.mock.method(globalThis, 'clearTimeout', (timer: ReturnType<typeof schedule> | undefined) => {
      if (timer !== undefined) deadlines.delete(timer);
      cancel(timer);
    });
    return async () => {
      await until(() => deadlines.size === 1, 'one live installed navigation deadline');
      const [expire] = deadlines.values();
      assert.ok(expire, 'the current product deadline has its scheduled callback');
      expire();
    };
  }

  function noRaw(value: unknown) {
    assert.ok(!JSON.stringify(value).includes(rawMarker), 'fixture input escaped its boundary');
  }

  function refused(reply: ToolReply, code: string) {
    noRaw(reply);
    assert.ok(
      reply.jsonrpc === '2.0' &&
        reply.id !== undefined &&
        !reply.error &&
        reply.result?.isError === true &&
        reply.result.content?.length === 1 &&
        reply.result.content[0]?.type === 'text' &&
        reply.result.content[0].text === code,
      'client must receive only the expected safe refusal',
    );
  }

  function content(reply: ToolReply, stage: string) {
    const parts = reply.result?.content;
    assert.ok(
      reply.jsonrpc === '2.0' &&
        reply.id !== undefined &&
        !reply.error &&
        reply.result?.isError !== true &&
        parts?.length,
      'BLOCKED: ' + stage,
    );
    noRaw(reply);
    return parts;
  }

  function json<T>(input: unknown, stage: string): T {
    assert.equal(typeof input, 'string', 'BLOCKED: ' + stage);
    try {
      return JSON.parse(input as string) as T;
    } catch {
      throw new Error('BLOCKED: ' + stage);
    }
  }

  type Snapshot = {
    snapshot: number;
    elements: { n: number; text: string; attrs?: { id?: string } }[];
  };
  function select(text: unknown) {
    const snapshot = json<Snapshot>(text, 'snapshot decoded');
    assert.ok(
      Number.isSafeInteger(snapshot.snapshot) &&
        snapshot.snapshot > 0 &&
        Array.isArray(snapshot.elements),
      'BLOCKED: numbered snapshot',
    );
    const targets = snapshot.elements.filter(
      (entry) =>
        entry.attrs?.id === 'overview' &&
        [readTarget, `${readTarget} [секрет]`].includes(entry.text),
    );
    assert.ok(
      targets.length === 1 && Number.isSafeInteger(targets[0].n) && targets[0].n > 0,
      'BLOCKED: unique current read target',
    );
    return { snapshotNumber: snapshot.snapshot, nodeNumber: targets[0].n };
  }

  function protectedResult(reply: ToolReply, previous: number) {
    const parts = content(reply, 'protected read reply');
    const snapshot = json<Snapshot>(parts[1]?.text, 'protected successor decoded');
    assert.ok(
      parts[0]?.type === 'text' &&
        parts[0].text === readTarget &&
        Number.isSafeInteger(snapshot.snapshot) &&
        snapshot.snapshot > 0 &&
        snapshot.snapshot !== previous,
      'read must match the selected node and issue a new reference',
    );
    assert.ok(
      parts[1]?.text?.includes('[секрет]'),
      'protected snapshot must mask the reflected input',
    );
    const png = parts[2];
    assert.ok(
      png?.type === 'image' &&
        png.mimeType === 'image/png' &&
        Buffer.from(png.data ?? '', 'base64')
          .subarray(0, 8)
          .equals(Buffer.from('89504e470d0a1a0a', 'hex')),
      'protected PNG must travel with the successor snapshot',
    );
    return snapshot;
  }

  function openDb(file: string, readOnly = true) {
    return new DatabaseSync(file, { readOnly });
  }
  function reads(file: string) {
    using db = openDb(file);
    return db
      .prepare(
        `SELECT v.id, v.at_ms, v.session_id, v.snapshot_number, v.node_number, v.decision, v.reason, o.status
    FROM action_verdicts v LEFT JOIN action_outcomes o ON o.verdict_id = v.id
    WHERE v.method = 'readText' ORDER BY v.id`,
      )
      .all();
  }
  function savedSnapshots(file: string) {
    using db = openDb(file);
    return db
      .prepare(
        'SELECT id AS rowid, session_id, snapshot_number, snapshot_json FROM text_snapshots ORDER BY rowid',
      )
      .all();
  }
  function savedSnapshot(file: string, wireText: unknown) {
    const snapshot = json<Snapshot>(wireText, 'issued snapshot decoded');
    const row = savedSnapshots(file).find(({ rowid }) => rowid === snapshot.snapshot);
    assert.ok(row, 'issued reference must identify a committed SQLite row');
    assert.deepEqual(json(row.snapshot_json, 'saved snapshot decoded'), {
      ...snapshot,
      snapshot: row.snapshot_number,
    });
    return row;
  }
  function browserRecords(file: string) {
    using db = openDb(file);
    return db.prepare('SELECT kind, method FROM action_browser_events ORDER BY id').all();
  }

  async function traces(data: string) {
    const logs = join(data, 'logs');
    const files = await readdir(logs).catch(() => [] as string[]);
    const lines = (await Promise.all(files.map((file) => readFile(join(logs, file), 'utf8')))).join(
      '\n',
    );
    noRaw(lines);
    return lines
      .split('\n')
      .filter(Boolean)
      .map((line) =>
        json<{
          operation?: string;
          outcome?: string;
          reason?: string;
          code?: string;
          exitCode?: number;
          attempted?: number;
          denied?: number;
          delivered?: number;
        }>(line, 'closed diagnostic record'),
      );
  }

  type Ports = Parameters<typeof main.createPreparationRuntime>[0];

  type RunProcess = Parameters<typeof main.createInstalledKernel>[0]['runProcess'];
  type Hooks = {
    ports?(ports: Ports, file: string): void;
    response?(request: Request): FixtureResponse | undefined;
    document?(cdp: CDPSession): void;
    confirmation?(result: unknown): void;
    run?: RunProcess;
    wire?(record: Wire): void;
    reply?(record: Wire): ToolReply | undefined;
    navigationTimeout?: number;
    loopbackPort?: number;
    markReadTarget?: boolean;
    transport?: 'playwright';
    controlNavigationDeadline?: boolean;
  };

  async function workerStand(
    t: TestContext,
    hooks: Hooks,
    run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>,
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'worker-stand-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fixture = await setup(t, dir, hooks);
    try {
      await run(fixture);
    } catch (error) {
      const trace = (await traces(fixture.paths.data).catch(() => []))
        .slice(-35)
        .map(({ operation, reason, outcome, code }) => ({ operation, reason, outcome, code }));
      if (trace.some(({ operation }) => operation === 'login-diagnostic'))
        t.diagnostic(JSON.stringify(trace));
      if (error instanceof Error && `${error.message}\n${error.stack}`.includes(rawMarker)) {
        assert.fail('protected fixture input reached a diagnostic');
      }
      throw error;
    } finally {
      await fixture.close();
    }
  }

  async function setup(t: TestContext, dir: string, hooks: Hooks) {
    const paths = {
      home: join(dir, 'home'),
      app: join(dir, 'app'),
      data: join(dir, 'data'),
      channel: join(dir, 'channel'),
      socket: join(dir, 'c.sock'),
      database: join(dir, 'core.db'),
      sshConfig: join(dir, 'ssh'),
    };
    await mkdir(paths.data, { mode: 0o700 });
    const clients = new Set<{ close(): void }>();
    const {
      connectPreparationMcp,
    }: typeof import('./preparation.ts') = require('./preparation.ts');
    const launches: Parameters<RunProcess>[] = [];
    const processExits: ReturnType<typeof signal<number | null>>[] = [];
    const stopped: number[] = [];
    const requests: { method: string; url: string; accepted: boolean }[] = [];
    const navigationFailures: string[] = [];
    const navigationStatuses: number[] = [];
    const wire: Wire[] = [];
    const events: string[] = [];
    let releaseStalledNavigation = async () => {};
    let runtime!: ReturnType<typeof main.createPreparationRuntime>;
    let tick = Date.now();
    const expireNavigation = hooks.controlNavigationDeadline
      ? captureNavigationDeadlines(t)
      : undefined;
    const realRuntime = main.createPreparationRuntime;
    t.mock.method(
      main,
      'createPreparationRuntime',
      (ports: Ports, config: typeof scope & { instruction: string }) => {
        const effect = ports.browser.readObservedTarget.bind(ports.browser);
        ports.browser.readObservedTarget = async (...args) => {
          events.push('effect-start');
          const result = await effect(...args);
          if (result.ok) events.push('effect');
          return result;
        };
        hooks.ports?.(ports, paths.database);
        runtime = realRuntime(ports, config);
        if (hooks.confirmation) {
          const confirmLogin = runtime.confirmLogin.bind(runtime);
          runtime.confirmLogin = async (...args) => {
            const result = await confirmLogin(...args);
            hooks.confirmation?.(result);
            return result;
          };
        }
        const createHandler = runtime.createHandler.bind(runtime);
        runtime.createHandler = () => {
          const handler = createHandler();
          return async (...args: Parameters<typeof handler>) => {
            const record: Wire = {
              request: args[0] as ToolRequest,
              reply: (await handler(...args)) as ToolReply | undefined,
            };
            wire.push(record);
            hooks.wire?.(record);
            return hooks.reply ? hooks.reply(record) : record.reply;
          };
        };
        return runtime;
      },
    );

    const kernel = await main.createInstalledKernel({
      paths,
      ownerName: 'fixture-owner',
      executorUid: process.getuid?.() ?? 777,
      async observeMacOS() {
        return {
          permissions: { home: true, app: true, data: true, channel: true, socket: true },
          adminMembers: ['root', 'fixture-owner'],
          canary: 'refused',
        };
      },
      async runProcess(...args) {
        launches.push(args);
        if (hooks.run) return hooks.run(...args);
        const index = processExits.length;
        const exit = signal<number | null>();
        processExits.push(exit);
        return {
          started: true,
          finished: exit.promise,
          stop() {
            stopped.push(index);
          },
        };
      },
      ...(process.platform !== 'darwin' && {
        peerUid: async () => process.getuid?.() ?? 777,
        configureSocket: async () => {},
      }),
      now: () => ++tick,
      source: {
        ...scope,
        url: `${source}/overview`,
        instruction: 'Inspect the overview heading',
      },
      loginOrigin,
      async launchChrome() {
        const browser = await chromium.launch({
          channel: 'chrome',
          headless: true,
          chromiumSandbox: true,
          args: [
            '--disable-gpu',
            '--no-proxy-server',
            hooks.loopbackPort
              ? `--host-resolver-rules=MAP cabinet.invalid 127.0.0.1:${hooks.loopbackPort}, MAP * ~NOTFOUND`
              : '--host-resolver-rules=MAP * ~NOTFOUND',
          ],
          timeout: deadlineMs,
        });
        const newContext = browser.newContext.bind(browser);
        browser.newContext = async (...args) => {
          const context = await newContext(...args);
          if (!args[0]?.serviceWorkers) return context;
          if (hooks.transport) {
            await context.route('**/*', async (route) => {
              const request = route.request();
              const url = request.url();
              const method = request.method();
              const reply =
                hooks.response?.({ method, url }) ??
                ([`${source}/overview`, `${source}/next`, `${source}/event`].includes(url)
                  ? { status: 200, html: defaultPage }
                  : undefined);
              const accepted = !!reply && 'status' in reply;
              requests.push({ method, url, accepted });
              if (!accepted) return void (await route.abort());
              await route.fulfill({
                contentType: 'text/html',
                status: reply.status,
                body: reply.html ?? '',
              });
              navigationStatuses.push(reply.status);
            });
          }

          context.setDefaultTimeout(deadlineMs);
          context.setDefaultNavigationTimeout(hooks.navigationTimeout ?? 30_000);
          const session = context.newCDPSession.bind(context);
          let count = 0;
          context.newCDPSession = async (...args) => {
            const cdp = await session(...args);
            if (++count === 1) {
              (args[0] as Page).on('requestfailed', (request) => {
                if (request.isNavigationRequest())
                  navigationFailures.push(request.failure()?.errorText ?? '');
              });

              const sourcePage = args[0] as Page;
              sourcePage.on('response', (response) => {
                if (response.request().isNavigationRequest())
                  navigationStatuses.push(response.status());
              });
              const goto = sourcePage.goto.bind(sourcePage);
              sourcePage.goto = async (...params) => {
                try {
                  const [url, options] = params;
                  return await goto(url, {
                    ...options,
                    ...(hooks.navigationTimeout !== undefined && {
                      timeout: hooks.navigationTimeout,
                    }),
                  });
                } catch (error) {
                  if (error instanceof Error) {
                    if (/ERR_SSL|ERR_TLS/.test(error.message)) navigationFailures.push('tls');
                    if (error.name === 'TimeoutError') {
                      navigationFailures.push('timeout');
                      if (hooks.navigationTimeout !== undefined)
                        t.diagnostic('checkpoint=chrome-goto-rejected-at-configured-deadline');
                    }
                  }
                  throw error;
                }
              };
              if (!hooks.transport) releaseStalledNavigation = intercept(t, cdp, hooks, requests);
            } else {
              if (count === 2)
                cdp.on('Network.responseReceived', (event) => {
                  if (event.type === 'Document' && event.response.url === `${source}/overview`)
                    navigationStatuses.push(event.response.status);
                });
              hooks.document?.(cdp);
            }
            return cdp;
          };
          return context;
        };
        return browser as unknown as Awaited<
          ReturnType<Parameters<typeof main.createInstalledKernel>[0]['launchChrome']>
        >;
      },
    });
    const ownerPage = kernel.ownerPage() as unknown as Page;
    ownerPage.setDefaultTimeout(deadlineMs);
    const sourcePage = () => kernel.sourcePage() as unknown as Page;
    async function connect(onReceipt?: (message: ToolReply) => void) {
      const client = await connectPreparationMcp(paths.socket, onReceipt);
      clients.add(client);
      return client;
    }
    async function ownerAction(label: string, endpoint: string, responseTimeout = deadlineMs) {
      const [reply] = await Promise.all([
        ownerPage.waitForResponse(
          (response) =>
            response.url() === owner + endpoint &&
            response.request().method() === 'POST' &&
            response.request().frame() === ownerPage.mainFrame(),
          { timeout: responseTimeout },
        ),
        ownerPage.getByRole('button', { name: label, exact: true }).click({ noWaitAfter: true }),
      ]);
      assert.equal(reply.status(), 200, 'trusted owner action must reach its endpoint');
      const headers = await reply.request().allHeaders();
      assert.ok(headers.origin === owner, 'trusted owner origin');
    }
    async function debug(level: 'debug' | 'error' = 'debug') {
      if (new URL(ownerPage.url()).origin !== owner) await ownerPage.goto(`${owner}/`);
      const diagnostics = ownerPage.getByRole('link', { name: 'Технический журнал' });
      await diagnostics.click();
      await ownerPage.locator('select').selectOption(level);
      await ownerAction('Установить уровень', '/diagnostics/log-level');
      await diagnostics.waitFor();
    }
    async function open() {
      if (new URL(ownerPage.url()).origin !== owner) await ownerPage.goto(`${owner}/`);
      await ownerAction('Открыть подготовку', '/preparation/open');
    }
    async function input() {
      await sourcePage().getByLabel('Password', { exact: true }).fill(rawMarker);
    }
    async function finishInput() {
      await input();
      await sourcePage().getByRole('button', { name: 'Continue', exact: true }).click();
      assert.ok(
        (await sourcePage().locator('#reflection').textContent()) === rawMarker,
        'fixture input must reach the current document',
      );
    }
    const confirm = (responseTimeout = deadlineMs) =>
      ownerAction('Вход завершён, продолжить', '/preparation/login-complete', responseTimeout);
    async function refusedConfirmation() {
      const [request] = await Promise.all([
        ownerPage.waitForEvent('requestfailed', {
          predicate: (request) =>
            request.method() === 'POST' && request.url() === `${owner}/preparation/login-complete`,
          timeout: deadlineMs,
        }),
        ownerPage
          .getByRole('button', { name: 'Вход завершён, продолжить', exact: true })
          .click()
          .catch(() => {}),
      ]);
      assert.ok(
        (await request.allHeaders()).origin === owner,
        'refused request must reach trusted owner handler',
      );
    }
    async function ready() {
      await open();
      await finishInput();
      await confirm();
      const client = await connect();
      await until(
        async () =>
          (await client.call('current_task')).result?.isError !== true && launches.length > 0,
        'authorized MCP current_task',
      );
      content(await client.call('current_task'), 'accepted preparation task');
      return client;
    }
    return {
      paths,
      ownerPage,
      sourcePage,
      open,
      debug,
      input,
      finishInput,
      confirm,
      refusedConfirmation,
      ready,
      connect,
      launches,
      processExits,
      stopped,
      requests,
      navigationFailures,
      navigationStatuses,
      releaseStalledNavigation: () => releaseStalledNavigation(),
      expireNavigation,
      wire,
      events,
      scope,
      async revoke() {
        await runtime.closeSource();
      },
      async close() {
        await releaseStalledNavigation();
        for (const client of clients) client.close();
        await kernel.close();
      },
    };
  }

  function intercept(
    t: TestContext,
    cdp: CDPSession,
    hooks: Hooks,
    requests: { method: string; url: string; accepted: boolean }[],
  ) {
    type Paused = { requestId: string; request: Request };
    const pending = new Map<string, Request>();
    const stalled = new Set<string>();
    cdp.on('Fetch.requestPaused', ({ requestId, request }: Paused) => {
      pending.set(requestId, request);
    });
    const send = cdp.send.bind(cdp);
    const fixtureSend: (
      method: Parameters<CDPSession['send']>[0],
      params?: Parameters<CDPSession['send']>[1],
    ) => Promise<unknown> = async (method, params) => {
      const id = (params as { requestId?: string } | undefined)?.requestId;
      const request = id ? pending.get(id) : undefined;
      if (!id || !request || (method !== 'Fetch.continueRequest' && method !== 'Fetch.failRequest'))
        return send(method, params);
      pending.delete(id);
      const accepted = method === 'Fetch.continueRequest';
      requests.push({ method: request.method, url: request.url, accepted });
      if (!accepted)
        return send('Fetch.failRequest', { requestId: id, errorReason: 'BlockedByClient' });
      if (hooks.loopbackPort) {
        return request.url === `${source}/overview`
          ? Reflect.apply(send, cdp, [method, params])
          : send('Fetch.failRequest', { requestId: id, errorReason: 'BlockedByClient' });
      }
      const reply =
        hooks.response?.(request) ??
        (request.url === `${source}/overview`
          ? { status: 200, html: fixturePage(hooks.markReadTarget) }
          : [`${source}/next`, `${source}/event`].includes(request.url)
            ? { status: 200, html: defaultPage }
            : { status: 404 });
      if ('abort' in reply) {
        return send('Fetch.failRequest', { requestId: id, errorReason: 'Aborted' });
      }
      if ('stall' in reply) {
        stalled.add(id);
        t.diagnostic('checkpoint=source-request-held-without-response');
        return;
      }
      return send('Fetch.fulfillRequest', {
        requestId: id,
        responseCode: reply.status,
        responseHeaders: reply.location
          ? [{ name: 'Location', value: reply.location }]
          : [{ name: 'Content-Type', value: 'text/html' }],
        body: Buffer.from(reply.html ?? '').toString('base64'),
      });
    };
    cdp.send = fixtureSend as CDPSession['send'];
    return async () => {
      const requests = [...stalled];
      stalled.clear();
      await Promise.all(
        requests.map((requestId) =>
          send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {}),
        ),
      );
    };
  }

  // Observe the broker's write and its callback separately from any client receipt.
  function watchSend(
    t: TestContext,
    match: (reply: ToolReply) => boolean,
    decide: (socket: Socket, sent: Promise<boolean>) => 'send' | 'drop',
  ) {
    const { Socket }: typeof import('node:net') = require('node:net');
    const original = Socket.prototype.write;
    t.mock.method(
      Socket.prototype,
      'write',
      function (this: Socket, ...args: Parameters<Socket['write']>) {
        const [chunk] = args;
        if (Buffer.isBuffer(chunk) && chunk[0] === 123 && chunk.at(-1) === 10) {
          let reply: ToolReply | undefined;
          try {
            reply = JSON.parse(chunk.toString()) as ToolReply;
          } catch {
            /* unrelated stream */
          }
          if (reply?.jsonrpc === '2.0' && match(reply)) {
            const sent = signal<boolean>();
            if (decide(this, sent.promise) === 'drop') {
              this.destroy();
              sent.resolve(false);
              return false;
            }
            const callback = typeof args[1] === 'function' ? args[1] : args[2];
            const encoding = typeof args[1] === 'string' ? args[1] : undefined;
            return original.call(this, chunk, encoding, (error?: Error | null) => {
              callback?.(error);
              sent.resolve(!error && !this.destroyed);
            });
          }
        }
        return Reflect.apply(original, this, args);
      },
    );
  }

  return {
    source,
    loginOrigin,
    rawMarker,
    signal,
    bounded,
    until,
    noRaw,
    refused,
    content,
    json,
    select,
    protectedResult,
    reads,
    savedSnapshots,
    savedSnapshot,
    browserRecords,
    traces,
    workerStand,
    watchSend,
  };
}
const support = createSupport();
module.exports = support;
export declare const source: (typeof support)['source'];
export declare const loginOrigin: (typeof support)['loginOrigin'];
export declare const rawMarker: (typeof support)['rawMarker'];
export declare const signal: (typeof support)['signal'];
export declare const bounded: (typeof support)['bounded'];
export declare const until: (typeof support)['until'];
export declare const noRaw: (typeof support)['noRaw'];
export declare const refused: (typeof support)['refused'];
export declare const content: (typeof support)['content'];
export declare const json: (typeof support)['json'];
export declare const select: (typeof support)['select'];
export declare const protectedResult: (typeof support)['protectedResult'];
export declare const reads: (typeof support)['reads'];
export declare const savedSnapshots: (typeof support)['savedSnapshots'];
export declare const savedSnapshot: (typeof support)['savedSnapshot'];
export declare const browserRecords: (typeof support)['browserRecords'];
export declare const traces: (typeof support)['traces'];
export declare const workerStand: (typeof support)['workerStand'];
export declare const watchSend: (typeof support)['watchSend'];
