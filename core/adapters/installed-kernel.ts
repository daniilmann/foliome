import type { LoginDiagnostic, Trace } from './preparation-trace.ts';
import type { PreparationFailure } from './preparation-failure.ts';
import type { Socket } from 'node:net';
import type { CDPSession, Response } from 'playwright-core';
import type { createPreparationRuntime } from '../main.ts';
import type { LoginSubmission, prepareDomCollector } from './browser/collect-dom.ts';
import type { AsyncReturn, LoginExchange } from './browser/login-exchange.ts';
import type { attachOwnerWindow } from './ui/owner-window.ts';
const { parseInstalledSourceUrl } =
  require('../domain/installed-config.ts') as typeof import('../domain/installed-config.ts');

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
const {
  prepareDomCollector: prepare,
  navigationDeadlineMs,
  waitForCommittedLoginTransition,
} = require('./browser/collect-dom.ts') as typeof import('./browser/collect-dom.ts');
const { loginExchangeStatus } =
  require('./browser/login-exchange.ts') as typeof import('./browser/login-exchange.ts');
const { protectSourceNetwork } =
  require('./browser/source-network.ts') as typeof import('./browser/source-network.ts');
const { allowsSourceDocument, httpsRequestOrigin, parseLoginOrigin } =
  require('./browser/source-origin.ts') as typeof import('./browser/source-origin.ts');
const { attachOwnerWindow: attach } =
  require('./ui/owner-window.ts') as typeof import('./ui/owner-window.ts');
const { openSystemSocket, createSocketConfiguration } =
  require('./system/darwin.ts') as typeof import('./system/darwin.ts');

type Collector = Awaited<ReturnType<typeof prepareDomCollector>>;
type ConfirmationResult =
  'confirmed' | 'login-pending' | 'refused' | import('./browser/collect-dom.ts').LoginPendingReason;
type DiagnosticDecision = NonNullable<LoginDiagnostic['decision']>;
type AttemptDiagnosticDetails = Pick<
  LoginDiagnostic,
  'cancelCause' | 'expirySource' | 'navigationCause' | 'requestClass' | 'matchResult'
>;
type MatchResult = NonNullable<LoginDiagnostic['matchResult']>;
type NavigationCause = NonNullable<LoginDiagnostic['navigationCause']>;
type NativeGetRegistration = NonNullable<LoginDiagnostic['nativeGetRegistration']>;
type AttemptDiagnostic = {
  attempt: number;
  document: number;
  kind: 'native-get' | 'native-post' | 'async-candidate';
  nativeGetRegistration?: NativeGetRegistration;
  terminal?: true;
  waiting?: 'form-evidence-missing' | 'target-context-waiting' | 'exchange-part-missing';
};
function httpClass(status: number) {
  if (status >= 100 && status < 200) return 'http-1xx';
  if (status >= 200 && status < 300) return 'http-2xx';
  if (status >= 300 && status < 400) return 'http-3xx';
  if (status >= 400 && status < 500) return 'http-4xx';
  if (status >= 500 && status < 600) return 'http-5xx';
  return 'http-other';
}
const { captureViewportPng } =
  require('./browser/capture-snapshot.ts') as typeof import('./browser/capture-snapshot.ts');
type Cdp = Parameters<typeof prepareDomCollector>[0];
type OwnerContext = Parameters<typeof attachOwnerWindow>[0]['context'];
type OwnerPage = Parameters<typeof attachOwnerWindow>[0]['page'];
type Page = OwnerPage & {
  close(): Promise<void>;
  on(event: 'close', listener: () => void): unknown;
  goto(url: string, options?: { waitUntil: 'commit' }): Promise<Response | null>;
};
type Context = OwnerContext & {
  newPage(): Promise<Page>;
  newCDPSession(page: Page): Promise<CDPSession>;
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

const navigationFailures = {
  'http-error': 'source-http-error',
  'tls-error': 'source-tls-error',
  timeout: 'source-navigation-timeout',
  'unexpected-origin': 'source-origin-refused',
  'request-failed': 'source-load-failed',
} as const satisfies Record<string, PreparationFailure>;
type NavigationFailure = keyof typeof navigationFailures;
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
  return {
    attempted: 0,
    denied: 0,
    pendingWrites: 0,
    sent: false,
    writeUnobserved: false,
    failure: undefined as
      'snapshot-build' | 'snapshot-filter' | 'snapshot-store' | 'read-send-failed' | undefined,
  };
}

async function createInstalled(options: Options) {
  const url = parseInstalledSourceUrl(options.source.url);
  if (!url) throw new Error('source-url');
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
  let clearSourceNavigation: ((failure?: NavigationFailure) => void) | undefined;
  let closeLoginDiagnostic: (() => void) | undefined;
  let interruptLoginDiagnostic: (() => void) | undefined;
  let debugEnabled = false;
  let finishLoginDiagnostic: ((result: ConfirmationResult | 'failed') => void) | undefined;
  let sourceNavigationPending = () => false;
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
  const pendingProtectedWrites = new Set<() => void>();
  function revokeChannel() {
    generation++;
    for (const cancel of pendingProtectedWrites) cancel();
    pendingProtectedWrites.clear();
  }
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
    bindConnection: () => {
      const accepted = generation;
      return () => !closed && accepted === generation;
    },
    createHandler: (socket) => {
      const token = generation;
      const handler = runtime!.createHandler();
      if (!closed && token === generation) trace({ operation: 'channel-open', outcome: 'ok' });
      const current = () => !closed && token === generation;
      return async (request, control) => {
        const toolCall = request.method === 'tools/call';
        const sessionError = (code: 'session-unavailable' | 'session-revoked') => ({
          jsonrpc: '2.0',
          id: request.id,
          result: { content: [{ type: 'text', text: code }], isError: true },
        });
        const name = toolCall ? request.params?.name : undefined;
        const operation: ToolOperation | undefined =
          name === 'current_task' || name === 'snapshot' || name === 'readText' ? name : undefined;
        if (operation && current()) {
          progress.attempted = Math.min(Number.MAX_SAFE_INTEGER, progress.attempted + 1);
          trace({ operation, outcome: 'start' });
        }
        const startedAt = performance.now();
        const response = await handler(request, control);
        const packet = response as McpReply | undefined;
        const content = Array.isArray(packet?.result?.content) ? packet.result.content : undefined;
        const protectedReply =
          toolCall &&
          packet?.result &&
          (packet.result.isError !== true || (content?.length ?? 0) > 1);
        const cancelWrite = () => socket.destroy();
        let trackRead = false;
        if (protectedReply && current()) {
          const confirmWrite = control.onWrite;
          control.onWrite = (observation) => {
            pendingProtectedWrites.delete(cancelWrite);
            confirmWrite?.(observation);
            if (!trackRead || !current()) return;
            progress.pendingWrites--;
            if (observation === 'sent') progress.sent = true;
            if (observation === 'unobserved') progress.writeUnobserved = true;
            if (observation === 'unavailable') progress.failure = 'read-send-failed';
            trace(
              observation === 'unavailable'
                ? { operation: 'read-send', outcome: 'failed', reason: 'unavailable' }
                : { operation: 'read-send', outcome: observation === 'sent' ? 'ok' : 'pending' },
            );
          };
          control.beforeWrite = (reply) => {
            if (current() && runtime!.canPublish()) {
              pendingProtectedWrites.add(cancelWrite);
              return reply;
            }
            control.onWrite?.('unavailable');
            control.onWrite = undefined;
            return sessionError('session-revoked');
          };
        }
        if (!current()) {
          control.onWrite?.('unavailable');
          control.onWrite = undefined;
          return protectedReply ? sessionError('session-revoked') : response;
        }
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
        if (!operation) {
          const first = content?.[0];
          if (toolCall && (rpcReason || (isToolText(first) && first.text === 'unsupported'))) {
            progress.attempted = Math.min(Number.MAX_SAFE_INTEGER, progress.attempted + 1);
            progress.denied = Math.min(progress.attempted, progress.denied + 1);
          }
          return response;
        }
        const ok =
          !packet?.error &&
          packet?.result?.isError !== true &&
          completeToolContent(operation, content);
        if (!ok) {
          const first: unknown = content?.[0];
          const reason =
            (packet?.result?.isError === true && isToolText(first)
              ? toolTraceRefusals[operation].find((code) => code === first.text)
              : undefined) ??
            rpcReason ??
            'internal';
          if (
            reason !== 'internal' &&
            reason !== 'protocol-unavailable' &&
            reason !== 'session-revoked'
          )
            progress.denied = Math.min(progress.attempted, progress.denied + 1);
          trace({ operation, outcome: 'refused', reason, ...elapsed(startedAt) });
        } else {
          trace({ operation, outcome: 'ok', ...elapsed(startedAt) });
          if (operation === 'readText') {
            trackRead = true;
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
    closeLoginDiagnostic?.();
    closeLoginDiagnostic = undefined;
    interruptLoginDiagnostic = undefined;
    finishLoginDiagnostic = undefined;
    revokeChannel();
    clearSourceNavigation?.();
    clearSourceNavigation = undefined;
    sourceNavigationPending = () => false;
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
    revokeChannel();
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
      await runtime?.drainReads();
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
        let sequence = 0;
        let diagnosticEnded = false;
        let diagnosticDocument: number | undefined;
        let confirmationDocument: number | undefined;
        let confirmationInputs = false;
        let unavailableInputs: DiagnosticDecision | undefined;
        let reportOpenAttempts: (() => void) | undefined;
        const diagnose = (event: LoginDiagnostic) => {
          if (closed || generation !== token || diagnosticEnded || sequence >= 2_000) return;
          if (event.reason === 'document-commit' || event.reason === 'document-opened')
            diagnosticDocument = event.document;
          if (
            event.reason === 'confirmation-slice' ||
            event.reason === 'confirmation-unavailable'
          ) {
            if (confirmationDocument !== undefined) return;
            confirmationDocument = event.document;
          }
          if (event.reason === 'confirmation-inputs') {
            if (event.document !== confirmationDocument || confirmationInputs) return;
            confirmationInputs = true;
          }
          const order = ++sequence;
          try {
            log.write(
              Object.freeze({
                ...(order === 2_000 ? ({ reason: 'trace-overflow' } as const) : event),
                level: 'debug',
                code: 'preparation-trace',
                operation: 'login-diagnostic',
                outcome: 'ok',
                sequence: order,
              }),
            );
          } catch {
            return;
          }
        };
        interruptLoginDiagnostic = () => diagnose({ reason: 'trace-gap' });
        const noteUnavailableConfirmation = () => {
          if (diagnosticDocument !== undefined)
            diagnose({ reason: 'confirmation-unavailable', document: diagnosticDocument });
        };
        finishLoginDiagnostic = (outcome) => {
          if (confirmationDocument === undefined) noteUnavailableConfirmation();
          if (confirmationDocument === undefined) return;
          const document = confirmationDocument;
          const decision = outcome === 'failed' ? 'internal' : outcome;
          if (!confirmationInputs && decision !== 'confirmed')
            diagnose({
              reason: 'confirmation-inputs',
              document,
              activeLogin: 'unavailable',
              directCurrent: 'unavailable',
              transferCurrent: 'unavailable',
              manualObservation: 'incomplete',
              decision: unavailableInputs ?? decision,
            });
          reportOpenAttempts?.();
          if (decision === 'confirmed')
            diagnose({ reason: 'confirmation-result', document, result: 'ok' });
          else
            diagnose({
              reason: 'confirmation-result',
              document,
              result:
                outcome === 'failed' ? 'failed' : outcome === 'refused' ? 'refused' : 'pending',
              decision,
            });
          confirmationDocument = undefined;
          confirmationInputs = false;
          unavailableInputs = undefined;
          if (outcome === 'confirmed' || outcome === 'failed') diagnosticEnded = true;
        };
        diagnose({ reason: 'begin' });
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
        let openingFailure: 'internal' | NavigationFailure = 'internal';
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
            closeLoginDiagnostic?.();
            revokeChannel();
            stopWorker();
            void runtime?.closeSource().catch(() => {});
          };
          let openingNavigation = true;
          let openingFallback: NavigationFailure | undefined;
          let rejectOpening: (() => void) | undefined;
          function sourceLoadFailed(reason: NavigationFailure) {
            if (closed || generation !== token) return;
            clearSourceNavigation?.(reason);
            if (openingNavigation) {
              if (openingFailure === 'internal') {
                openingFailure = reason;
                recordFailure(navigationFailures[reason]);
                rejectOpening?.();
              }
            } else {
              trace({ operation: 'source-navigation', outcome: 'failed', reason }, true);
              revokeSource(navigationFailures[reason]);
            }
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
          type FormRequest = { url: string; method: 'GET' | 'POST' };
          type Navigation = {
            from: string;
            loaderId?: string;
            requestId?: string;
            firstRequest?: { url: string; method: string };
            formRequest?: FormRequest;
            exchange?: LoginExchange;
            asyncForm?: boolean;
            asyncReturn?: AsyncReturn;
            returnRequest?: { url: string; afterResponse: boolean };
            startedUrl?: string;
            documentRequestedAt?: number;
            requestRef?: number;
            navigationCause?: NavigationCause;
            matchFailure?: MatchResult;
            formCancelled?: true;
            submission?: FormRequest;
            submissionNumber?: number;
            committed: boolean;
            committedUrl?: string;
            matching: boolean;
            deadline?: number;
            confirmed: boolean;
            transferred: boolean;
            settle?: (matched: boolean) => void;
            diagnostic?: AttemptDiagnostic;
          };
          let navigation: Navigation | undefined;
          let nextForm: Navigation | undefined;
          let recentExchange: LoginExchange | undefined;
          const exchangeObservations = new WeakMap<
            LoginExchange,
            {
              owner?: Navigation;
              refusal?: DiagnosticDecision;
            }
          >();
          let refusedRequestId: string | undefined;
          let attemptNumber = 0;
          let requestNumber = 0;
          let requestedNavigation:
            | { url: string; cause: NavigationCause; method?: FormRequest['method'] }
            | 'ambiguous'
            | undefined;
          let mismatchedForm:
            { from: string; submission: FormRequest; formRequest?: FormRequest } | undefined;
          let pendingCommit: LoginDiagnostic | undefined;
          let navigationListenersReady = false;
          const attemptFields = (reason: LoginDiagnostic['reason'], attempt?: Navigation) => {
            const reference = attempt?.diagnostic;
            if (!reference) return {};
            const nativeGetRegistration = reference.nativeGetRegistration;
            switch (reason) {
              case 'native-get':
              case 'navigation-requested':
              case 'navigation-start':
              case 'document-request':
              case 'document-redirect':
              case 'document-commit':
              case 'transfer-applied':
              case 'attempt-refused':
              case 'attempt-expired':
              case 'attempt-reset':
                if (nativeGetRegistration)
                  return { attempt: reference.attempt, nativeGetRegistration };
            }
            return { attempt: reference.attempt };
          };
          const navigationEvent = (
            reason: LoginDiagnostic['reason'],
            attempt?: Navigation,
            decision?: DiagnosticDecision,
            details?: AttemptDiagnosticDetails & Pick<LoginDiagnostic, 'requestRef'>,
          ) => {
            if (diagnosticDocument !== undefined)
              diagnose({
                reason,
                document: diagnosticDocument,
                ...attemptFields(reason, attempt),
                ...(decision && { decision }),
                ...details,
              });
          };
          const attemptEvent = (
            attempt: Navigation,
            reason: LoginDiagnostic['reason'],
            decision?: DiagnosticDecision,
            destination = false,
            details?: AttemptDiagnosticDetails,
          ) => {
            const reference = attempt.diagnostic;
            if (!reference) return;
            const document = destination ? diagnosticDocument : reference.document;
            if (document !== undefined)
              diagnose({
                reason,
                ...attemptFields(reason, attempt),
                document,
                ...(decision && { decision }),
                ...details,
              });
          };
          const candidate = (
            attempt: Navigation,
            reason: 'native-get' | 'native-post' | 'async-candidate',
            registration: NativeGetRegistration = 'unknown',
          ) => {
            if (
              attempt.diagnostic ||
              diagnosticDocument === undefined ||
              diagnosticEnded ||
              sequence >= 2_000
            )
              return;
            attempt.diagnostic = {
              attempt: ++attemptNumber,
              document: diagnosticDocument,
              kind: reason,
              ...(reason === 'native-get' && { nativeGetRegistration: registration }),
            };
            attemptEvent(attempt, reason);
          };
          const waitingAttempt = (
            attempt: Navigation,
            waiting: NonNullable<AttemptDiagnostic['waiting']>,
          ) => {
            const reference = attempt.diagnostic;
            if (!reference || reference.terminal || reference.waiting === waiting) return;
            reference.waiting = waiting;
            attemptEvent(
              attempt,
              waiting,
              waiting === 'exchange-part-missing' ? waiting : undefined,
              waiting === 'target-context-waiting',
            );
          };
          const endAttempt = (
            attempt: Navigation | undefined,
            reason: 'attempt-reset' | 'attempt-refused' | 'attempt-expired' | 'transfer-applied',
            decision?: DiagnosticDecision,
            details?: AttemptDiagnosticDetails,
          ) => {
            if (!attempt?.diagnostic || attempt.diagnostic.terminal) return;
            attempt.diagnostic.terminal = true;
            if (reason === 'attempt-reset') {
              const cancelCause =
                details?.cancelCause ??
                (decision === 'source-context-replaced' || decision === 'target-context-replaced'
                  ? 'document-or-context-reset'
                  : 'unknown');
              attemptEvent(attempt, reason, decision, false, { cancelCause });
            } else if (reason === 'transfer-applied')
              attemptEvent(attempt, reason, decision, true, { matchResult: 'matched' });
            else if (reason === 'attempt-refused')
              attemptEvent(attempt, reason, decision, false, {
                matchResult: attempt.matchFailure ?? 'incomplete-observation',
              });
            else attemptEvent(attempt, reason, decision, false, details);
          };
          const expireAttempt = (
            attempt: Navigation,
            expirySource: NonNullable<LoginDiagnostic['expirySource']> = 'kernel',
          ) => {
            attempt.matchFailure ??= 'stale';
            endAttempt(
              attempt,
              'attempt-expired',
              attempt.diagnostic?.kind === 'async-candidate'
                ? 'exchange-expired'
                : attempt.committed
                  ? 'after-commit'
                  : 'before-commit',
              { expirySource },
            );
          };
          closeLoginDiagnostic = () => {
            endAttempt(navigation, 'attempt-reset', 'session-closed');
            endAttempt(nextForm, 'attempt-reset', 'session-closed');
          };
          reportOpenAttempts = () => {
            for (const attempt of [navigation, nextForm]) {
              if (!attempt?.diagnostic || attempt.diagnostic.terminal) continue;
              const waiting =
                attempt.diagnostic.waiting ??
                (attempt.confirmed ? 'target-context-waiting' : 'form-evidence-missing');
              attemptEvent(attempt, 'attempt-open', waiting);
            }
          };
          const noteRefusedOrigin = (requestId: string) => {
            if (closed || generation !== token) return;
            if (navigation?.requestId === requestId && !navigation.committed)
              sourceLoadFailed('unexpected-origin');
            else refusedRequestId = requestId;
          };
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
            noteRefusedOrigin,
          );
          check();
          completeStage(stageStartedAt);
          stageStartedAt = startStage('source-collector');
          const navigationCdp: CDPSession = await sourceContext.newCDPSession(page);
          cdp = navigationCdp;
          check();
          collector = await prepare(cdp, {
            sourceHost: url.hostname,
            sourceOrigin: url.origin,
            loginOrigin,
            onLoginDiagnostic: (event) => {
              if (event.reason === 'document-commit' && navigationListenersReady)
                pendingCommit = event;
              else if (event.reason === 'transfer-cleared' && event.transfer === 'lost')
                diagnose({ ...event, matchResult: 'stale' });
              else diagnose(event);
            },
            onLoginSubmission: (evidence) => observeSubmission(evidence),
            onLoginDocumentReady: () => {
              if (navigation) transfer(navigation);
            },
            onLoginContextLost: (loaderId) => loseLoginContext(loaderId),
            acceptsLateLoginSubmission: (sourceLoaderId) =>
              navigation?.from === sourceLoaderId &&
              sourceCurrent() &&
              manualLogin &&
              navigation.matching &&
              (navigation.transferred ||
                (navigation.deadline !== undefined &&
                  performance.now() < navigation.deadline &&
                  mayTransfer(navigation))),
          });
          check();
          completeStage(stageStartedAt);
          const localCollector = collector;
          const { frameTree } = await navigationCdp.send('Page.getFrameTree');
          const frameId = frameTree.frame.id;
          let currentLoader = frameTree.frame.loaderId;
          let timer: ReturnType<typeof setTimeout> | undefined;
          let exchangeTimer: ReturnType<typeof setTimeout> | undefined;
          const clearDeadline = () => {
            clearTimeout(timer);
            timer = undefined;
          };
          const settleObservation = (attempt: Navigation, matched: boolean) => {
            attempt.settle?.(matched);
            attempt.settle = undefined;
          };
          const rejectEvidence = (
            attempt: Navigation,
            decision: DiagnosticDecision = 'form-mismatch',
            matchFailure?: MatchResult,
          ) => {
            attempt.matchFailure ??= matchFailure;
            endAttempt(attempt, 'attempt-refused', decision);
            attempt.matching = false;
            if (attempt.transferred) localCollector.finishLoginNavigation(undefined);
            settleObservation(attempt, false);
          };
          const discardNavigation = (
            decision: DiagnosticDecision = 'document-replaced',
            details?: AttemptDiagnosticDetails,
          ) => {
            clearDeadline();
            if (navigation) {
              endAttempt(navigation, 'attempt-reset', decision, details);
              rejectEvidence(navigation);
            }
            navigation = undefined;
          };
          const clearExchange = () => {
            clearTimeout(exchangeTimer);
            exchangeTimer = undefined;
            recentExchange = undefined;
          };
          clearSourceNavigation = (failure) => {
            requestedNavigation = undefined;
            mismatchedForm = undefined;
            if (failure) endAttempt(navigation, 'attempt-refused', failure);
            discardNavigation();
            clearExchange();
            endAttempt(nextForm, 'attempt-reset', 'document-replaced');
            nextForm = undefined;
            refusedRequestId = undefined;
          };
          sourceNavigationPending = () =>
            navigation?.deadline !== undefined && !navigation.committed;
          const sourceCurrent = () => !closed && generation === token;
          const newNavigation = (): Navigation => ({
            from: currentLoader,
            committed: false,
            matching: true,
            confirmed: false,
            transferred: false,
          });
          // After commit the same timer can only end a pending observation.
          const startDeadline = (attempt: Navigation) => {
            if (attempt.deadline !== undefined) return;
            const now = performance.now();
            attempt.deadline = Math.min(
              now + navigationDeadlineMs,
              attempt.exchange?.deadline ?? Infinity,
            );
            timer = setTimeout(
              () => {
                if (navigation !== attempt || !sourceCurrent()) return;
                expireAttempt(attempt);
                if (
                  !attempt.committed &&
                  (attempt.loaderId || (!attempt.asyncReturn && !attempt.exchange))
                )
                  sourceLoadFailed(openingFallback ?? 'timeout');
                else discardNavigation();
              },
              Math.max(0, attempt.deadline - now),
            );
          };
          const attachExchange = (attempt: Navigation) => {
            if (
              recentExchange?.loaderId === attempt.from &&
              performance.now() < recentExchange.deadline
            ) {
              attempt.exchange = recentExchange;
              const observed = exchangeObservations.get(recentExchange);
              if (observed && !observed.owner && attempt.diagnostic) {
                diagnose({ reason: 'trace-gap' });
                observed.owner = attempt;
              }
            }
            clearExchange();
            if (attempt.exchange && attempt.deadline !== undefined) {
              clearDeadline();
              attempt.deadline = undefined;
              startDeadline(attempt);
            }
          };
          const beginNavigation = (loaderId: string): Navigation => {
            if (
              !navigation ||
              navigation.committed ||
              (navigation.loaderId !== undefined && navigation.loaderId !== loaderId)
            ) {
              discardNavigation(
                navigation?.committed && !navigation.transferred
                  ? 'navigation-replaced'
                  : 'document-replaced',
              );
              navigation = nextForm ?? newNavigation();
              nextForm = undefined;
            }
            navigation.loaderId = loaderId;
            startDeadline(navigation);
            return navigation;
          };
          const address = (raw: string) => {
            try {
              const parsed = new URL(raw);
              parsed.hash = '';
              return parsed.href;
            } catch {
              return '';
            }
          };
          const sameRequest = (
            form: FormRequest | undefined,
            request: Navigation['firstRequest'],
          ) => !!form && form.url === request?.url && form.method === request.method;
          const classifyDocumentRequest = (method: string): LoginDiagnostic['requestClass'] => {
            if (method === 'GET') return 'document-get';
            if (method === 'POST') return 'document-post';
            return typeof method === 'string' && method.length > 0 ? 'other' : 'unknown';
          };
          const asyncCandidate = (attempt: Navigation) =>
            !!attempt.exchange &&
            !attempt.exchange.failed &&
            attempt.asyncForm !== false &&
            !!attempt.returnRequest &&
            attempt.from !== attempt.loaderId &&
            attempt.startedUrl === attempt.returnRequest.url &&
            attempt.firstRequest?.url === attempt.returnRequest.url &&
            attempt.firstRequest.method === 'GET';
          const mayTransfer = (attempt: Navigation) =>
            sameRequest(attempt.formRequest, attempt.firstRequest) || asyncCandidate(attempt);
          function loseLoginContext(loaderId: string) {
            if (recentExchange?.loaderId === loaderId) {
              endAttempt(
                exchangeObservations.get(recentExchange)?.owner,
                'attempt-reset',
                'source-context-replaced',
              );
              clearExchange();
            }
            const attempt = navigation;
            if (
              attempt?.exchange &&
              (loaderId === attempt.loaderId ||
                (loaderId === attempt.from && !attempt.committed && !asyncCandidate(attempt)))
            ) {
              endAttempt(
                attempt,
                'attempt-reset',
                loaderId === attempt.loaderId
                  ? 'target-context-replaced'
                  : 'source-context-replaced',
              );
              rejectEvidence(attempt);
            }
          }
          const matchesSubmission = (attempt: Navigation) => {
            const { submission, firstRequest, formRequest, submissionNumber } = attempt;
            if (
              submissionNumber === undefined ||
              !submission ||
              !firstRequest ||
              !sameRequest(formRequest, firstRequest) ||
              submission.method !== firstRequest.method
            )
              return false;
            if (submission.method === 'POST')
              return (
                submission.url === firstRequest.url && {
                  submission,
                  firstRequest,
                  submissionNumber,
                }
              );
            const action = new URL(submission.url);
            const destination = new URL(firstRequest.url);
            return (
              action.origin === destination.origin &&
              action.pathname === destination.pathname && {
                submission,
                firstRequest,
                submissionNumber,
              }
            );
          };
          const reconcile = (attempt: Navigation) => {
            if (
              attempt.confirmed ||
              !attempt.matching ||
              attempt.deadline === undefined ||
              performance.now() >= attempt.deadline
            )
              return;
            const { asyncReturn, exchange, returnRequest, documentRequestedAt } = attempt;
            if (asyncReturn && exchange && returnRequest && documentRequestedAt !== undefined) {
              let refusal = exchangeObservations.get(exchange)?.refusal ?? 'exchange-mismatch';
              const status = loginExchangeStatus(
                exchange,
                asyncReturn,
                documentRequestedAt,
                returnRequest.afterResponse,
                (reason) => {
                  if (!exchange.failed) refusal = reason;
                },
              );
              if (
                status === 'refused' ||
                asyncReturn.destination !== returnRequest.url ||
                (attempt.startedUrl !== undefined && attempt.startedUrl !== returnRequest.url) ||
                attempt.firstRequest?.url !== returnRequest.url ||
                attempt.firstRequest.method !== 'GET'
              ) {
                rejectEvidence(
                  attempt,
                  refusal,
                  refusal === 'exchange-ambiguous-post'
                    ? 'incomplete-observation'
                    : 'request-mismatch',
                );
              } else if (status === 'matched' && asyncCandidate(attempt)) {
                attempt.confirmed = true;
                if (attempt.diagnostic) attempt.diagnostic.waiting = undefined;
                attemptEvent(attempt, 'exchange-matched');
                if (attempt.committed) transfer(attempt);
              } else waitingAttempt(attempt, 'exchange-part-missing');
              return;
            }
            const match = matchesSubmission(attempt);
            if (!match) {
              if (attempt.submission && attempt.firstRequest && attempt.formRequest)
                rejectEvidence(attempt, 'form-mismatch', 'request-mismatch');
              else if (attempt.diagnostic && (exchange || asyncReturn))
                waitingAttempt(attempt, 'exchange-part-missing');
              else if (attempt.committed) waitingAttempt(attempt, 'form-evidence-missing');
              return;
            }
            const { firstRequest, submission, submissionNumber } = match;
            if (
              !localCollector.takeLoginNavigation(
                firstRequest.url,
                submission.method,
                attempt.from,
                submissionNumber,
              )
            ) {
              waitingAttempt(attempt, 'form-evidence-missing');
              return;
            }
            attempt.confirmed = true;
            if (attempt.diagnostic) attempt.diagnostic.waiting = undefined;
            attemptEvent(attempt, 'form-matched');
            attemptEvent(attempt, 'form-consumed');
            if (attempt.committed) transfer(attempt);
          };
          const transfer = (attempt: Navigation) => {
            const { loaderId, deadline } = attempt;
            if (
              !sourceCurrent() ||
              !manualLogin ||
              !attempt.committed ||
              !attempt.confirmed ||
              !attempt.matching ||
              attempt.transferred ||
              !loaderId ||
              loaderId !== currentLoader ||
              deadline === undefined ||
              performance.now() >= deadline
            )
              return;
            if (!localCollector.loginDocumentReady(loaderId)) {
              waitingAttempt(attempt, 'target-context-waiting');
              return;
            }
            localCollector.finishLoginNavigation(loaderId);
            attempt.transferred = true;
            endAttempt(attempt, 'transfer-applied');
            clearDeadline();
            settleObservation(attempt, true);
            attempt.firstRequest = undefined;
            attempt.formRequest = undefined;
            attempt.submission = undefined;
          };
          const formAttempt = (part: 'formRequest' | 'submissionNumber') => {
            if (nextForm && !nextForm[part]) return nextForm;
            if (!nextForm && navigation && !navigation.committed && !navigation[part])
              return navigation;
            if (navigation) {
              endAttempt(navigation, 'attempt-reset', 'form-replaced');
              rejectEvidence(navigation);
            }
            endAttempt(nextForm, 'attempt-reset', 'form-replaced');
            // A second form can be observed while the first loader is still unwinding.
            // Keep its evidence separate from the first request ID and deadline.
            if (navigation?.loaderId !== undefined) return (nextForm = newNavigation());
            discardNavigation();
            nextForm = undefined;
            return (navigation = newNavigation());
          };
          function observeSubmission(evidence: LoginSubmission) {
            if (!sourceCurrent() || (!manualLogin && evidence.type !== 'login-cancel')) return;
            const { sourceLoaderId, number } = evidence;
            const matchingSubmission = (attempt: Navigation | undefined) =>
              attempt?.from === sourceLoaderId && attempt.submissionNumber === number;
            if (evidence.type === 'login-cancel') {
              const cancelled = (attempt: Navigation) => {
                candidate(
                  attempt,
                  evidence.method === 'GET' ? 'native-get' : 'native-post',
                  'login-cancel',
                );
                attempt.formCancelled = true;
                if (evidence.cause === 'form-mismatch') {
                  attempt.matchFailure ??= 'request-mismatch';
                  if (attempt.submission && sourceLoaderId === currentLoader)
                    mismatchedForm = {
                      from: sourceLoaderId,
                      submission: attempt.submission,
                      formRequest: attempt.formRequest,
                    };
                  endAttempt(attempt, 'attempt-refused', evidence.cause);
                } else if (evidence.cause === 'deadline') expireAttempt(attempt, 'observer');
                else
                  endAttempt(attempt, 'attempt-reset', 'form-cancelled', {
                    cancelCause: evidence.cancelCause,
                  });
              };
              if (nextForm && matchingSubmission(nextForm)) {
                cancelled(nextForm);
                nextForm = undefined;
              }
              if (navigation && matchingSubmission(navigation)) {
                cancelled(navigation);
                if (recentExchange?.loaderId === sourceLoaderId) clearExchange();
                rejectEvidence(navigation);
                if (!navigation.deadline || navigation.committed) discardNavigation();
              }
              return;
            }
            if (evidence.type === 'login-navigation') {
              if (navigation && matchingSubmission(navigation)) {
                candidate(
                  navigation,
                  evidence.method === 'GET' ? 'native-get' : 'native-post',
                  'login-navigation',
                );
                reconcile(navigation);
              }
              return;
            }
            if (evidence.type === 'login-async-return') {
              const attempt = navigation;
              if (
                !attempt ||
                attempt.from !== sourceLoaderId ||
                !attempt.matching ||
                attempt.asyncForm === false ||
                attempt.asyncReturn ||
                (attempt.submissionNumber !== undefined &&
                  (!matchingSubmission(attempt) || attempt.submission?.url !== evidence.url))
              )
                return;
              attempt.submissionNumber = number;
              attempt.asyncReturn = evidence;
              candidate(attempt, 'async-candidate');
              attemptEvent(attempt, 'exchange-return');
              if (attempt.exchange) {
                const observed = exchangeObservations.get(attempt.exchange);
                if (observed && !observed.owner) {
                  diagnose({ reason: 'trace-gap' });
                  observed.owner = attempt;
                }
              } else if (recentExchange?.loaderId === sourceLoaderId) attachExchange(attempt);
              startDeadline(attempt);
              reconcile(attempt);
              return;
            }
            if (
              navigation?.asyncReturn &&
              matchingSubmission(navigation) &&
              evidence.type === 'login-submit' &&
              navigation.asyncReturn.url === evidence.url
            )
              return;
            const attempt =
              sourceLoaderId === currentLoader ? formAttempt('submissionNumber') : navigation;
            // Delivery from the old document may trail its already matched browser commit.
            if (
              !attempt ||
              sourceLoaderId !== attempt.from ||
              (sourceLoaderId !== currentLoader &&
                (!attempt.committed ||
                  attempt.submissionNumber !== undefined ||
                  !mayTransfer(attempt)))
            )
              return;
            attempt.submission = { url: evidence.url, method: evidence.method };
            attempt.submissionNumber = number;
            if (sourceLoaderId === currentLoader) mismatchedForm = undefined;
            if (attempt.diagnostic && attempt.formRequest)
              attemptEvent(attempt, attempt.firstRequest ? 'form-evidence-late' : 'form-evidence');
            if (evidence.type === 'login-unconfirmed') rejectEvidence(attempt);
            else if (evidence.type === 'login-submit') {
              attempt.asyncForm = evidence.edited;
              reconcile(attempt);
            }
          }
          navigationCdp.on('Page.frameRequestedNavigation', (event) => {
            if (event.frameId !== frameId || !sourceCurrent()) return;
            const method =
              event.reason === 'formSubmissionGet'
                ? 'GET'
                : event.reason === 'formSubmissionPost'
                  ? 'POST'
                  : undefined;
            const requested = address(event.url);
            let navigationCause: NavigationCause = 'unknown';
            if (method) navigationCause = 'form';
            else if (event.reason === 'scriptInitiated') navigationCause = 'script';
            else if (event.reason === 'anchorClick') navigationCause = 'link';
            else if (
              event.reason === 'httpHeaderRefresh' ||
              event.reason === 'metaTagRefresh' ||
              event.reason === 'pageBlockInterstitial' ||
              event.reason === 'reload'
            )
              navigationCause = 'other';
            if (event.disposition === 'currentTab')
              requestedNavigation =
                requestedNavigation || !requested
                  ? 'ambiguous'
                  : { url: requested, cause: navigationCause, method };
            if (
              manualLogin &&
              event.reason === 'scriptInitiated' &&
              event.disposition === 'currentTab' &&
              requested
            ) {
              if (navigation?.returnRequest && !navigation.committed) {
                rejectEvidence(navigation);
                clearExchange();
                return;
              }
              if (recentExchange || (navigation?.exchange && !navigation.committed)) {
                if (!navigation || navigation.committed) {
                  discardNavigation();
                  navigation = newNavigation();
                }
                const attempt = navigation;
                if (!attempt.exchange) attachExchange(attempt);
                attempt.returnRequest = {
                  url: requested,
                  afterResponse: attempt.exchange?.responseAt !== undefined,
                };
                navigationEvent('navigation-requested', attempt, undefined, { navigationCause });
                startDeadline(attempt);
                reconcile(attempt);
                return;
              }
            }
            if (navigation?.exchange) rejectEvidence(navigation);
            clearExchange();
            if (!method || !manualLogin || event.disposition !== 'currentTab' || !requested) {
              endAttempt(nextForm, 'attempt-reset', 'form-replaced');
              nextForm = undefined;
              if (navigation && !navigation.deadline) discardNavigation();
              navigationEvent('navigation-requested', undefined, undefined, { navigationCause });
              return;
            }
            const attempt = formAttempt('formRequest');
            attempt.formRequest = { url: requested, method };
            candidate(attempt, method === 'GET' ? 'native-get' : 'native-post', 'cdp-form');
            attemptEvent(attempt, 'navigation-requested', undefined, false, { navigationCause });
            if (attempt.submission) attemptEvent(attempt, 'form-evidence');
            reconcile(attempt);
          });
          navigationCdp.on('Page.frameStartedNavigating', (event) => {
            if (
              event.frameId !== frameId ||
              !sourceCurrent() ||
              event.navigationType === 'sameDocument' ||
              event.navigationType === 'historySameDocument'
            )
              return;
            const attempt = beginNavigation(event.loaderId);
            navigationEvent('navigation-start', attempt);
            if (attempt.startedUrl && attempt.exchange) rejectEvidence(attempt);
            attempt.startedUrl = address(event.url);
            if (event.navigationType !== 'differentDocument')
              rejectEvidence(attempt, 'form-mismatch', 'document-mismatch');
            else if (attempt.formRequest && attempt.formRequest.url !== address(event.url))
              rejectEvidence(attempt, 'form-mismatch', 'request-mismatch');
            else reconcile(attempt);
          });
          navigationCdp.on('Network.requestWillBeSent', (event) => {
            if (event.frameId !== frameId || !sourceCurrent()) return;
            if (manualLogin && (event.type === 'Fetch' || event.type === 'XHR')) {
              // Keep one candidate and the preceding POST's time until the form's
              // isolated observation and the return loader can be matched.
              const previous = recentExchange;
              if (
                navigation?.exchange?.id === event.requestId ||
                (navigation?.exchange?.loaderId === event.loaderId &&
                  event.request.method === 'POST')
              ) {
                navigation.exchange.failed = true;
                rejectEvidence(navigation, 'exchange-ambiguous-post');
              }
              if (previous?.id === event.requestId) previous.failed = true;
              else if (event.loaderId === currentLoader && event.request.method === 'POST') {
                const requested = address(event.request.url);
                const origin = httpsRequestOrigin(requested);
                clearExchange();
                const exchange: LoginExchange = {
                  id: event.requestId,
                  loaderId: event.loaderId,
                  url: requested,
                  timestamp: event.timestamp,
                  wallTime: event.wallTime * 1000,
                  previousPostAt: previous?.wallTime,
                  deadline: performance.now() + navigationDeadlineMs,
                  failed:
                    !!event.redirectResponse ||
                    !origin ||
                    !allowsSourceDocument(origin, url.origin, true, loginPolicy) ||
                    event.initiator?.type !== 'script' ||
                    event.hasUserGesture === false,
                };
                const owner =
                  navigation?.from === event.loaderId &&
                  navigation.asyncForm &&
                  !navigation.formRequest
                    ? navigation
                    : undefined;
                exchangeObservations.set(exchange, { owner });
                if (owner) {
                  candidate(owner, 'async-candidate');
                  attemptEvent(owner, 'exchange-post', undefined, false, {
                    requestClass: 'fetch-xhr-post',
                  });
                }
                recentExchange = exchange;
                exchangeTimer = setTimeout(() => {
                  const attempt = exchangeObservations.get(exchange)?.owner;
                  if (attempt) expireAttempt(attempt);
                  clearExchange();
                }, navigationDeadlineMs);
              }
              return;
            }
            if (event.type !== 'Document') return;
            const destination = httpsRequestOrigin(event.request.url);
            const allowed =
              destination !== undefined &&
              allowsSourceDocument(destination, url.origin, true, loginPolicy);
            if (
              navigation?.loaderId !== event.loaderId &&
              (event.redirectResponse ||
                (navigation?.loaderId && !navigation.committed && !nextForm))
            ) {
              if (navigation?.exchange) rejectEvidence(navigation);
              return;
            }
            if (event.loaderId === currentLoader) return;
            const attempt = beginNavigation(event.loaderId);
            const requestClass = classifyDocumentRequest(event.request.method);
            if (!attempt.requestId) {
              if (!attempt.exchange && !attempt.formRequest && event.initiator?.type === 'script')
                attachExchange(attempt);
              attempt.firstRequest = {
                url: address(event.request.url),
                method: event.request.method,
              };
              attempt.requestId = event.requestId;
              attempt.documentRequestedAt = event.timestamp;
              if (
                !event.redirectResponse &&
                typeof event.loaderId === 'string' &&
                event.loaderId.length > 0 &&
                typeof event.requestId === 'string' &&
                event.requestId.length > 0 &&
                requestNumber < 2_000
              )
                attempt.requestRef = ++requestNumber;
              const { url: requestedUrl, method } = attempt.firstRequest;
              attempt.navigationCause =
                attempt.requestRef !== undefined &&
                requestedNavigation &&
                requestedNavigation !== 'ambiguous' &&
                requestedNavigation.url === requestedUrl &&
                (requestedNavigation.method === undefined || requestedNavigation.method === method)
                  ? requestedNavigation.cause
                  : 'unknown';
              requestedNavigation = undefined;
              // Cancellation can retire the attempt together with its already observed CDP form.
              if (
                attempt.navigationCause === 'form' &&
                mismatchedForm?.from === attempt.from &&
                sameRequest(
                  mismatchedForm.formRequest ?? attempt.formRequest,
                  attempt.firstRequest,
                ) &&
                mismatchedForm.submission.method === method &&
                requestedUrl
              ) {
                const submitted = URL.parse(mismatchedForm.submission.url);
                const destination = URL.parse(requestedUrl);
                if (
                  submitted &&
                  destination &&
                  (method === 'POST'
                    ? submitted.href !== destination.href
                    : submitted.origin !== destination.origin ||
                      submitted.pathname !== destination.pathname)
                )
                  attempt.matchFailure ??= 'request-mismatch';
              }
              mismatchedForm = undefined;
              navigationEvent('document-request', attempt, undefined, {
                navigationCause: attempt.navigationCause,
                requestClass,
                requestRef: attempt.requestRef ?? 'unknown',
              });
              if (
                !attempt.matching ||
                (!attempt.formRequest &&
                  !attempt.submission &&
                  !attempt.exchange &&
                  !attempt.asyncReturn)
              )
                navigationEvent('navigation-without-candidate');
            } else if (attempt.requestId !== event.requestId || !event.redirectResponse) {
              attempt.requestRef = undefined;
              attempt.navigationCause = 'unknown';
              rejectEvidence(attempt, 'form-mismatch', 'request-mismatch');
              return;
            } else
              navigationEvent(
                'document-redirect',
                attempt,
                httpClass(event.redirectResponse.status),
                { requestClass, requestRef: attempt.requestRef ?? 'unknown' },
              );
            if (!allowed || refusedRequestId === event.requestId)
              sourceLoadFailed('unexpected-origin');
            else reconcile(attempt);
          });
          navigationCdp.on('Page.documentOpened', ({ frame }) => {
            if (frame.id !== frameId || !sourceCurrent()) return;
            requestedNavigation = undefined;
            mismatchedForm = undefined;
            const details: AttemptDiagnosticDetails = { cancelCause: 'document-or-context-reset' };
            endAttempt(nextForm, 'attempt-reset', 'document-replaced', details);
            nextForm = undefined;
            clearExchange();
            if (sourceNavigationPending() && navigation) {
              endAttempt(navigation, 'attempt-reset', 'document-replaced', details);
              rejectEvidence(navigation);
            } else discardNavigation('document-replaced', details);
          });
          navigationCdp.on('Page.frameNavigated', ({ frame }) => {
            if (frame.id !== frameId || frame.parentId || !sourceCurrent()) return;
            if (pendingCommit) {
              const attempt = navigation?.loaderId === frame.loaderId ? navigation : undefined;
              const requestRef = attempt?.requestRef;
              const navigationCause = attempt?.navigationCause ?? 'unknown';
              let matchResult: MatchResult = 'incomplete-observation';
              if (!attempt && navigation?.diagnostic && navigation.loaderId)
                matchResult = 'document-mismatch';
              else if (requestRef !== undefined && attempt) {
                if (attempt.matchFailure) matchResult = attempt.matchFailure;
                else if (attempt.confirmed && attempt.matching && !attempt.formCancelled)
                  matchResult = 'matched';
                else if (
                  navigationCause !== 'unknown' &&
                  navigationCause !== 'form' &&
                  !attempt.exchange &&
                  !attempt.asyncReturn &&
                  (attempt.formCancelled || (!attempt.formRequest && !attempt.submission))
                )
                  matchResult = 'no-candidate';
              }
              diagnose({
                ...pendingCommit,
                ...attemptFields('document-commit', attempt),
                requestRef: requestRef ?? 'unknown',
                navigationCause,
                matchResult,
              });
              pendingCommit = undefined;
            }
            requestedNavigation = undefined;
            mismatchedForm = undefined;
            const details: AttemptDiagnosticDetails | undefined =
              frame.loaderId !== currentLoader
                ? { cancelCause: 'document-or-context-reset' }
                : undefined;
            currentLoader = frame.loaderId;
            clearExchange();
            endAttempt(nextForm, 'attempt-reset', 'document-replaced', details);
            nextForm = undefined;
            localCollector.finishLoginNavigation(undefined);
            const attempt = navigation;
            const origin = httpsRequestOrigin(frame.url);
            if (!attempt) return;
            if (!origin || !allowsSourceDocument(origin, url.origin, true, loginPolicy)) {
              rejectEvidence(attempt, 'unexpected-origin', 'document-mismatch');
              return;
            }
            if (attempt.loaderId !== frame.loaderId || attempt.deadline === undefined) {
              discardNavigation('document-replaced', details);
              return;
            }
            if (performance.now() >= attempt.deadline) {
              expireAttempt(attempt);
              sourceLoadFailed(openingFallback ?? 'timeout');
              return;
            }
            attempt.committed = true;
            attempt.committedUrl = address(frame.url);
            if (origin === url.origin && attempt.matching) {
              if (attempt.confirmed) transfer(attempt);
              else reconcile(attempt);
              if (attempt.matching && (attempt.confirmed || mayTransfer(attempt))) return;
            }
            discardNavigation('document-replaced', details);
          });
          const trackedExchange = (id: string) => {
            if (navigation?.exchange?.id === id) return navigation.exchange;
            if (recentExchange?.id === id) return recentExchange;
          };
          const updateExchange = (exchange: LoginExchange) => {
            const observed = exchangeObservations.get(exchange);
            if (exchange.failed && observed?.refusal)
              endAttempt(observed.owner, 'attempt-refused', observed.refusal);
            if (navigation?.exchange !== exchange) return;
            if (exchange.failed)
              rejectEvidence(navigation, observed?.refusal ?? 'exchange-mismatch');
            else reconcile(navigation);
          };
          navigationCdp.on('Page.navigatedWithinDocument', (event) => {
            if (event.frameId !== frameId || !sourceCurrent()) return;
            requestedNavigation = undefined;
            mismatchedForm = undefined;
            if (recentExchange)
              endAttempt(
                exchangeObservations.get(recentExchange)?.owner,
                'attempt-reset',
                'same-document-during-exchange',
              );
            clearExchange();
            if (
              navigation?.exchange &&
              (!navigation.committed ||
                navigation.loaderId !== currentLoader ||
                navigation.committedUrl !== address(event.url))
            ) {
              endAttempt(navigation, 'attempt-reset', 'same-document-during-exchange');
              rejectEvidence(navigation);
            }
          });
          navigationCdp.on('Page.frameDetached', (event) => {
            if (event.frameId !== frameId || !sourceCurrent()) return;
            requestedNavigation = undefined;
            mismatchedForm = undefined;
            if (recentExchange)
              endAttempt(
                exchangeObservations.get(recentExchange)?.owner,
                'attempt-reset',
                'source-context-replaced',
              );
            clearExchange();
            if (navigation?.exchange) {
              endAttempt(navigation, 'attempt-reset', 'target-context-replaced');
              rejectEvidence(navigation);
            }
          });
          navigationCdp.on('Network.responseReceived', (event) => {
            const exchange = sourceCurrent() ? trackedExchange(event.requestId) : undefined;
            if (exchange) {
              const { status, fromServiceWorker, fromDiskCache, fromPrefetchCache } =
                event.response;
              const observed = exchangeObservations.get(exchange);
              if (observed?.owner)
                attemptEvent(observed.owner, 'exchange-response', httpClass(status));
              if (
                event.loaderId !== exchange.loaderId ||
                event.frameId !== frameId ||
                (event.type !== 'Fetch' && event.type !== 'XHR') ||
                address(event.response.url) !== exchange.url ||
                exchange.responseAt !== undefined ||
                !(status >= 200 && status < 300) ||
                !Number.isFinite(event.timestamp) ||
                fromServiceWorker ||
                fromDiskCache ||
                fromPrefetchCache
              ) {
                exchange.failed = true;
                if (observed) observed.refusal ??= 'exchange-response-failed';
              } else exchange.responseAt = event.timestamp;
              updateExchange(exchange);
              return;
            }
            if (
              navigation?.requestId !== event.requestId ||
              navigation.loaderId !== event.loaderId ||
              event.type !== 'Document' ||
              !sourceCurrent()
            )
              return;
            const status = event.response.status;
            const reason = httpClass(status);
            trace({ operation: 'source-response', outcome: 'ok', reason });
            if (status >= 400 && status < 600) sourceLoadFailed('http-error');
          });
          navigationCdp.on('Network.loadingFinished', (event) => {
            const exchange = sourceCurrent() ? trackedExchange(event.requestId) : undefined;
            if (!exchange) return;
            const observed = exchangeObservations.get(exchange);
            if (observed?.owner) attemptEvent(observed.owner, 'exchange-finished');
            if (
              exchange.finishedAt !== undefined ||
              !Number.isFinite(event.timestamp) ||
              event.timestamp < exchange.timestamp
            ) {
              exchange.failed = true;
              if (observed) observed.refusal ??= 'exchange-completion-failed';
            } else exchange.finishedAt = event.timestamp;
            updateExchange(exchange);
          });
          navigationCdp.on('Network.loadingFailed', (event) => {
            const exchange = sourceCurrent() ? trackedExchange(event.requestId) : undefined;
            if (exchange) {
              exchange.failed = true;
              const observed = exchangeObservations.get(exchange);
              if (observed) observed.refusal ??= 'exchange-completion-failed';
              updateExchange(exchange);
              return;
            }
            if (
              navigation?.requestId !== event.requestId ||
              event.type !== 'Document' ||
              navigation.committed ||
              !sourceCurrent()
            )
              return;
            trace({ operation: 'source-response', outcome: 'failed', reason: 'request-failed' });
            const code = event.errorText;
            if (tlsFailures.has(code)) sourceLoadFailed('tls-error');
            else if (code === 'net::ERR_TIMED_OUT' || code === 'net::ERR_CONNECTION_TIMED_OUT')
              sourceLoadFailed('timeout');
            else if (code !== 'net::ERR_ABORTED') sourceLoadFailed('request-failed');
            else if (!openingNavigation) discardNavigation();
          });
          await navigationCdp.send('Network.enable');
          check();
          navigationListenersReady = true;
          diagnose({ reason: 'navigation-listeners-ready' });
          finishLogin = async (_finalize, _report, _trace, _loader, pendingReason) => {
            const waiting = () => {
              noteUnavailableConfirmation();
              pendingReason?.('waiting-navigation');
              return 'login-pending' as const;
            };
            if (sourceNavigationPending()) return waiting();
            const attempt = navigation;
            const startedAt = performance.now();
            let expectedLoader: string | undefined;
            if (
              attempt?.committed &&
              attempt.matching &&
              attempt.loaderId === currentLoader &&
              (attempt.transferred || mayTransfer(attempt))
            ) {
              // Only this already committed form can benefit from delayed CDP delivery.
              const currentTransfer = () =>
                sourceCurrent() && navigation === attempt && attempt.matching;
              if (!attempt.transferred && diagnosticDocument !== undefined)
                diagnose({ reason: 'confirmation-waiting', document: diagnosticDocument });
              const ready = attempt.transferred
                ? currentTransfer()
                : await waitForCommittedLoginTransition(attempt, currentTransfer);
              if (!ready) return waiting();
              expectedLoader = attempt.loaderId;
            }
            const checkLoginDocument = () => {
              check();
              if (
                sourceNavigationPending() ||
                (expectedLoader !== undefined &&
                  (currentLoader !== expectedLoader ||
                    navigation !== attempt ||
                    !attempt?.matching))
              )
                throw new Error('session-unavailable');
            };
            let policyMismatch = false;
            return localCollector
              .finishLoginObservation(
                async (document) => {
                  checkLoginDocument();
                  manualLogin = false;
                  const { frameTree } = await network.send('Page.getFrameTree');
                  const frame = frameTree?.frame;
                  if (
                    frame?.id !== document.frameId ||
                    frame.loaderId !== document.loaderId ||
                    frame.url + (frame.urlFragment ?? '') !== document.url ||
                    httpsRequestOrigin(frame.url) !== url.origin
                  ) {
                    policyMismatch = true;
                    throw new Error('session-unavailable');
                  }
                  const { root } = await network.send('DOM.getDocument', { depth: 0 });
                  if (root?.nodeType !== 9 || root.backendNodeId !== document.backendNodeId) {
                    policyMismatch = true;
                    throw new Error('session-unavailable');
                  }
                  checkLoginDocument();
                },
                (code) => {
                  recordFailure(code);
                },
                (event) => {
                  if (event.outcome === 'failed')
                    unavailableInputs = event.reason as typeof unavailableInputs;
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
                expectedLoader,
                pendingReason,
              )
              .then((result) => {
                if (result === 'finished') {
                  endAttempt(navigation, 'attempt-reset', 'finalized');
                  endAttempt(nextForm, 'attempt-reset', 'finalized');
                  if (attempt?.asyncReturn && navigation === attempt) discardNavigation();
                }
                return result;
              })
              .catch(() => {
                if (!closed && generation === token) {
                  noteUnavailableConfirmation();
                  finishLoginDiagnostic?.('failed');
                  trace(
                    {
                      operation: 'login-confirmation',
                      outcome: 'failed',
                      reason: 'internal',
                      ...elapsed(startedAt),
                    },
                    true,
                  );
                }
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
          stageStartedAt = startStage('source-navigation');
          const openingAttempt = newNavigation();
          navigation = openingAttempt;
          startDeadline(openingAttempt);
          try {
            const failedNavigation = new Promise<never>((_, reject) => {
              rejectOpening = () => reject(new Error('source-navigation-failed'));
            });
            await Promise.race([
              failedNavigation,
              page.goto(url.href, { waitUntil: 'commit' }).then(
                (response) => {
                  const status = response?.status();
                  if (status !== undefined && status >= 400 && status < 600)
                    sourceLoadFailed('http-error');
                },
                async (error: unknown) => {
                  if (!sourceCurrent() || openingFailure !== 'internal')
                    throw new Error('source-navigation-failed');
                  // Playwright's Page.navigate error is a fallback if Network.loadingFailed
                  // did not report the correlated request failure.
                  const failure =
                    error instanceof Error
                      ? /^page\.goto: (net::ERR_[A-Z0-9_]+) at ([^\r\n]+)(?:\r?\n|$)/.exec(
                          error.message,
                        )
                      : null;
                  if (error instanceof Error && error.name === 'TimeoutError') {
                    sourceLoadFailed('timeout');
                  } else {
                    if (failure?.[2] === url.href && tlsFailures.has(failure[1])) {
                      await new Promise<void>((resolve) => setImmediate(resolve));
                      if (!sourceCurrent()) throw new Error('source-navigation-failed');
                      if (navigation === openingAttempt && !openingAttempt.committed)
                        sourceLoadFailed('tls-error');
                    }
                    if (openingFailure === 'internal' && sourceCurrent()) {
                      if (timer === undefined) sourceLoadFailed('request-failed');
                      else openingFallback = 'request-failed';
                    }
                  }
                  return failedNavigation;
                },
              ),
            ]);
          } finally {
            rejectOpening = undefined;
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
      finishLoginObservation: (...args) => finishLogin!(...args),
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
        executorRunning: () => running && !closed && !sourceNavigationPending(),
        channelGeneration: () => generation,
        protocolUnavailable,
        observeRead(event) {
          if (event.operation === 'read-snapshot') {
            if (event.outcome === 'ok') progress.failure = undefined;
            else if (
              event.reason === 'snapshot-build' ||
              event.reason === 'snapshot-filter' ||
              event.reason === 'snapshot-store'
            )
              progress.failure = event.reason;
          }
          trace(event);
        },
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
      onLogLevel: (level) => {
        if (debugEnabled && level !== 'debug') interruptLoginDiagnostic?.();
        log.setLevel(level);
        debugEnabled = level === 'debug';
      },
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
        let result: ConfirmationResult;
        try {
          result = await runtime!.confirmLogin(sessionId);
        } catch (error) {
          if (!closed && token === generation) {
            finishLoginDiagnostic?.('failed');
            trace(
              {
                operation: 'login-confirmation',
                outcome: 'failed',
                reason: 'internal',
                ...elapsed(startedAt),
              },
              true,
            );
          }
          throw error;
        }
        if (!closed && token === generation) {
          finishLoginDiagnostic?.(result);
          trace({
            operation: 'login-confirmation',
            outcome: result === 'confirmed' ? 'ok' : result === 'refused' ? 'refused' : 'pending',
            ...(result !== 'confirmed' && result !== 'refused' && result !== 'login-pending'
              ? { reason: result }
              : {}),
            ...elapsed(startedAt),
          });
        }
        if (closed || token !== generation || result === 'refused') return false;
        if (result !== 'confirmed') return result;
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
          const finishWorker = (code: number | null) => {
            if (closed || token !== generation) return;
            const valid =
              typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255;
            // A socket write reports transmission. A clean exit is neutral if transmission
            // was observed or the kernel could not determine the write outcome.
            const { attempted, denied, sent, writeUnobserved, pendingWrites, failure } = progress;
            const incomplete = code === 0 && !sent && !writeUnobserved && pendingWrites === 0;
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
                ...(incomplete ? { attempted, denied, delivered: 0 } : {}),
              },
              failed,
            );
            worker = undefined;
            running = false;
            if (failed)
              window?.setStatus(code !== 0 ? 'worker-exit-failed' : (failure ?? 'read-incomplete'));
            void runtime?.closeSource().catch(() => {});
          };
          if (result.ok && 'worker' in result) {
            const started = result.worker;
            const finished = (code: number | null) => {
              workers--;
              if (worker === started) finishWorker(code);
            };
            void started.finished.then(finished, () => finished(null));
            if (closed || token !== generation) {
              try {
                await started.stop();
              } catch {
                /* Withdrawn worker. */
              }
              return;
            }
            worker = started;
            running = true;
          } else {
            workers--;
            if (result.ok) finishWorker(result.exitCode);
            else if (!closed && token === generation) {
              trace({ operation: 'worker-launch', outcome: 'failed', reason: 'refused' }, true);
              window?.setStatus(result.code);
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
