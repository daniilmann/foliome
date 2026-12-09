import type { PngGateFacts } from '../../domain/png-gate.ts';
import type { PngPlan } from './png.ts';
import type { prepareDomCollector } from './collect-dom.ts';

type Binding = Awaited<
  ReturnType<Awaited<ReturnType<typeof prepareDomCollector>>['observeTargets']>
>;

const { isDeepStrictEqual } = require('node:util') as typeof import('node:util');
const { filterTextSnapshot } =
  require('../../domain/snapshot-filter.ts') as typeof import('../../domain/snapshot-filter.ts');
const { decidePngGate } =
  require('../../domain/png-gate.ts') as typeof import('../../domain/png-gate.ts');
const { protectPng } = require('./png.ts') as typeof import('./png.ts');

export type Viewport = Readonly<{ x: number; y: number; width: number; height: number }>;
type Session = Omit<PngGateFacts, 'stable' | 'maskApplied' | 'withinLimits'>;
type Frame = Readonly<{
  facts: unknown;
  plan: PngPlan | null;
  binding?: Binding;
  revision: number;
  animationIds: readonly string[];
  viewport?: Viewport;
  viewportStable: boolean;
  maskAnimationActive: boolean;
  participatingWorlds?: unknown;
}>;
type TextFrame = Pick<Frame, 'facts' | 'binding'>;
type DeviationCode = 'retake' | 'unstable' | 'limit' | 'error';
export type SnapshotDeviationFlag =
  'flow' | 'rectangles' | 'animations' | 'observer' | 'visualViewport';
type Deviation = Readonly<{
  code: DeviationCode;
  flags: readonly SnapshotDeviationFlag[];
  snapshotNumber: number;
  host: string;
  path: string;
  retakes: number;
  elapsedMs: number;
}>;
type Ports = Readonly<{
  collect: (reportText: (frame: TextFrame) => void, filterFailed: () => void) => Promise<Frame>;
  requireBinding?: boolean;
  capturePng: (viewport?: Viewport) => Promise<Buffer>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  recordDeviation: (entry: Deviation) => Promise<void>;
  reportFilterFailure?: () => void;
}>;
type Filtered = Extract<ReturnType<typeof filterTextSnapshot>, { ok: true }>['snapshot'];
type Image =
  | { code: 'login-step' | 'unstable' | 'limit' | 'error' }
  | { bytes: Buffer; snapshotNumber: number };
type Result =
  | { ok: true; snapshot: Filtered; image: Image; binding?: Binding }
  | { ok: false; code: 'internal' | 'protocol-unavailable' | 'session-revoked' };

export declare const captureCabinetSnapshot: typeof capture;
export declare const captureViewportPng: typeof captureViewport;
declare const exports: {
  captureCabinetSnapshot: typeof capture;
  captureViewportPng: typeof captureViewport;
};

function validViewport(viewport: Viewport): boolean {
  return (
    !!viewport &&
    [viewport.x, viewport.y, viewport.width, viewport.height].every(Number.isSafeInteger) &&
    viewport.x >= 0 &&
    viewport.y >= 0 &&
    viewport.width > 0 &&
    viewport.height > 0 &&
    Number.isSafeInteger(viewport.x + viewport.width) &&
    Number.isSafeInteger(viewport.y + viewport.height)
  );
}

async function captureViewport(
  cdp: { send(method: string, params?: Record<string, unknown>): Promise<unknown> },
  viewport?: Viewport,
): Promise<Buffer> {
  if (!viewport || !validViewport(viewport) || viewport.width > 1600 || viewport.height > 1200)
    throw new Error('viewport');
  const result = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
    clip: { ...viewport, scale: 1 },
  });
  if (
    !result ||
    typeof result !== 'object' ||
    !('data' in result) ||
    typeof result.data !== 'string'
  )
    throw new Error('capture');
  return Buffer.from(result.data, 'base64');
}

class Deadline extends Error {}
class SessionRevoked extends Error {}
class FilterFailure extends Error {}

async function bounded<T>(call: () => Promise<T>, ms: number): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) throw new Deadline();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(call),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Deadline()), Math.min(ms, 2_147_483_647));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function validPlan(plan: PngPlan | null): plan is PngPlan {
  return (
    !!plan &&
    Array.isArray(plan.masks) &&
    Array.isArray(plan.labels) &&
    plan.masks.every(
      (r) =>
        r &&
        [r.x, r.y, r.width, r.height].every(Number.isSafeInteger) &&
        r.x >= 0 &&
        r.y >= 0 &&
        r.width > 0 &&
        r.height > 0,
    ) &&
    plan.labels.every(
      (l) =>
        l &&
        [l.x, l.y, l.number].every(Number.isSafeInteger) &&
        l.x >= 0 &&
        l.y >= 0 &&
        l.number > 0,
    )
  );
}

function validFrame(frame: Frame): boolean {
  return (
    !!frame &&
    Number.isSafeInteger(frame.revision) &&
    Array.isArray(frame.animationIds) &&
    frame.animationIds.every((id) => typeof id === 'string') &&
    typeof frame.viewportStable === 'boolean' &&
    typeof frame.maskAnimationActive === 'boolean'
  );
}

function validBinding(binding: Binding, snapshot: Filtered): boolean {
  if (
    !binding ||
    binding.snapshotNumber !== snapshot.snapshot ||
    !Array.isArray(binding.candidates)
  )
    return false;
  const numbered = new Set<number>();
  const visible = new Map(snapshot.elements.map((element) => [element.n, element.text]));
  for (const candidate of binding.candidates) {
    if (
      !candidate ||
      !Number.isSafeInteger(candidate.nodeNumber) ||
      candidate.nodeNumber < 1 ||
      numbered.has(candidate.nodeNumber) ||
      typeof candidate.identity !== 'string' ||
      !candidate.identity ||
      typeof candidate.descriptor !== 'string' ||
      !candidate.descriptor ||
      typeof candidate.visible !== 'boolean' ||
      typeof candidate.text !== 'string' ||
      (candidate.visible && visible.get(candidate.nodeNumber) !== candidate.text) ||
      typeof candidate.enabled !== 'boolean' ||
      typeof candidate.sourceFrame !== 'boolean' ||
      typeof candidate.secretField !== 'boolean'
    )
      return false;
    numbered.add(candidate.nodeNumber);
  }
  return true;
}

async function capture(
  ports: Ports,
  getSession: () => Session,
  deadlineMs: number,
): Promise<Result> {
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) return { ok: false, code: 'internal' };
  let start: number;
  let sessionId: string;
  try {
    const initial = getSession();
    if (
      !initial ||
      initial.sessionActive !== true ||
      typeof initial.sessionId !== 'string' ||
      !initial.sessionId
    )
      return { ok: false, code: 'session-revoked' };
    sessionId = initial.sessionId;
    start = ports.now();
  } catch {
    return { ok: false, code: 'internal' };
  }
  const currentSession = (): Session | null => {
    const session = getSession();
    return session && session.sessionActive === true && session.sessionId === sessionId
      ? session
      : null;
  };
  const revoked = (): Result => ({ ok: false, code: 'session-revoked' });
  if (!Number.isFinite(start)) return { ok: false, code: 'internal' };
  const wallStart = performance.now();
  const remaining = () =>
    Math.min(deadlineMs - (ports.now() - start), deadlineMs - (performance.now() - wallStart));
  let retakes = 0;
  let flags: readonly SnapshotDeviationFlag[] = [];
  let text: { snapshot: Filtered; binding?: Binding } | undefined;
  let collectingText = false;
  const filter = (frame: TextFrame) => {
    if (!currentSession()) throw new SessionRevoked();
    if (remaining() <= 0) throw new Deadline();
    let result: ReturnType<typeof filterTextSnapshot>;
    try {
      result = filterTextSnapshot(frame.facts);
    } catch {
      throw new FilterFailure();
    }
    if (!result.ok) throw new FilterFailure();
    const binding = structuredClone(frame.binding);
    if (
      binding === undefined
        ? ports.requireBinding || text?.binding
        : !validBinding(binding, result.snapshot)
    )
      throw new Error('internal');
    if (remaining() <= 0) throw new Deadline();
    text = { snapshot: result.snapshot, ...(binding === undefined ? {} : { binding }) };
    collectingText = false;
    return text;
  };
  const collectFrame = async () => {
    collectingText = true;
    let listening = true;
    let reported: { frame: TextFrame; text: ReturnType<typeof filter> } | undefined;
    try {
      const frame = await bounded(() => {
        if (!currentSession()) throw new SessionRevoked();
        return ports.collect(
          (frame) => {
            if (listening && !reported) reported = { frame, text: filter(frame) };
          },
          () => {
            if (listening) throw new FilterFailure();
          },
        );
      }, remaining());
      if (
        reported &&
        (frame.facts !== reported.frame.facts || frame.binding !== reported.frame.binding)
      ) {
        collectingText = true;
        throw new Error('internal');
      }
      return { frame, text: reported?.text ?? filter(frame) };
    } finally {
      listening = false;
    }
  };
  const pngGate = (session: Session) =>
    decidePngGate({ ...session, stable: true, withinLimits: true, maskApplied: true });
  const record = async (code: DeviationCode): Promise<boolean> => {
    if (!text) return false;
    const { snapshot } = text;
    try {
      const elapsed = ports.now() - start;
      if (!Number.isFinite(elapsed)) return false;
      const entry: Deviation = {
        code,
        flags: code === 'retake' || code === 'unstable' ? flags : [],
        snapshotNumber: snapshot.snapshot,
        host: snapshot.page.host,
        path: snapshot.page.path,
        retakes,
        elapsedMs: Math.max(0, Math.floor(elapsed)),
      };
      // Protocol recording gets its own finite bound even when capture time has expired.
      await bounded(() => {
        if (!currentSession()) throw new SessionRevoked();
        return ports.recordDeviation(entry);
      }, deadlineMs);
      return true;
    } catch {
      return false;
    }
  };
  const fail = async (code: 'unstable' | 'limit' | 'error'): Promise<Result> => {
    const session = currentSession();
    if (!session) return revoked();
    if (!text) return { ok: false, code: 'internal' };
    const gate = pngGate(session);
    if (!gate.ok && gate.code === 'login-step')
      return { ok: true, ...text, image: { code: 'login-step' } };
    const recorded = await record(code);
    if (!currentSession()) return revoked();
    if (!recorded) return { ok: false, code: 'protocol-unavailable' };
    return { ok: true, ...text, image: { code } };
  };
  try {
    while (true) {
      if (!currentSession()) return revoked();
      const { frame: first, text: firstText } = await collectFrame();
      const session = currentSession();
      if (!session) return revoked();
      const login = pngGate(session);
      if (!login.ok)
        return login.code === 'login-step'
          ? { ok: true, ...firstText, image: { code: 'login-step' } }
          : await fail(login.code);
      if (!validFrame(first) || !validPlan(first.plan)) return await fail('error');
      const baseline = structuredClone(first);
      if (baseline.viewport !== undefined && !validViewport(baseline.viewport))
        return await fail('error');
      if (baseline.viewport && (baseline.viewport.width > 1600 || baseline.viewport.height > 1200))
        return await fail('limit');
      if (!baseline.viewportStable) return await fail('error');
      if (!currentSession()) return revoked();
      const bytes = await bounded(() => {
        if (!currentSession()) throw new SessionRevoked();
        return ports.capturePng(baseline.viewport);
      }, remaining());
      if (!currentSession()) return revoked();
      const { frame: second, text: latestText } = await collectFrame();
      const latest = currentSession();
      if (!latest) return revoked();
      if (!validFrame(second) || !validPlan(second.plan)) return await fail('error');
      const differences: SnapshotDeviationFlag[] = [];
      if (
        !isDeepStrictEqual(baseline.facts, second.facts) ||
        !isDeepStrictEqual(baseline.binding, second.binding)
      )
        differences.push('flow');
      if (!isDeepStrictEqual(baseline.plan, second.plan)) differences.push('rectangles');
      if (
        baseline.maskAnimationActive ||
        second.maskAnimationActive ||
        !isDeepStrictEqual([...baseline.animationIds].sort(), [...second.animationIds].sort())
      )
        differences.push('animations');
      if (
        baseline.revision !== second.revision ||
        !isDeepStrictEqual(baseline.participatingWorlds, second.participatingWorlds)
      )
        differences.push('observer');
      if (
        !baseline.viewportStable ||
        !second.viewportStable ||
        !isDeepStrictEqual(baseline.viewport, second.viewport)
      )
        differences.push('visualViewport');
      flags = differences;
      if (flags.length !== 0) {
        retakes++;
        const recorded = await record('retake');
        if (!currentSession()) return revoked();
        if (!recorded) return { ok: false, code: 'protocol-unavailable' };
        if (remaining() <= 300) return await fail('unstable');
        await bounded(() => {
          if (!currentSession()) throw new SessionRevoked();
          return ports.sleep(300);
        }, remaining());
        continue;
      }
      if (!validPlan(baseline.plan)) return await fail('error');
      const protectedImage = protectPng(bytes, baseline.plan, baseline.viewport);
      if (remaining() <= 0) return await fail('unstable');
      if (!protectedImage.ok) return await fail(protectedImage.code);
      const finalSession = currentSession();
      if (!finalSession) return revoked();
      const gate = pngGate(finalSession);
      if (!gate.ok)
        return gate.code === 'login-step'
          ? { ok: true, ...latestText, image: { code: 'login-step' } }
          : await fail(gate.code);
      return {
        ok: true,
        ...latestText,
        image: { bytes: protectedImage.bytes, snapshotNumber: latestText.snapshot.snapshot },
      };
    }
  } catch (error) {
    try {
      if (error instanceof SessionRevoked || !currentSession()) return revoked();
      if (error instanceof FilterFailure) {
        ports.reportFilterFailure?.();
        return { ok: false, code: 'internal' };
      }
      if (collectingText) return { ok: false, code: 'internal' };
      return await fail(error instanceof Deadline ? 'unstable' : 'error');
    } catch {
      return { ok: false, code: 'internal' };
    }
  }
}

exports.captureCabinetSnapshot = capture;

exports.captureViewportPng = captureViewport;
