import type {
  LoginDiagnostic as WrittenDiagnostic,
  LoginDiagnosticDetails,
} from '../../../core/adapters/preparation-trace.ts';
import type { CDPSession } from 'playwright-core';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const {
  signal,
  traces,
}: typeof import('./worker-preparation.ts') = require('./worker-preparation.ts');

type SavedDetails = {
  -readonly [Key in keyof LoginDiagnosticDetails]?: WrittenDiagnostic[Key];
};
export type LoginDiagnostic = {
  level: 'debug';
  code: 'preparation-trace';
  operation: 'login-diagnostic';
  outcome: 'ok';
  reason: string;
  sequence: number;
  document?: number;
  context?: number;
  scope?: 'main' | 'child';
  attempt?: number;
  direct?: 'none' | 'preserved' | 'lost' | 'stale';
  transfer?: 'none' | 'preserved' | 'lost' | 'stale';
  activeLogin?: 'yes' | 'no' | 'unavailable';
  directCurrent?: 'yes' | 'no' | 'unavailable';
  transferCurrent?: 'yes' | 'no' | 'unavailable';
  decision?: string;
  result?: 'ok' | 'pending' | 'refused' | 'failed';
} & SavedDetails;
export type SavedDiagnostic = LoginDiagnostic & { at: string; sessionId: string };

type Expected = Partial<LoginDiagnostic> & { reason: string };
const candidates = ['native-get', 'native-post', 'async-candidate'];
const terminals = ['transfer-applied', 'attempt-refused', 'attempt-expired', 'attempt-reset'];
const waiting = ['form-evidence-missing', 'target-context-waiting', 'exchange-part-missing'];
// The pinned check set keeps the writer schema private at runtime.
const diagnosticDetails = {
  manualSource: {
    rows: ['manual-accepted', 'manual-missing'],
    values: ['input', 'click', 'enter', 'unknown'],
  },
  expirySource: { rows: ['attempt-expired'], values: ['observer', 'kernel', 'unknown'] },
  cancelCause: {
    rows: ['attempt-reset'],
    values: ['submit-prevented', 'form-replaced', 'document-or-context-reset', 'unknown'],
  },
  nativeGetRegistration: {
    rows: [
      'native-get',
      'navigation-requested',
      'navigation-start',
      'document-request',
      'document-redirect',
      'document-commit',
      'transfer-applied',
      'attempt-refused',
      'attempt-expired',
      'attempt-reset',
    ],
    values: ['login-cancel', 'login-navigation', 'cdp-form', 'unknown'],
  },
  navigationCause: {
    rows: ['navigation-requested', 'document-request', 'document-commit'],
    values: ['form', 'script', 'link', 'other', 'unknown'],
  },
  requestClass: {
    rows: ['document-request', 'document-redirect', 'exchange-post'],
    values: ['document-get', 'document-post', 'fetch-xhr-post', 'other', 'unknown'],
  },
  matchResult: {
    rows: ['document-commit', 'transfer-cleared', 'transfer-applied', 'attempt-refused'],
    values: [
      'matched',
      'no-candidate',
      'request-mismatch',
      'document-mismatch',
      'stale',
      'incomplete-observation',
    ],
  },
  requestRef: {
    rows: ['document-request', 'document-redirect', 'document-commit'],
    values: ['unknown'],
    maximum: 2000,
  },
  manualObservation: { rows: ['confirmation-inputs'], values: ['missing', 'incomplete'] },
} as const satisfies LoginDiagnosticDetails;

const fields = [
  'level',
  'code',
  'operation',
  'outcome',
  'reason',
  'sequence',
  'document',
  'context',
  'scope',
  'attempt',
  'direct',
  'transfer',
  'activeLogin',
  'directCurrent',
  'transferCurrent',
  'decision',
  'result',
];

function hasClosedSavedLoginDiagnosticFieldsImpl(record: object) {
  const descriptors = Object.getOwnPropertyDescriptors(record);
  return Reflect.ownKeys(descriptors).every((field) => {
    if (typeof field !== 'string' || !Object.hasOwn(descriptors[field], 'value')) return false;
    if (field === 'at' || field === 'sessionId' || fields.includes(field)) return true;
    if (!Object.hasOwn(diagnosticDetails, field)) return false;
    if (
      descriptors.level?.value !== 'debug' ||
      descriptors.code?.value !== 'preparation-trace' ||
      descriptors.operation?.value !== 'login-diagnostic' ||
      descriptors.outcome?.value !== 'ok'
    )
      return false;
    const detail = diagnosticDetails[field as keyof LoginDiagnosticDetails];
    if (!detail.rows.some((reason) => reason === descriptors.reason?.value)) return false;
    if (field === 'nativeGetRegistration' && !Object.hasOwn(descriptors, 'attempt')) return false;
    const value: unknown = descriptors[field].value;
    return (
      detail.values.some((allowed) => allowed === value) ||
      ('maximum' in detail &&
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        value <= detail.maximum)
    );
  });
}

function findInOrderImpl(diagnostics: readonly LoginDiagnostic[], expected: readonly Expected[]) {
  let previous = -1;
  return expected.map((checkpoint) => {
    const index = diagnostics.findIndex(
      (row, index) =>
        index > previous &&
        Object.entries(checkpoint).every(
          ([key, value]) => Object.hasOwn(row, key) && row[key as keyof LoginDiagnostic] === value,
        ),
    );
    if (index <= previous) {
      const actual = diagnostics
        .filter(({ reason }, index) => reason === checkpoint.reason || index > previous)
        .slice(0, 18)
        .map(({ reason, sequence, document, attempt, direct, transfer, decision }) => ({
          reason,
          sequence,
          document,
          attempt,
          direct,
          transfer,
          decision,
        }));
      assert.fail(
        `login diagnostics: missing ordered ${JSON.stringify(checkpoint)} after ${previous + 1}; candidates ${JSON.stringify(actual)}`,
      );
    }
    previous = index;
    return diagnostics[index];
  });
}

function savedDiagnosticsImpl(rows: readonly { operation?: string }[]) {
  return rows.filter(({ operation }) => operation === 'login-diagnostic') as SavedDiagnostic[];
}

async function loginDiagnosticsImpl(data: string) {
  return savedDiagnosticsImpl(await traces(data));
}

function verifySavedLoginTraceImpl(
  saved: readonly SavedDiagnostic[],
  journal: readonly { code?: string }[] = [],
) {
  function incomplete(condition: unknown, detail: string): asserts condition {
    assert.ok(condition, `incomplete saved Debug login trace: ${detail}`);
  }
  incomplete(saved[0]?.reason === 'begin', 'begin');
  incomplete(saved.at(-1)?.reason === 'confirmation-result', 'confirmation result');
  incomplete(!journal.some(({ code }) => code === 'queue-overflow'), 'journal queue overflow');
  const sessionId = saved[0].sessionId;
  incomplete(typeof sessionId === 'string' && sessionId.length > 0, 'preparation envelope');
  let documentGeneration = 0;
  const contexts = new Map<number, number>();
  const attempts = new Map<
    number,
    {
      kind: string;
      terminal: boolean;
      openAtSlice: boolean;
      registration?: LoginDiagnostic['nativeGetRegistration'];
    }
  >();
  const seenRequests = new Set<number>();
  const pendingRequests = new Map<number, number | undefined>();
  let confirmation: number | undefined;
  let inputsSeen = false;
  let confirmationUnavailable = false;
  const local = (value: number) => Number.isSafeInteger(value) && value > 0;
  const projection = saved.map((record, index) => {
    const { at, sessionId: preparation, ...row } = record;
    incomplete(preparation === sessionId, 'mixed preparations');
    incomplete(typeof at === 'string', 'record time envelope');
    incomplete(row.sequence === index + 1, 'sequence');
    incomplete(hasClosedSavedLoginDiagnosticFieldsImpl(record), 'closed projection');
    incomplete(
      row.level === 'debug' &&
        row.code === 'preparation-trace' &&
        row.operation === 'login-diagnostic' &&
        row.outcome === 'ok',
      'record envelope',
    );
    incomplete(index === 0 || row.reason !== 'begin', 'duplicate begin');
    incomplete(
      !['trace-gap', 'trace-overflow', 'trace-unavailable', 'debug-disabled'].includes(row.reason),
      'recording gap',
    );
    if (row.document !== undefined) {
      incomplete(local(row.document), 'document reference');
      if (row.reason === 'document-commit' || row.reason === 'document-opened') {
        incomplete(row.document === documentGeneration + 1, 'document declaration');
        documentGeneration = row.document;
      }
      incomplete(row.document <= documentGeneration, 'document reference');
    }
    if (row.context !== undefined) {
      incomplete(local(row.context) && row.document !== undefined, 'context reference');
      if (row.reason === 'observer-waiting' && !contexts.has(row.context)) {
        incomplete(row.context === contexts.size + 1, 'context declaration');
        contexts.set(row.context, row.document);
      }
      incomplete(contexts.get(row.context) === row.document, 'context reference');
    }
    const candidate = candidates.includes(row.reason);
    const terminal = terminals.includes(row.reason);
    if (candidate || terminal || row.reason === 'attempt-open' || row.nativeGetRegistration)
      incomplete(row.attempt !== undefined && row.document !== undefined, 'attempt reference');
    if (row.attempt !== undefined) {
      if (candidate) {
        incomplete(row.attempt === attempts.size + 1, 'attempt declaration');
        attempts.set(row.attempt, { kind: row.reason, terminal: false, openAtSlice: false });
      }
      const attempt = attempts.get(row.attempt);
      incomplete(attempt, 'attempt reference');
      if (row.nativeGetRegistration !== undefined) {
        incomplete(
          attempt.kind === 'native-get' &&
            (attempt.registration === undefined ||
              attempt.registration === row.nativeGetRegistration),
          'native GET registration',
        );
        attempt.registration = row.nativeGetRegistration;
      }
      if (terminal) {
        incomplete(!attempt.terminal && !attempt.openAtSlice, 'duplicate attempt outcome');
        attempt.terminal = true;
      }
      if (row.reason === 'attempt-open') {
        incomplete(
          confirmation !== undefined &&
            !attempt.terminal &&
            !attempt.openAtSlice &&
            waiting.includes(row.decision ?? ''),
          'attempt waiting condition',
        );
        attempt.openAtSlice = true;
      }
    }
    if (typeof row.requestRef === 'number') {
      const { requestRef, attempt } = row;
      if (row.reason !== 'document-commit')
        incomplete(row.document === documentGeneration, 'request document generation');
      if (row.reason === 'document-request') {
        incomplete(!seenRequests.has(requestRef), 'duplicate request declaration');
        seenRequests.add(requestRef);
        pendingRequests.set(requestRef, attempt);
      } else {
        incomplete(pendingRequests.has(requestRef), 'request reference');
        const requestAttempt = pendingRequests.get(requestRef);
        incomplete(
          requestAttempt === undefined || attempt === undefined || requestAttempt === attempt,
          'request attempt reference',
        );
        if (row.reason === 'document-redirect')
          pendingRequests.set(requestRef, requestAttempt ?? attempt);
      }
    }
    // Validate the commit's ref before retiring the pending refs from the previous document.
    if (row.reason === 'document-commit' || row.reason === 'document-opened')
      pendingRequests.clear();
    if (row.reason === 'confirmation-slice' || row.reason === 'confirmation-unavailable') {
      incomplete(confirmation === undefined && row.document !== undefined, 'confirmation slice');
      confirmation = row.document;
      confirmationUnavailable = row.reason === 'confirmation-unavailable';
    }
    if (row.reason === 'confirmation-inputs' || row.reason === 'confirmation-result') {
      incomplete(
        confirmation !== undefined && row.document === confirmation,
        'confirmation document reference',
      );
      if (row.reason === 'confirmation-inputs') {
        incomplete(!inputsSeen, 'duplicate confirmation inputs');
        const flags = [row.activeLogin, row.directCurrent, row.transferCurrent];
        incomplete(
          flags.every((flag) => flag === 'yes' || flag === 'no' || flag === 'unavailable'),
          'confirmation input states',
        );
        incomplete(!flags.includes('unavailable') || row.decision, 'unavailable input reason');
        incomplete(
          !confirmationUnavailable || flags.every((flag) => flag === 'unavailable'),
          'unavailable confirmation inputs',
        );
        inputsSeen = true;
      } else {
        incomplete(index === saved.length - 1, 'extra confirmation result');
        incomplete(inputsSeen, 'confirmation inputs');
        incomplete(
          row.result === 'ok' ||
            ((row.result === 'pending' || row.result === 'refused' || row.result === 'failed') &&
              row.decision),
          'confirmation outcome',
        );
      }
    }
    return row;
  });
  incomplete(
    [...attempts.values()].every(({ terminal, openAtSlice }) => terminal || openAtSlice),
    'attempt outcome',
  );
  return projection;
}

function watchLoginDeliveryImpl() {
  const bindings: { type: string; context: number; arrival: number; delivery?: number }[] = [];
  const commits: { loader: string; url: string; order: number }[] = [];
  const within: { url: string; type?: string; order: number }[] = [];
  const starts: { loader: string; type: string; order: number }[] = [];
  const requests: {
    id: string;
    loader: string;
    method: string;
    url: string;
    type?: string;
    redirect?: number;
    time: number;
    order: number;
  }[] = [];
  const responses: { id: string; status: number; time: number; order: number }[] = [];
  const finishes: { id: string; time?: number; order: number }[] = [];
  let order = 0;
  let cdp: CDPSession | undefined;
  let root: string | undefined;
  let holdBinding: (type: string) => boolean = () => false;
  let holdContext: string | undefined;
  let holdResponse: ((id: string) => boolean) | undefined;
  let heldContext: number | undefined;
  let held = signal<void>();
  const queued: (() => void)[] = [];
  return {
    bindings,
    commits,
    within,
    starts,
    requests,
    responses,
    finishes,
    hold(options: {
      binding?: (type: string) => boolean;
      contextOrigin?: string;
      response?: (id: string) => boolean;
    }) {
      assert.equal(queued.length, 0);
      held = signal();
      holdBinding = options.binding ?? (() => false);
      holdContext = options.contextOrigin;
      holdResponse = options.response;
      return held.promise;
    },
    release() {
      holdBinding = () => false;
      holdContext = undefined;
      holdResponse = undefined;
      heldContext = undefined;
      for (const deliver of queued.splice(0)) deliver();
    },
    async currentFrame() {
      assert.ok(cdp, 'BLOCKED: collector CDP session is attached');
      const { frameTree } = await cdp.send('Page.getFrameTree');
      return frameTree.frame;
    },
    document(session: CDPSession) {
      if (cdp) return;
      cdp = session;
      const on = session.on.bind(session);
      on('Page.frameNavigated', ({ frame }) => {
        if (frame.parentId) return;
        root = frame.id;
        commits.push({ loader: frame.loaderId, url: frame.url, order: ++order });
      });
      on('Page.navigatedWithinDocument', (event) => {
        if (event.frameId === root)
          within.push({ url: event.url, type: event.navigationType, order: ++order });
      });
      on('Page.frameStartedNavigating', (event) => {
        if (!root || event.frameId === root)
          starts.push({ loader: event.loaderId, type: event.navigationType, order: ++order });
      });
      on('Network.requestWillBeSent', (event) => {
        if (root && event.frameId !== root) return;
        requests.push({
          id: event.requestId,
          loader: event.loaderId,
          method: event.request.method,
          url: event.request.url,
          type: event.type,
          redirect: event.redirectResponse?.status,
          time: event.timestamp,
          order: ++order,
        });
      });
      on('Network.responseReceived', (event) =>
        responses.push({
          id: event.requestId,
          status: event.response.status,
          time: event.timestamp,
          order: ++order,
        }),
      );
      on('Network.loadingFinished', ({ requestId, timestamp }) =>
        finishes.push({ id: requestId, time: timestamp, order: ++order }),
      );
      on('Network.loadingFailed', ({ requestId }) =>
        finishes.push({ id: requestId, order: ++order }),
      );
      // The existing fixture queues genuine collector notifications and replays them unchanged.
      session.on = ((event: string, listener: (value: never) => void) => {
        if (event === 'Network.responseReceived')
          return on(event, (value) => {
            if (holdResponse?.(value.requestId)) {
              queued.push(() => listener(value as never));
              held.resolve();
            } else listener(value as never);
          });
        if (event === 'Runtime.executionContextCreated')
          return on(event, (value) => {
            const { context } = value;
            if (
              heldContext === undefined &&
              context.origin === holdContext &&
              context.name === 'foliome-dom-collector'
            ) {
              heldContext = context.id;
              queued.push(() => listener(value as never));
              held.resolve();
            } else listener(value as never);
          });
        if (event === 'Runtime.bindingCalled')
          return on(event, (value) => {
            if (value.name !== '__foliomeLoginObservation') return listener(value as never);
            const { type }: { type: string } = JSON.parse(value.payload);
            const sample = {
              type,
              context: value.executionContextId,
              arrival: ++order,
              delivery: undefined as number | undefined,
            };
            bindings.push(sample);
            const deliver = () => {
              sample.delivery = ++order;
              listener(value as never);
            };
            if (sample.context === heldContext || holdBinding(type)) {
              queued.push(deliver);
              held.resolve();
            } else deliver();
          });
        return Reflect.apply(on, session, [event, listener]);
      }) as CDPSession['on'];
    },
  };
}

module.exports = {
  findInOrder: findInOrderImpl,
  loginDiagnostics: loginDiagnosticsImpl,
  savedDiagnostics: savedDiagnosticsImpl,
  hasClosedSavedLoginDiagnosticFields: hasClosedSavedLoginDiagnosticFieldsImpl,
  verifySavedLoginTrace: verifySavedLoginTraceImpl,
  watchLoginDelivery: watchLoginDeliveryImpl,
};

export declare const findInOrder: typeof findInOrderImpl;
export declare const loginDiagnostics: typeof loginDiagnosticsImpl;
export declare const savedDiagnostics: typeof savedDiagnosticsImpl;
export declare const hasClosedSavedLoginDiagnosticFields: typeof hasClosedSavedLoginDiagnosticFieldsImpl;
export declare const verifySavedLoginTrace: typeof verifySavedLoginTraceImpl;
export declare const watchLoginDelivery: typeof watchLoginDeliveryImpl;
