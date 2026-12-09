import type { Trace } from '../preparation-trace.ts';
import type { PreparationFailure } from '../preparation-failure.ts';
import type { CDPSession } from 'playwright-core';
import type { LoginPolicy } from './source-origin.ts';
const { allowsSourceDocument, httpsRequestOrigin, parseLoginOrigin } =
  require('./source-origin.ts') as typeof import('./source-origin.ts');

type Session = Pick<CDPSession, 'send' | 'on'>;
type Send = (...args: Parameters<Session['send']>) => Promise<unknown>;
type Events = {
  'Page.frameAttached': { frameId: string };
  'Page.frameDetached': { frameId: string; reason: string };
  'Page.frameNavigated': { frame: { id: string; parentId?: string; url: string } };
  'Fetch.requestPaused': {
    requestId: string;
    networkId?: string;
    request: { url: string };
    frameId: string;
    resourceType: string;
    responseStatusCode?: number;
    responseErrorReason?: string;
  };
  'Target.receivedMessageFromTarget': { sessionId: string; message: string };
  'Target.detachedFromTarget': { sessionId: string };
  'Target.attachedToTarget': {
    sessionId: string;
    targetInfo: { targetId: string; type: string };
    waitingForDebugger: boolean;
  };
};
type Listen = <E extends keyof Events>(event: E, listener: (value: Events[E]) => void) => void;
type Pending = { resolve(value: unknown): void; reject(): void };
type Child = {
  receive(message: string): void;
  close(): void;
};

const deadlineMs = 5000;
const boundaryError = () => new Error('source-network');

async function timed<T>(work: Promise<T>, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(boundaryError());
        }, deadlineMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function childSession(parent: Send, sessionId: string, detail: (reason: Trace['reason']) => void) {
  const pending = new Map<number, Pending>();
  const listeners = new Map<string, (value: never) => void>();
  let serial = 0;
  let closed = false;
  const send: Send = async (method, params) => {
    if (closed) {
      detail('session-closed');
      throw boundaryError();
    }
    const id = ++serial;
    try {
      return await timed(
        new Promise((resolve, reject) => {
          pending.set(id, {
            resolve,
            reject: () => {
              detail(closed ? 'session-closed' : 'transport');
              reject(boundaryError());
            },
          });
          void parent('Target.sendMessageToTarget', {
            sessionId,
            message: JSON.stringify({ id, method, params }),
          }).catch(() => {
            detail('transport');
            reject(boundaryError());
          });
        }),
        () => detail('timeout'),
      );
    } finally {
      pending.delete(id);
    }
  };
  const on: Listen = (event, listener) => {
    listeners.set(event, listener);
  };
  return {
    send,
    on,
    receive(message: string) {
      const packet = JSON.parse(message) as {
        id?: number;
        method?: string;
        params?: never;
        error?: unknown;
        result?: unknown;
      };
      if (typeof packet.id === 'number') {
        const reply = pending.get(packet.id);
        if (packet.error) reply?.reject();
        else reply?.resolve(packet.result);
      } else if (packet.method !== undefined && packet.params !== undefined) {
        listeners.get(packet.method)?.(packet.params);
      }
    },
    close() {
      closed = true;
      for (const reply of pending.values()) reply.reject();
      pending.clear();
      listeners.clear();
    },
  };
}

async function protect(
  session: Session,
  origin: string,
  active: () => boolean,
  revoke: (reason: PreparationFailure) => void,
  login?: LoginPolicy,
  trace?: (event: Trace) => void,
  refuseMainDocument?: (requestId: string) => void,
): Promise<void> {
  const emit = (
    operation: Trace['operation'],
    outcome: Trace['outcome'],
    reason?: Trace['reason'],
  ) => {
    if (!active()) return;
    try {
      trace?.({
        level: 'debug',
        code: 'preparation-trace',
        operation,
        outcome,
        ...(reason ? { reason } : {}),
      });
    } catch {
      /* Diagnostics cannot affect the guard. */
    }
  };
  const policy = login && parseLoginOrigin(login.authOrigin, origin) ? login : undefined;
  const rootSend: Send = session.send.bind(session);
  const rootOn: Listen = (event, listener) => session.on(event, listener);
  const { frameTree } = await timed(session.send('Page.getFrameTree'));
  const rootId = frameTree?.frame?.id;
  if (!rootId || frameTree.frame.url !== 'about:blank' || frameTree.childFrames?.length) {
    emit('source-frame', 'refused', 'frame-mismatch');
    throw boundaryError();
  }

  async function guard(
    send: Send,
    on: Listen,
    frameId: string | undefined,
    setup?: (reason: Trace['reason']) => void,
  ) {
    const children = new Map<string, Child>();
    const descendants = new Set<string>();
    if (frameId) {
      on('Page.frameAttached', (event) => descendants.add(event.frameId));
      on('Page.frameDetached', (event) => {
        if (event.reason !== 'swap') descendants.delete(event.frameId);
      });
      on('Page.frameNavigated', ({ frame }) => {
        if (frame.parentId || !active()) return;
        // A request continued during manual sign-in can commit after admission.
        if (
          frame.id !== frameId ||
          (policy &&
            frameId === rootId &&
            !policy.manualLoginActive() &&
            httpsRequestOrigin(frame.url) !== origin)
        ) {
          emit(
            'source-frame',
            'refused',
            frame.id !== frameId ? 'frame-mismatch' : 'unexpected-origin',
          );
          revoke('source-frame-changed');
        }
      });
    }
    on('Fetch.requestPaused', (event) => {
      const { requestId, request, frameId: id, resourceType } = event;
      let allowed = false;
      let documentOriginRefused = false;
      try {
        const destination = httpsRequestOrigin(request.url);
        documentOriginRefused =
          resourceType === 'Document' &&
          id === rootId &&
          (!destination || !allowsSourceDocument(destination, origin, true, policy));
        allowed =
          active() &&
          event.responseStatusCode === undefined &&
          event.responseErrorReason === undefined &&
          destination !== undefined &&
          (resourceType !== 'Document' ||
            ((id === frameId || descendants.has(id)) &&
              allowsSourceDocument(destination, origin, id === rootId, policy)));
      } catch {
        // Uninspectable requests remain refused.
      }
      if (documentOriginRefused && frameId === rootId && event.networkId && active())
        refuseMainDocument?.(event.networkId);
      // Fetch pauses each hop at request time, before the loader can proceed.
      void (
        allowed
          ? send('Fetch.continueRequest', { requestId })
          : send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      ).catch(() => {
        // Requests can disappear while paused. A failed continuation cannot permit one.
      });
    });
    on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
      try {
        children.get(sessionId)?.receive(message);
      } catch {
        if (active()) {
          emit('source-child', 'failed', 'message-invalid');
          revoke('source-target-message');
        }
      }
    });
    on('Target.detachedFromTarget', ({ sessionId }) => {
      if (children.has(sessionId)) emit('source-child', 'closed', 'session-closed');
      children.get(sessionId)?.close();
      children.delete(sessionId);
    });
    on('Target.attachedToTarget', ({ sessionId, targetInfo, waitingForDebugger }) => {
      if (!active()) return;
      const isFrame = targetInfo.type === 'iframe';
      if (!isFrame && targetInfo.type !== 'worker') {
        const reason =
          targetInfo.type === 'shared_worker'
            ? 'target-shared-worker'
            : targetInfo.type === 'service_worker'
              ? 'target-service-worker'
              : targetInfo.type === 'page'
                ? 'target-page'
                : 'target-other';
        emit('source-child', 'refused', reason);
        revoke('source-target-unsupported');
        return;
      }
      let detail: Trace['reason'];
      const child = childSession(send, sessionId, (reason) => {
        detail = reason;
      });
      children.set(sessionId, child);
      void (async () => {
        await guard(child.send, child.on, isFrame ? targetInfo.targetId : undefined, (reason) => {
          detail = reason;
          emit('source-child', 'start', reason);
        });
        if (active() && waitingForDebugger) {
          detail = 'setup-resume';
          emit('source-child', 'start', detail);
          await child.send('Runtime.runIfWaitingForDebugger');
        }
      })().catch(() => {
        if (active() && children.get(sessionId) === child) {
          emit('source-child', 'failed', detail ?? 'setup');
          revoke('source-target-setup');
        }
      });
    });
    if (frameId) {
      setup?.('setup-page');
      await timed(send('Page.enable'));
      setup?.('setup-bypass');
      await timed(send('Network.setBypassServiceWorker', { bypass: true }));
      // Chrome exposes a dedicated worker's requests through the owning frame's Fetch domain.
      setup?.('setup-fetch');
      await timed(
        send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }),
      );
    }
    // Related targets can have separate loaders. Attach and install the guard before resuming them.
    setup?.('setup-attach');
    await timed(
      send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: false,
      }),
    );
  }
  session.on('close', () => {
    if (active()) {
      emit('source-session', 'closed', 'session-closed');
      revoke('source-session-closed');
    }
  });
  await guard(rootSend, rootOn, rootId);
}

export declare const protectSourceNetwork: typeof protect;
declare const exports: { protectSourceNetwork: typeof protect };
exports.protectSourceNetwork = protect;
