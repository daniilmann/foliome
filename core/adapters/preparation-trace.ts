type Outcome = 'start' | 'ok' | 'pending' | 'refused' | 'failed' | 'closed';
type Compatibility = Partial<Record<Outcome, readonly (string | undefined)[]>>;

const noReason = [undefined] as const;
const stage = { start: noReason, ok: noReason, failed: ['internal'] } as const;
const permission = { ok: noReason, refused: [undefined, 'unavailable'] } as const;
const loginCheck = ['transport', 'timeout', 'frame-mismatch', 'stale-document'] as const;
const childSetup = [
  'setup-page',
  'setup-bypass',
  'setup-fetch',
  'setup-attach',
  'setup-resume',
] as const;
const requestRefusals = [
  'internal',
  'session-unavailable',
  'invalid-params',
  'method-not-found',
  'not-initialized',
] as const;
const snapshotRefusals = [
  ...requestRefusals,
  'protocol-unavailable',
  'session-revoked',
  'limit',
] as const;
const toolRefusals = {
  current_task: requestRefusals,
  snapshot: snapshotRefusals,
  readText: [
    ...snapshotRefusals,
    'blocked',
    'stale',
    'unsupported',
    'blocked-payment',
    'blocked-change',
    'unclassified',
    'secret-field',
    'not-declared',
    'hidden',
    'disabled',
    'foreign-frame',
    'ambiguous',
    'not-found',
  ],
} as const;

const compatibility = {
  'source-chrome': stage,
  'source-context': stage,
  'source-page': stage,
  'source-network': stage,
  'source-collector': stage,
  'source-navigation': {
    ...stage,
    failed: [
      'internal',
      'timeout',
      'http-error',
      'tls-error',
      'unexpected-origin',
      'request-failed',
    ],
  },
  'source-response': {
    ok: ['http-1xx', 'http-2xx', 'http-3xx', 'http-4xx', 'http-5xx', 'http-other'],
    failed: ['request-failed'],
  },
  'source-frame': { refused: ['frame-mismatch', 'unexpected-origin'] },
  'source-child': {
    start: childSetup,
    refused: ['target-shared-worker', 'target-service-worker', 'target-page', 'target-other'],
    failed: [...childSetup, 'setup', 'message-invalid', 'session-closed', 'transport', 'timeout'],
    closed: ['session-closed'],
  },
  'source-session': { closed: ['session-closed'] },
  'login-confirmation': {
    ...stage,
    pending: [
      undefined,
      'active-login',
      'manual-not-current',
      'active-login-and-manual-not-current',
      'waiting-navigation',
      'waiting-login-origin',
    ],
    refused: noReason,
  },
  'login-document': {
    start: noReason,
    ok: noReason,
    failed: [
      ...loginCheck,
      'unexpected-origin',
      'structure-limit',
      'missing-context',
      'evaluation',
      'session-closed',
    ],
  },
  'login-structure': {
    start: noReason,
    ok: noReason,
    failed: [
      ...loginCheck,
      'structure-limit',
      'coverage-invalid',
      'closed-shadow',
      'missing-context',
      'evaluation',
    ],
  },
  'login-snapshot': {
    start: noReason,
    ok: noReason,
    failed: ['transport', 'timeout', 'stale-document', 'snapshot-invalid'],
  },
  'login-policy': { start: noReason, ok: noReason, failed: loginCheck },
  'boundary-observation': { ...stage, failed: ['unavailable'] },
  'boundary-permissions': permission,
  'boundary-home': permission,
  'boundary-app': permission,
  'boundary-data': permission,
  'boundary-channel': permission,
  'boundary-socket': permission,
  'boundary-admin': { ok: noReason, refused: noReason },
  'boundary-pf': { ok: ['refused'], refused: ['busy', 'unavailable'] },
  'worker-launch': { ...stage, failed: ['internal', 'refused'] },
  'worker-exit': {
    closed: noReason,
    failed: [
      'nonzero-exit',
      'exit-unknown',
      'exit-before-call',
      'exit-only-denied',
      'exit-before-read',
      'unavailable',
    ],
  },
  'channel-open': { ok: noReason },
  'channel-discovery': { ok: noReason, refused: ['invalid-params', 'not-initialized', 'internal'] },
  'read-verdict': { ok: noReason, failed: ['protocol-unavailable'] },
  'read-effect': { ok: noReason, refused: ['stale'], failed: ['internal'] },
  'read-outcome': { ok: noReason, failed: ['protocol-unavailable'] },
  'read-snapshot': {
    ok: noReason,
    failed: [
      'snapshot-build',
      'snapshot-filter',
      'snapshot-store',
      'protocol-unavailable',
      'limit',
    ],
  },
  'read-send': { ok: noReason, pending: noReason, failed: ['unavailable'] },
  'session-revoke': { closed: noReason },
  current_task: { start: noReason, ok: noReason, refused: toolRefusals.current_task },
  snapshot: { start: noReason, ok: noReason, refused: toolRefusals.snapshot },
  readText: { start: noReason, ok: noReason, refused: toolRefusals.readText },
} as const satisfies Record<string, Compatibility>;

type ReasonFor<T> = T[keyof T] extends readonly (infer Item)[] ? Item : never;
type Reason = Exclude<
  {
    [Operation in keyof typeof compatibility]: ReasonFor<(typeof compatibility)[Operation]>;
  }[keyof typeof compatibility],
  undefined
>;

export declare const toolTraceRefusals: typeof toolRefusals;
export type Trace = Readonly<{
  level: 'debug' | 'error';
  code: 'preparation-trace';
  operation: keyof typeof compatibility;
  outcome: Outcome;
  reason?: Reason;
  elapsedMs?: number;
  exitCode?: number;
  attempted?: number;
  denied?: number;
  delivered?: number;
}>;
const fieldsAllowed = new Set([
  'level',
  'code',
  'operation',
  'outcome',
  'reason',
  'elapsedMs',
  'exitCode',
  'attempted',
  'denied',
  'delivered',
]);
const counterFields = ['attempted', 'denied', 'delivered'] as const;
function compatible(operation: keyof typeof compatibility, outcome: unknown, reason: unknown) {
  const outcomes: Compatibility = compatibility[operation];
  return (
    typeof outcome === 'string' &&
    Object.hasOwn(outcomes, outcome) &&
    outcomes[outcome as Outcome]?.some((item) => item === reason)
  );
}

function coherentExit(outcome: unknown, reason: unknown, exitCode: unknown): boolean {
  if (outcome === 'closed') return exitCode === 0;
  if (reason === 'exit-unknown') return exitCode === undefined;
  if (reason === 'nonzero-exit') return typeof exitCode === 'number' && exitCode > 0;
  return exitCode === 0;
}

function coherentCounters(fields: PropertyDescriptorMap, operation: unknown, reason: unknown) {
  if (!counterFields.some((key) => Object.hasOwn(fields, key))) return true;
  if (operation !== 'worker-exit' || !counterFields.every((key) => Object.hasOwn(fields, key)))
    return false;
  const { attempted, denied, delivered } = fields;
  const attempts = attempted.value;
  const denials = denied.value;
  if (
    !Number.isSafeInteger(attempts) ||
    !Number.isSafeInteger(denials) ||
    attempts < 0 ||
    denials < 0 ||
    denials > attempts ||
    delivered.value !== 0
  )
    return false;
  if (reason === 'exit-before-call') return attempts === 0;
  if (reason === 'exit-only-denied') return attempts > 0 && denials === attempts;
  return reason === 'exit-before-read' && attempts > denials;
}

function validate(value: unknown): Trace | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const fields = Object.getOwnPropertyDescriptors(value);
  if (
    Reflect.ownKeys(fields).some(
      (key) =>
        typeof key !== 'string' || !fieldsAllowed.has(key) || !Object.hasOwn(fields[key], 'value'),
    )
  )
    return undefined;
  const {
    level,
    code,
    operation,
    outcome,
    reason,
    elapsedMs,
    exitCode,
    attempted,
    denied,
    delivered,
  } = Object.fromEntries(
    Object.entries(fields).map(([key, descriptor]) => [key, descriptor.value]),
  );
  if (
    (level !== 'debug' && level !== 'error') ||
    code !== 'preparation-trace' ||
    typeof operation !== 'string' ||
    !Object.hasOwn(compatibility, operation) ||
    (Object.hasOwn(fields, 'reason') && reason === undefined) ||
    !compatible(operation as keyof typeof compatibility, outcome, reason) ||
    (Object.hasOwn(fields, 'elapsedMs') &&
      (typeof elapsedMs !== 'number' || !Number.isSafeInteger(elapsedMs) || elapsedMs < 0)) ||
    (Object.hasOwn(fields, 'exitCode') &&
      (operation !== 'worker-exit' ||
        typeof exitCode !== 'number' ||
        !Number.isInteger(exitCode) ||
        exitCode < 0 ||
        exitCode > 255)) ||
    (operation === 'worker-exit' && !coherentExit(outcome, reason, exitCode)) ||
    !coherentCounters(fields, operation, reason)
  )
    return undefined;
  return {
    level,
    code,
    operation,
    outcome,
    ...(reason !== undefined ? { reason } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(attempted !== undefined ? { attempted, denied, delivered } : {}),
  } as Trace;
}
export declare const validatePreparationTrace: typeof validate;
declare const exports: {
  validatePreparationTrace: typeof validate;
  toolTraceRefusals: typeof toolRefusals;
};
exports.validatePreparationTrace = validate;
exports.toolTraceRefusals = toolRefusals;
