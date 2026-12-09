import type { Trace } from './preparation-trace.ts';
import type { PreparationFailure } from './preparation-failure.ts';
import type { Socket } from 'node:net';
import type { createPreparationRuntime } from '../main.ts';
import type { prepareDomCollector } from './browser/collect-dom.ts';
import type { attachOwnerWindow } from './ui/owner-window.ts';

const { connectInstalledOwnerUpdates } =
  require('./update/install.ts') as typeof import('./update/install.ts');
const { randomUUID } = require('node:crypto') as typeof import('node:crypto');
const { mkdir } = require('node:fs/promises') as typeof import('node:fs/promises');
const os = require('node:os') as typeof import('node:os');
const path = require('node:path') as typeof import('node:path');
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
const { createActionProtocol } =
  require('./store/action-protocol.ts') as typeof import('./store/action-protocol.ts');
const { toolTraceRefusals } =
  require('./preparation-trace.ts') as typeof import('./preparation-trace.ts');
const { createTechnicalLog } = require('./technical-log.ts') as typeof import('./technical-log.ts');
const { createTextSnapshotStore } =
  require('./store/text-snapshot-store.ts') as typeof import('./store/text-snapshot-store.ts');
const { createAdmittedChannel } =
  require('./channel/admission.ts') as typeof import('./channel/admission.ts');
const { startExecutor } = require('./executor/start.ts') as typeof import('./executor/start.ts');
const { prepareDomCollector: prepare } =
  require('./browser/collect-dom.ts') as typeof import('./browser/collect-dom.ts');
const { protectSourceNetwork } =
  require('./browser/source-network.ts') as typeof import('./browser/source-network.ts');
const { allowsSourceDocument, httpsRequestOrigin, parseLoginOrigin } =
  require('./browser/source-origin.ts') as typeof import('./browser/source-origin.ts');
const { attachOwnerWindow: attach } =
  require('./ui/owner-window.ts') as typeof import('./ui/owner-window.ts');
const { openSystemSocket, createSocketConfiguration } =
  require('./system/darwin.ts') as typeof import('./system/darwin.ts');

type Collector = Awaited<ReturnType<typeof prepareDomCollector>>;
const { captureViewportPng } =
  require('./browser/capture-snapshot.ts') as typeof import('./browser/capture-snapshot.ts');
type Cdp = Parameters<typeof prepareDomCollector>[0];
type OwnerContext = Parameters<typeof attachOwnerWindow>[0]['context'];
type OwnerPage = Parameters<typeof attachOwnerWindow>[0]['page'];
type Page = OwnerPage & {
  close(): Promise<void>;
  on(event: 'close', listener: () => void): unknown;
  goto(url: string, options?: { timeout: number }): Promise<unknown>;
};
type Context = OwnerContext & {
  newPage(): Promise<Page>;
  newCDPSession(page: Page): Promise<Cdp & Parameters<typeof protectSourceNetwork>[0]>;
  close(): Promise<void>;
};
type Chrome = {
  newContext(options?: { serviceWorkers: 'block' }): Promise<Context>;
  close(): Promise<void>;
  isConnected(): boolean;
};
type Paths = {
  home: string;
  app: string;
  data: string;
  channel: string;
  socket: string;
  database: string;
  sshConfig: string;
};
type Observation = {
  permissions: Record<'home' | 'app' | 'data' | 'channel' | 'socket', boolean>;
  adminMembers: string[];
  canary: string;
};
type Options = {
  paths: Paths;
  ownerName: string;
  executorUid: number;
  observeMacOS(paths: Paths): Promise<Observation>;
  runProcess: Parameters<typeof startExecutor>[0]['run'];
  launchChrome(): Promise<Chrome>;
  settleChromeLaunch?(): Promise<void>;
  now?(): number;
  supervisedRelease?: boolean;
  peerUid?: (socket: Socket) => Promise<number>;
  configureSocket?: (file: string) => Promise<void>;
  loginOrigin?: string;
  source: {
    url: string;
    sessionId: string;
    sourceId: string;
    accessId: string;
    instruction: string;
  };
};

function elapsed(startedAt: number) {
  return { elapsedMs: Math.floor(performance.now() - startedAt) };
}

const navigationDeadlineMs = 5000;
const tlsFailures = new Set([
  'net::ERR_SSL_PROTOCOL_ERROR',
  'net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH',
  'net::ERR_SSL_CLIENT_AUTH_CERT_NEEDED',
  'net::ERR_CERT_COMMON_NAME_INVALID',
  'net::ERR_CERT_DATE_INVALID',
  'net::ERR_CERT_AUTHORITY_INVALID',
  'net::ERR_CERT_REVOKED',
  'net::ERR_CERT_INVALID',
]);

type ToolOperation = keyof typeof toolTraceRefusals;
type McpReply = {
  error?: { code?: unknown };
  result?: { content?: unknown; tools?: unknown; isError?: boolean };
};
const contentLengths = { current_task: 1, snapshot: 2, readText: 3 } as const;

function isToolText(part: unknown): part is { type: 'text'; text: string } {
  return (
    !!part &&
    typeof part === 'object' &&
    'type' in part &&
    part.type === 'text' &&
    'text' in part &&
    typeof part.text === 'string'
  );
}

function completeToolContent(operation: ToolOperation, content: readonly unknown[] | undefined) {
  if (content?.length !== contentLengths[operation] || !isToolText(content[0])) return false;
  if (operation === 'current_task') return true;
  const image = content.at(-1);
  return (
    (operation !== 'readText' || isToolText(content[1])) &&
    (isToolText(image) ||
      (!!image &&
        typeof image === 'object' &&
        'type' in image &&
        image.type === 'image' &&
        'mimeType' in image &&
        image.mimeType === 'image/png' &&
        'data' in image &&
        typeof image.data === 'string' &&
        image.data.length > 0))
  );
}

function rpcRefusal(response: McpReply | undefined) {
  switch (response?.error?.code) {
    case -32601:
      return 'method-not-found';
    case -32602:
      return 'invalid-params';
    case -32002:
      return 'not-initialized';
    default:
      return undefined;
  }
}

function newReadProgress() {
  return { attempted: 0, denied: 0, pendingWrites: 0, sent: false, writeUnobserved: false };
}

async function createInstalled(options: Options) {
  const url = new URL(options.source.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('source-url');
  const loginOrigin = parseLoginOrigin(options.loginOrigin, url.origin);
  for (const value of Object.values(options.paths)) {
    if (!path.isAbsolute(value) || path.normalize(value) !== value || value.includes('\0'))
      throw new Error('boundary-config');
  }
  await mkdir(path.dirname(options.paths.database), { recursive: true, mode: 0o700 });
  await mkdir(path.dirname(options.paths.socket), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(options.paths.database);
  const now = options.now ?? Date.now;
  const retentionCadence = 24 * 60 * 60 * 1000;
  let retentionTimer: ReturnType<typeof setInterval> | undefined;
  let ownerBrowser: Chrome | undefined, sourceBrowser: Chrome | undefined;
  let ownerContext: Context | undefined, sourceContext: Context | undefined;
  let owner: Page | undefined,
    sourcePage: Page | undefined,
    collector: Collector | undefined,
    cdp: Cdp | undefined;
  let runtime: ReturnType<typeof createPreparationRuntime> | undefined;
  let window: Awaited<ReturnType<typeof attachOwnerWindow>> | undefined;
  let running = false,
    closed = false,
    generation = 0;
  let finishLogin: Collector['finishLoginObservation'] | undefined;
  let preparationBusy = false;
  let releaseHandoff = false;
  let releasingSha: string | undefined;
  let workers = 0;
  let updates: ReturnType<typeof connectInstalledOwnerUpdates> | undefined;
  let worker: { stop(): void | Promise<void> } | undefined;
  let channelClose: (() => Promise<void>) | undefined;
  let closePromise: Promise<void> | undefined;
  let closingSource: Promise<void> | undefined;
  let protocol: ReturnType<typeof createActionProtocol> | undefined;
  let firstSession = true;
  let startupLogUnavailable = false;
  const log = createTechnicalLog({
    directory: path.join(options.paths.data, 'logs'),
    now: () => new Date(now()),
    onUnavailable(code, sessionId) {
      if (closed) return;
      if (firstSession) startupLogUnavailable = true;
      else runtime?.recordLogUnavailable(sessionId, code);
    },
  });
  function trace(event: Omit<Trace, 'level' | 'code'>, terminal = false) {
    try {
      log.write({ level: terminal ? 'error' : 'debug', code: 'preparation-trace', ...event });
    } catch {
      /* Diagnostics cannot change the operation. */
    }
  }
  let progress = newReadProgress();
  function startLogSession(sessionId: string) {
    progress = newReadProgress();
    // Protocol validation remains authoritative for identifiers from installation configuration.
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return;
    log.beginSession(sessionId);
    log.write({ level: 'info', code: 'started' });
  }
  startLogSession(options.source.sessionId);
  const sockets = new Set<Socket>();
  function stopWorker() {
    const old = worker;
    worker = undefined;
    if (old) {
      try {
        void Promise.resolve(old.stop()).catch(() => {});
      } catch {
        /* Already stopped. */
      }
    }
  }
  function protocolUnavailable() {
    running = false;
    stopWorker();
    log.write({ level: 'error', code: 'protocol-unavailable' });
    window?.setStatus('protocol-unavailable');
  }
  const server = createAdmittedChannel({
    expectedUid: options.executorUid,
    maxLineBytes: 1024 * 1024,
    ...(options.peerUid ? { peerUid: options.peerUid } : {}),
    onDenied: (code) => {
      try {
        protocol?.appendDenial(code);
      } catch {
        protocolUnavailable();
        void runtime?.closeSource().catch(() => {});
        return;
      }
      log.write({ level: 'warn', code: 'channel-denied' });
    },
    createHandler: () => {
      const token = generation;
      const handler = runtime!.createHandler();
      if (!closed && token === generation) trace({ operation: 'channel-open', outcome: 'ok' });
      const current = () => !closed && token === generation;
      return async (request, control) => {
        const toolCall = request.method === 'tools/call';
        const name = toolCall ? request.params?.name : undefined;
        const operation: ToolOperation | undefined =
          name === 'current_task' || name === 'snapshot' || name === 'readText' ? name : undefined;
        if (operation && current()) {
          progress.attempted++;
          trace({ operation, outcome: 'start' });
        }
        const startedAt = performance.now();
        const response = await handler(request);
        const packet = response as McpReply | undefined;
        const content = Array.isArray(packet?.result?.content) ? packet.result.content : undefined;
        if (
          toolCall &&
          packet?.result &&
          (packet.result.isError !== true || (content?.length ?? 0) > 1)
        ) {
          control.beforeWrite = (reply) => {
            if (current() && runtime!.canPublish()) return reply;
            control.onWrite?.('unavailable');
            control.onWrite = undefined;
            return {
              jsonrpc: '2.0',
              id: request.id,
              result: {
                content: [{ type: 'text', text: 'session-revoked' }],
                isError: true,
              },
            };
          };
        }
        if (!current()) return response;
        const rpcReason = rpcRefusal(packet);
        if (request.method === 'tools/list') {
          const tools = packet?.result?.tools;
          if (Array.isArray(tools) && tools.length === 3 && !packet?.error)
            trace({ operation: 'channel-discovery', outcome: 'ok' });
          else
            trace({
              operation: 'channel-discovery',
              outcome: 'refused',
              reason: rpcReason === 'method-not-found' ? 'internal' : (rpcReason ?? 'internal'),
            });
        }
        if (!operation) return response;
        const ok =
          !packet?.error &&
          packet?.result?.isError !== true &&
          completeToolContent(operation, content);
        if (!ok) {
          if (rpcReason || packet?.result?.isError === true) progress.denied++;
          const first: unknown = content?.[0];
          const reason =
            (packet?.result?.isError === true && isToolText(first)
              ? toolTraceRefusals[operation].find((code) => code === first.text)
              : undefined) ??
            rpcReason ??
            'internal';
          trace({ operation, outcome: 'refused', reason, ...elapsed(startedAt) });
        } else {
          trace({ operation, outcome: 'ok', ...elapsed(startedAt) });
          if (operation === 'readText') {
            control.onWrite = (observation) => {
              if (!current()) return;
              progress.pendingWrites--;
              if (observation === 'sent') progress.sent = true;
              if (observation === 'unobserved') progress.writeUnobserved = true;
              trace(
                observation === 'unavailable'
                  ? { operation: 'read-send', outcome: 'failed', reason: 'unavailable' }
                  : { operation: 'read-send', outcome: observation === 'sent' ? 'ok' : 'pending' },
              );
            };
            progress.pendingWrites++;
          }
        }
        return response;
      };
    },
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  async function closeWithin(operation: () => Promise<void>): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('source-close-failed')), 5000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }
  function closeSource(): Promise<void> {
    if (closingSource) return closingSource;
    trace({ operation: 'session-revoke', outcome: 'closed' });
    generation++;
    log.endSession();
    running = false;
    stopWorker();
    const oldCollector = collector;
    collector = undefined;
    sourcePage = undefined;
    cdp = undefined;
    finishLogin = undefined;
    const release = async () => {
      const privateCleanup: Promise<void>[] = [];
      if (oldCollector) privateCleanup.push(closeWithin(() => oldCollector.close()));
      const context = sourceContext;
      if (context)
        privateCleanup.push(
          closeWithin(async () => {
            await context.close();
            if (sourceContext === context) sourceContext = undefined;
          }),
        );
      await Promise.allSettled(privateCleanup);
      const browser = sourceBrowser;
      if (browser) {
        await closeWithin(async () => {
          await browser.close();
          if (browser.isConnected()) throw new Error('source-close-failed');
          if (sourceBrowser === browser) {
            sourceBrowser = undefined;
            sourceContext = undefined;
            preparationBusy = false;
            window?.cancel();
          }
        });
      } else {
        await closeWithin(async () => {
          await options.settleChromeLaunch?.();
          preparationBusy = false;
          window?.cancel();
        });
      }
    };
    closingSource = release()
      .catch(() => {
        window?.setStatus('session-unavailable');
        throw new Error('source-close-failed');
      })
      .finally(() => {
        closingSource = undefined;
      });
    return closingSource;
  }
  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    clearInterval(retentionTimer);
    generation++;
    running = false;
    stopWorker();
    closePromise = (async () => {
      window?.close();
      try {
        await runtime?.shutdown();
      } catch {
        /* Continue releasing resources. */
      }
      const sourceClosed = await closeSource().then(
        () => true,
        () => false,
      );
      await log.drain();
      for (const socket of sockets) socket.destroy();
      await channelClose?.();
      try {
        await ownerContext?.close();
      } catch {
        /* Continue releasing resources. */
      }
      try {
        await ownerBrowser?.close();
      } catch {
        /* Continue releasing resources. */
      }
      db.close();
      updates?.close();
      if (!sourceClosed) throw new Error('source-close-failed');
      if (releasingSha) updates?.finish(releasingSha);
      else if (updates && process.connected) process.disconnect?.();
    })();
    return closePromise;
  }
  try {
    protocol = createActionProtocol(db, now);
    const store = createTextSnapshotStore(db, now);
    const pruneSnapshots = () => {
      if (closed) return;
      try {
        store.prune();
      } catch {
        // Retry at the next scheduled maintenance if the clock or database is unavailable.
      }
    };
    pruneSnapshots();
    retentionTimer = setInterval(pruneSnapshots, retentionCadence);
    retentionTimer.unref();
    const browser: Parameters<typeof createPreparationRuntime>[0]['browser'] = {
      async openSource(sessionId) {
        const token = generation;
        if (firstSession) {
          firstSession = false;
          pruneSnapshots();
          const unavailable = startupLogUnavailable;
          startupLogUnavailable = false;
          if (unavailable && !runtime!.recordLogUnavailable(sessionId, 'log-unavailable'))
            throw new Error('protocol-unavailable');
        } else {
          startLogSession(sessionId);
        }
        const check = () => {
          if (closed || generation !== token) throw new Error('session-unavailable');
        };
        let openingStage: Trace['operation'] = 'source-chrome';
        const startStage = (operation: Trace['operation']) => {
          openingStage = operation;
          trace({ operation, outcome: 'start' });
          return performance.now();
        };
        const completeStage = (startedAt: number) => {
          if (generation === token && !closed)
            trace({ operation: openingStage, outcome: 'ok', ...elapsed(startedAt) });
        };
        let stageStartedAt = startStage('source-chrome');
        let openingFailure: 'internal' | 'timeout' | 'http-error' | 'tls-error' = 'internal';
        try {
          sourceBrowser = await options.launchChrome();
          completeStage(stageStartedAt);
          check();
          stageStartedAt = startStage('source-context');
          sourceContext = await sourceBrowser.newContext({ serviceWorkers: 'block' });
          completeStage(stageStartedAt);
          check();
          stageStartedAt = startStage('source-page');
          sourcePage = await sourceContext.newPage();
          completeStage(stageStartedAt);
          check();
          const page = sourcePage;
          const record = runtime!.bindBrowserEvents();
          let manualLogin = true;
          const loginPolicy = loginOrigin
            ? { authOrigin: loginOrigin, manualLoginActive: () => manualLogin }
            : undefined;
          let failureRecorded = false;
          const recordFailure = (code: PreparationFailure) => {
            if (closed || generation !== token || failureRecorded) return;
            failureRecorded = true;
            try {
              log.write({ level: 'error', code });
            } catch {
              // Diagnostics must not prevent revocation.
            }
            if (closed || generation !== token) return;
            try {
              window?.setStatus(code);
            } catch {
              // Diagnostics must not prevent revocation.
            }
          };
          const revokeSource = (code: PreparationFailure) => {
            if (closed || generation !== token) return;
            recordFailure(code);
            if (closed || generation !== token) return;
            running = false;
            generation++;
            stopWorker();
            void runtime?.closeSource().catch(() => {});
          };
          let openingNavigation = true;
          function sourceLoadFailed(reason: 'http-error' | 'tls-error' | 'timeout') {
            const code = {
              'http-error': 'source-http-error',
              'tls-error': 'source-tls-error',
              timeout: 'source-navigation-timeout',
            } as const;
            if (openingNavigation) {
              if (openingFailure === 'internal') {
                openingFailure = reason;
                recordFailure(code[reason]);
              }
            } else revokeSource(code[reason]);
          }
          page.on('close', () => revokeSource('source-window-closed'));
          stageStartedAt = startStage('source-network');
          await sourceContext.route('**/*', async (route) => {
            try {
              const request = route.request();
              const frame = request.frame() as { page(): unknown };
              const destination = httpsRequestOrigin(request.url());
              if (
                closed ||
                generation !== token ||
                frame.page() !== page ||
                !destination ||
                (request.isNavigationRequest() &&
                  !allowsSourceDocument(
                    destination,
                    url.origin,
                    frame === page.mainFrame(),
                    loginPolicy,
                  ))
              )
                throw new Error('refused');
              await (route as typeof route & { fallback(): Promise<void> }).fallback();
            } catch {
              try {
                await route.abort();
              } catch {
                /* Request already closed. */
              }
            }
          });
          check();
          const network: Parameters<typeof protectSourceNetwork>[0] =
            await sourceContext.newCDPSession(page);
          await protectSourceNetwork(
            network,
            url.origin,
            () => !closed && generation === token,
            revokeSource,
            loginPolicy,
            (event) => {
              if (!closed && generation === token) {
                try {
                  log.write(event);
                } catch {
                  /* Diagnostic only. */
                }
              }
            },
          );
          check();
          completeStage(stageStartedAt);
          stageStartedAt = startStage('source-collector');
          cdp = await sourceContext.newCDPSession(page);
          check();
          collector = await prepare(cdp, {
            sourceHost: url.hostname,
            sourceOrigin: url.origin,
            loginOrigin,
          });
          check();
          completeStage(stageStartedAt);
          const localCollector = collector;
          finishLogin = () => {
            const startedAt = performance.now();
            let policyMismatch = false;
            return localCollector
              .finishLoginObservation(
                loginPolicy &&
                  (async (document) => {
                    check();
                    manualLogin = false;
                    const { frameTree } = await network.send('Page.getFrameTree');
                    const frame = frameTree?.frame;
                    if (
                      frame?.id !== document.frameId ||
                      frame.loaderId !== document.loaderId ||
                      frame.url !== document.url
                    ) {
                      policyMismatch = true;
                      throw new Error('session-unavailable');
                    }
                    const { root } = await network.send('DOM.getDocument', { depth: 0 });
                    if (root?.nodeType !== 9 || root.backendNodeId !== document.backendNodeId) {
                      policyMismatch = true;
                      throw new Error('session-unavailable');
                    }
                    check();
                  }),
                (code) => {
                  recordFailure(code);
                },
                (event) => {
                  if (!closed && generation === token)
                    trace({
                      operation: event.operation,
                      outcome: event.outcome,
                      ...(event.elapsedMs !== undefined ? { elapsedMs: event.elapsedMs } : {}),
                      ...(event.reason
                        ? {
                            reason:
                              policyMismatch && event.operation === 'login-policy'
                                ? 'frame-mismatch'
                                : event.reason,
                          }
                        : {}),
                    });
                },
              )
              .catch(() => {
                if (!closed && generation === token)
                  trace(
                    {
                      operation: 'login-confirmation',
                      outcome: 'failed',
                      reason: 'internal',
                      ...elapsed(startedAt),
                    },
                    true,
                  );
                recordFailure('login-observation-failed');
                throw new Error('internal');
              });
          };
          let navigationMethod = 'GET';
          type EventPage = { on(event: string, listener: (value: never) => void): unknown };
          const events = page as unknown as EventPage;
          const write = (
            kind: 'main-frame-navigation' | 'non-get-request',
            method: string,
            raw: string,
          ) => {
            if (closed || generation !== token || collector !== localCollector) return;
            const startedAt = performance.now();
            let recorded: boolean;
            try {
              const address = localCollector.eventAddress(raw, raw === url.href);
              const verb =
                (['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const).find(
                  (value) => value === method,
                ) ?? 'other';
              recorded = record({ kind, method: verb, ...address });
            } catch {
              if (generation === token) {
                protocolUnavailable();
                void runtime?.closeSource().catch(() => {});
              }
              return;
            }
            if (recorded)
              log.write({
                level: 'debug',
                code: 'browser-event',
                kind,
                ...elapsed(startedAt),
              });
          };
          events.on('framenavigated', ((frame: { url(): string }) => {
            if (frame !== page.mainFrame()) return;
            const address = frame.url();
            const method = navigationMethod;
            navigationMethod = 'other';
            // A refused load can commit Chrome's local error document instead of a source URL.
            if (address === 'about:blank' || address === 'chrome-error://chromewebdata/') return;
            write('main-frame-navigation', method, address);
          }) as (value: never) => void);
          events.on('request', ((request: {
            method(): string;
            url(): string;
            isNavigationRequest(): boolean;
            frame(): unknown;
          }) => {
            const method = request.method();
            try {
              if (request.isNavigationRequest() && request.frame() === page.mainFrame())
                navigationMethod = method;
            } catch {
              /* A navigation request can arrive before Playwright can resolve its frame. */
            }
            if (method !== 'GET') write('non-get-request', method, request.url());
          }) as (value: never) => void);
          events.on('response', ((response: {
            request(): { isNavigationRequest(): boolean; frame(): unknown };
            status(): number;
          }) => {
            if (closed || generation !== token) return;
            try {
              const request = response.request();
              if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
              const status = response.status();
              const reason =
                status >= 100 && status < 200
                  ? 'http-1xx'
                  : status >= 200 && status < 300
                    ? 'http-2xx'
                    : status >= 300 && status < 400
                      ? 'http-3xx'
                      : status >= 400 && status < 500
                        ? 'http-4xx'
                        : status >= 500 && status < 600
                          ? 'http-5xx'
                          : 'http-other';
              trace({ operation: 'source-response', outcome: 'ok', reason });
              if (status >= 400 && status < 600) sourceLoadFailed('http-error');
            } catch {
              /* Frame or response is no longer available. */
            }
          }) as (value: never) => void);
          events.on('requestfailed', ((request: {
            isNavigationRequest(): boolean;
            frame(): unknown;
            failure(): { errorText: string } | null;
          }) => {
            if (closed || generation !== token) return;
            try {
              if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
                trace({
                  operation: 'source-response',
                  outcome: 'failed',
                  reason: 'request-failed',
                });
                const code = request.failure()?.errorText;
                if (code && tlsFailures.has(code)) sourceLoadFailed('tls-error');
                else if (code === 'net::ERR_TIMED_OUT' || code === 'net::ERR_CONNECTION_TIMED_OUT')
                  sourceLoadFailed('timeout');
              }
            } catch {
              /* Frame is no longer available. */
            }
          }) as (value: never) => void);
          stageStartedAt = startStage('source-navigation');
          let deadline: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              page.goto(url.href, { timeout: 0 }),
              new Promise<never>((_, reject) => {
                deadline = setTimeout(() => {
                  sourceLoadFailed('timeout');
                  reject(new Error('source-navigation-timeout'));
                }, navigationDeadlineMs);
              }),
            ]);
          } finally {
            clearTimeout(deadline);
          }
          check();
          if (openingFailure !== 'internal') throw new Error('source-navigation-failed');
          openingNavigation = false;
          completeStage(stageStartedAt);
        } catch (error) {
          if (generation === token) {
            trace(
              {
                operation: openingStage,
                outcome: 'failed',
                reason: openingFailure,
                ...elapsed(stageStartedAt),
              },
              true,
            );
            await closeSource();
          }
          throw error;
        }
      },
      closeSource,
      collectFrame: (...args) => collector!.collectFrame(...args),
      observeTargets: (...args) => collector!.observeTargets(...args),
      readObservedTarget: (...args) => collector!.readObservedTarget(...args),
      loginObservations: () => collector!.loginObservations(),
      checkpointLogin: () => collector!.checkpointLogin(),
      finishLoginObservation: () => finishLogin!(),
      capturePng: (viewport) => captureViewportPng(cdp!, viewport),
    };
    const { createPreparationRuntime: createRuntime } =
      require('../main.ts') as typeof import('../main.ts');
    runtime = createRuntime(
      {
        browser,
        protocol,
        store,
        now,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        executorRunning: () => running && !closed,
        protocolUnavailable,
        observeRead: trace,
        actionDenialLimit() {
          log.write({ level: 'error', code: 'action-denial-limit' });
          window?.setStatus('limit');
        },
      },
      options.source,
    );
    ownerBrowser = await options.launchChrome();
    ownerContext = await ownerBrowser.newContext();
    owner = await ownerContext.newPage();
    owner.on('close', () => {
      void close().catch(() => {});
    });
    async function openSource(refresh = true) {
      if (closed || releaseHandoff || preparationBusy) throw new Error('session-unavailable');
      preparationBusy = true;
      const token = generation;
      try {
        const sessionId = await runtime!.open();
        if (closed || token !== generation) throw new Error('session-unavailable');
        window!.begin({ sessionId, nonce: randomUUID() });
        if (refresh) window!.refresh();
      } catch (error) {
        if (generation === token) preparationBusy = false;
        throw error;
      }
    }
    window = await attach({
      context: ownerContext,
      page: owner,
      rows: runtime.rows,
      logEvents: runtime.logEvents,
      onLogLevel: log.setLevel,
      onOpen: () => openSource(false),
      onRelease: options.supervisedRelease
        ? async (sha) => {
            if (closed || releaseHandoff || preparationBusy || workers || !updates) return false;
            releaseHandoff = true;
            if (!(await updates.accept(sha)) || closed) {
              releaseHandoff = false;
              return false;
            }
            releasingSha = sha;
            void close().catch(() => {});
            return true;
          }
        : undefined,
      async onLoginComplete(sessionId) {
        const token = generation;
        if (closed) return false;
        trace({ operation: 'login-confirmation', outcome: 'start' });
        const startedAt = performance.now();
        let result: 'confirmed' | 'login-pending' | 'refused';
        try {
          result = await runtime!.confirmLogin(sessionId);
        } catch (error) {
          if (!closed && token === generation)
            trace(
              {
                operation: 'login-confirmation',
                outcome: 'failed',
                reason: 'internal',
                ...elapsed(startedAt),
              },
              true,
            );
          throw error;
        }
        if (!closed && token === generation)
          trace({
            operation: 'login-confirmation',
            outcome:
              result === 'confirmed' ? 'ok' : result === 'login-pending' ? 'pending' : 'refused',
            ...elapsed(startedAt),
          });
        if (closed || token !== generation || result === 'refused') return false;
        if (result === 'login-pending') return result;
        workers++;
        void (async () => {
          let observation: Observation | undefined;
          trace({ operation: 'boundary-observation', outcome: 'start' });
          const observationStartedAt = performance.now();
          try {
            observation = await options.observeMacOS(options.paths);
            if (!closed && token === generation)
              trace({
                operation: 'boundary-observation',
                outcome: 'ok',
                ...elapsed(observationStartedAt),
              });
          } catch {
            if (!closed && token === generation)
              trace({
                operation: 'boundary-observation',
                outcome: 'failed',
                reason: 'unavailable',
                ...elapsed(observationStartedAt),
              });
          }
          const result = await startExecutor(
            {
              permissions: async () => {
                let valid = !!observation;
                for (const key of ['home', 'app', 'data', 'channel', 'socket'] as const) {
                  const ok = observation?.permissions?.[key] === true;
                  if (!closed && token === generation)
                    trace({
                      operation: `boundary-${key}`,
                      outcome: ok ? 'ok' : 'refused',
                      ...(!observation ? { reason: 'unavailable' } : {}),
                    });
                  valid &&= ok;
                }
                return valid;
              },
              adminGroup: async () => {
                const ok =
                  !!observation &&
                  options.ownerName !== 'root' &&
                  observation.adminMembers?.length === 2 &&
                  new Set(observation.adminMembers).size === 2 &&
                  observation.adminMembers.includes('root') &&
                  observation.adminMembers.includes(options.ownerName);
                if (!closed && token === generation)
                  trace({ operation: 'boundary-admin', outcome: ok ? 'ok' : 'refused' });
                return ok;
              },
              pfCanary: async () => {
                const value = observation?.canary ?? '';
                if (!closed && token === generation)
                  trace({
                    operation: 'boundary-pf',
                    outcome: value === 'refused' ? 'ok' : 'refused',
                    reason:
                      value === 'busy' ? 'busy' : value === 'refused' ? 'refused' : 'unavailable',
                  });
                return value;
              },
              run: async (...args) => {
                if (closed || token !== generation) throw new Error('revoked');
                trace({ operation: 'worker-launch', outcome: 'start' });
                const launchStartedAt = performance.now();
                try {
                  const process = await options.runProcess(...args);
                  if (!closed && token === generation)
                    trace({
                      operation: 'worker-launch',
                      outcome: 'ok',
                      // A returned exit status may include the whole worker lifetime.
                      ...(typeof process === 'object' && process !== null
                        ? elapsed(launchStartedAt)
                        : {}),
                    });
                  return process;
                } catch (error) {
                  if (!closed && token === generation)
                    trace(
                      {
                        operation: 'worker-launch',
                        outcome: 'failed',
                        reason: 'internal',
                        ...elapsed(launchStartedAt),
                      },
                      true,
                    );
                  throw error;
                }
              },
            },
            { sshConfigPath: options.paths.sshConfig },
          );
          if (result.ok && 'worker' in result) {
            const started = result.worker;
            void started.finished.then(
              () => {
                workers--;
              },
              () => {
                workers--;
              },
            );
            if (closed || token !== generation) {
              try {
                await started.stop();
              } catch {
                /* Withdrawn worker. */
              }
              void started.finished.catch(() => {});
              return;
            }
            worker = started;
            running = true;
            void started.finished.then(
              (code) => {
                if (worker !== started || closed || token !== generation) return;
                const valid =
                  typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255;
                // A stream write observes only transmission. A clean process exit is neutral
                // if transmission was observed or its result was unavailable to the kernel.
                const { attempted, denied, sent, writeUnobserved, pendingWrites } = progress;
                const withoutRead = !sent && !writeUnobserved && pendingWrites === 0;
                const incomplete = code === 0 && withoutRead;
                const failed = code !== 0 || incomplete;
                const reason =
                  code !== 0
                    ? valid
                      ? 'nonzero-exit'
                      : 'exit-unknown'
                    : !incomplete
                      ? undefined
                      : attempted === 0
                        ? 'exit-before-call'
                        : attempted === denied
                          ? 'exit-only-denied'
                          : 'exit-before-read';
                trace(
                  {
                    operation: 'worker-exit',
                    outcome: failed ? 'failed' : 'closed',
                    ...(valid ? { exitCode: code } : {}),
                    ...(reason ? { reason } : {}),
                  },
                  failed,
                );
                worker = undefined;
                running = false;
                if (failed) window?.setStatus('executor-launch');
                void runtime?.closeSource().catch(() => {});
              },
              () => {
                if (worker !== started || closed || token !== generation) return;
                trace(
                  { operation: 'worker-exit', outcome: 'failed', reason: 'exit-unknown' },
                  true,
                );
                worker = undefined;
                running = false;
                window?.setStatus('executor-launch');
                void runtime?.closeSource().catch(() => {});
              },
            );
          } else {
            workers--;
            if (!closed && token === generation) {
              if (result.ok) {
                const code = result.exitCode;
                trace(
                  {
                    operation: 'worker-exit',
                    outcome: 'failed',
                    ...(typeof code === 'number' ? { exitCode: code } : {}),
                    reason:
                      code === null ? 'exit-unknown' : code === 0 ? 'unavailable' : 'nonzero-exit',
                  },
                  true,
                );
              } else {
                trace({ operation: 'worker-launch', outcome: 'failed', reason: 'refused' }, true);
              }
              window?.setStatus(result.ok ? 'executor-launch' : result.code);
            }
          }
        })().catch(() => {
          workers--;
          if (!closed && token === generation) window?.setStatus('executor-launch');
        });
        return true;
      },
    });
    const configure =
      options.configureSocket ??
      (process.platform === 'darwin' && options.executorUid === process.getuid?.()
        ? createSocketConfiguration(options.executorUid, os.userInfo().username)
        : undefined);
    if (!configure) throw new Error('boundary-permissions');
    const channel = await openSystemSocket({
      path: options.paths.socket,
      configure,
      recoverStale: true,
      handler: (socket) => {
        server.emit('connection', socket);
      },
    });
    if (!channel.ok) throw new Error('boundary-permissions');
    channelClose = channel.close;
    if (options.supervisedRelease) {
      updates = connectInstalledOwnerUpdates(window.setReleases, window.setReleaseStatus);
      window.refresh();
    }
    return {
      openSource,
      ownerPage() {
        if (!owner) throw new Error('session-unavailable');
        return owner;
      },
      sourcePage() {
        if (!sourcePage) throw new Error('session-unavailable');
        return sourcePage;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export declare const createInstalledKernel: typeof createInstalled;
declare const exports: { createInstalledKernel: typeof createInstalled };
exports.createInstalledKernel = createInstalled;
