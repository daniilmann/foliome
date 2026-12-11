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

const presence = ['yes', 'no', 'unavailable'] as const;
const effects = ['none', 'preserved', 'lost', 'stale'] as const;
const httpClasses = [
  'http-1xx',
  'http-2xx',
  'http-3xx',
  'http-4xx',
  'http-5xx',
  'http-other',
] as const;
const waitingFor = [
  'form-evidence-missing',
  'target-context-waiting',
  'exchange-part-missing',
] as const;
const confirmationReasons = [
  'active-login',
  'manual-not-current',
  'active-login-and-manual-not-current',
  'waiting-navigation',
  'waiting-login-origin',
  'login-pending',
  'refused',
  'internal',
  ...loginCheck,
  'unexpected-origin',
  'structure-limit',
  'missing-context',
  'evaluation',
  'session-closed',
  'coverage-invalid',
  'closed-shadow',
  'snapshot-invalid',
] as const;
const refusalReasons = [
  'form-mismatch',
  'evidence-consumed',
  'http-error',
  'unexpected-origin',
  'tls-error',
  'request-failed',
  'timeout',
  'exchange-mismatch',
  'exchange-order',
  'exchange-ambiguous-post',
  'exchange-response-failed',
  'exchange-completion-failed',
] as const;
const resetReasons = [
  'form-cancelled',
  'form-replaced',
  'document-replaced',
  'source-context-replaced',
  'target-context-replaced',
  'navigation-replaced',
  'same-document-during-exchange',
  'session-closed',
  'finalized',
] as const;
const expiryReasons = ['before-commit', 'after-commit', 'exchange-expired'] as const;
const results = ['ok', 'pending', 'refused', 'failed'] as const;
const scopes = ['main', 'child'] as const;

const globalRows = [
  'begin',
  'observer-installed',
  'navigation-listeners-ready',
  'trace-gap',
  'trace-overflow',
] as const;
const contextRows = [
  'observer-waiting',
  'observer-ready',
  'observer-unavailable',
  'manual-input',
  'manual-click',
  'manual-enter',
  'manual-accepted',
  'manual-repeat',
  'edit-only',
  'manual-context-lost',
  'manual-stale-context',
  'form-stale-context',
  'form-late-unmatched',
] as const;
const lifecycleRows = [
  'document-commit',
  'document-opened',
  'same-document',
  'context-destroyed',
  'contexts-cleared',
  'frame-detached',
  'observer-resumed',
  'observer-restored',
  'transfer-cleared',
] as const;
const attemptRows = [
  'native-get',
  'native-post',
  'async-candidate',
  'form-evidence',
  'form-evidence-late',
  'form-evidence-missing',
  'form-matched',
  'form-consumed',
  'target-context-waiting',
  'transfer-applied',
  'attempt-refused',
  'attempt-expired',
  'attempt-reset',
  'attempt-open',
  'exchange-post',
  'exchange-response',
  'exchange-finished',
  'exchange-return',
  'exchange-matched',
  'exchange-part-missing',
] as const;
const documentRows = [
  'manual-missing',
  'manual-after-slice',
  'binding-context-unavailable',
  'navigation-requested',
  'navigation-start',
  'navigation-without-candidate',
  'document-request',
  'document-redirect',
  'confirmation-waiting',
  'confirmation-unavailable',
  'confirmation-slice',
  'confirmation-inputs',
  'confirmation-result',
] as const;
const decisions = {
  'document-redirect': httpClasses,
  'exchange-response': httpClasses,
  'attempt-open': waitingFor,
  'exchange-part-missing': ['exchange-part-missing'],
  'attempt-refused': refusalReasons,
  'attempt-expired': expiryReasons,
  'attempt-reset': resetReasons,
  'confirmation-inputs': confirmationReasons,
  'confirmation-result': confirmationReasons,
} as const;

type Member<Values extends readonly unknown[]> = Values[number];
type DiagnosticReason = Member<
  | typeof globalRows
  | typeof contextRows
  | typeof lifecycleRows
  | typeof attemptRows
  | typeof documentRows
>;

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
} as const satisfies Record<
  string,
  { rows: readonly DiagnosticReason[]; values: readonly string[]; maximum?: number }
>;

export type LoginDiagnosticDetails = typeof diagnosticDetails;
type DiagnosticDetails = {
  readonly [Key in keyof LoginDiagnosticDetails]?:
    | Member<LoginDiagnosticDetails[Key]['values']>
    | (LoginDiagnosticDetails[Key] extends { maximum: number } ? number : never);
};

export type LoginDiagnostic = Readonly<{
  reason: DiagnosticReason;
  document?: number;
  context?: number;
  scope?: Member<typeof scopes>;
  attempt?: number;
  direct?: Member<typeof effects>;
  transfer?: Member<typeof effects>;
  activeLogin?: Member<typeof presence>;
  directCurrent?: Member<typeof presence>;
  transferCurrent?: Member<typeof presence>;
  decision?: Member<(typeof decisions)[keyof typeof decisions]>;
  result?: Member<typeof results>;
}> &
  DiagnosticDetails;
type DiagnosticTrace = LoginDiagnostic &
  Readonly<{
    level: 'debug';
    code: 'preparation-trace';
    operation: 'login-diagnostic';
    outcome: 'ok';
    sequence: number;
  }>;
export type PreparationTrace = Trace | DiagnosticTrace;

function includes<const Values extends readonly string[]>(
  values: Values,
  value: unknown,
): value is Member<Values> {
  return values.some((item) => item === value);
}

function loginDiagnostic(fields: PropertyDescriptorMap): DiagnosticTrace | undefined {
  const reason: unknown = fields.reason?.value;
  const global = includes(globalRows, reason);
  const contextual = includes(contextRows, reason);
  const lifecycle = includes(lifecycleRows, reason);
  const attempt = includes(attemptRows, reason);
  if (!global && !contextual && !lifecycle && !attempt && !includes(documentRows, reason)) return;
  if (
    fields.level?.value !== 'debug' ||
    fields.code?.value !== 'preparation-trace' ||
    fields.outcome?.value !== 'ok'
  )
    return;

  const required = new Set(['level', 'code', 'operation', 'outcome', 'reason', 'sequence']);
  const optional = new Set<string>();
  if (!global) required.add('document');
  if (
    contextual ||
    reason === 'context-destroyed' ||
    reason === 'observer-resumed' ||
    reason === 'observer-restored' ||
    (reason === 'frame-detached' &&
      (Object.hasOwn(fields, 'context') || Object.hasOwn(fields, 'scope')))
  ) {
    required.add('context').add('scope');
  }
  if (lifecycle) required.add('direct').add('transfer');
  if (attempt) required.add('attempt');
  if (
    reason === 'document-commit' ||
    reason === 'navigation-requested' ||
    reason === 'navigation-start' ||
    reason === 'document-request' ||
    reason === 'document-redirect'
  )
    optional.add('attempt');

  for (const [key, detail] of Object.entries(diagnosticDetails)) {
    if (!Object.hasOwn(fields, key)) continue;
    if (!includes(detail.rows, reason)) return;
    const value: unknown = fields[key].value;
    if (
      !includes(detail.values, value) &&
      !(
        'maximum' in detail &&
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        value <= detail.maximum
      )
    )
      return;
    if (key === 'nativeGetRegistration' && !Object.hasOwn(fields, 'attempt')) return;
    optional.add(key);
  }

  const inputs = reason === 'confirmation-inputs';
  const result = reason === 'confirmation-result';
  if (inputs) required.add('activeLogin').add('directCurrent').add('transferCurrent');
  if (result) required.add('result');
  if (Object.hasOwn(decisions, reason)) {
    const needsDecision = inputs
      ? ['activeLogin', 'directCurrent', 'transferCurrent'].some(
          (key) => fields[key]?.value === 'unavailable',
        )
      : !result || fields.result?.value !== 'ok';
    if (needsDecision) required.add('decision');
  }
  if ([...required].some((key) => !Object.hasOwn(fields, key))) return;
  for (const key of Reflect.ownKeys(fields)) {
    if (
      typeof key !== 'string' ||
      (!required.has(key) && !optional.has(key)) ||
      !Object.hasOwn(fields[key], 'value')
    )
      return;
    const value: unknown = fields[key].value;
    if (key === 'sequence' || key === 'document' || key === 'context' || key === 'attempt') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return;
    } else if (key === 'scope' && !includes(scopes, value)) return;
    else if ((key === 'direct' || key === 'transfer') && !includes(effects, value)) return;
    else if (
      (key === 'activeLogin' || key === 'directCurrent' || key === 'transferCurrent') &&
      !includes(presence, value)
    )
      return;
    else if (key === 'result' && !includes(results, value)) return;
    else if (key === 'decision' && !includes(decisions[reason as keyof typeof decisions], value))
      return;
  }
  return Object.freeze(
    Object.fromEntries(Object.entries(fields).map(([key, descriptor]) => [key, descriptor.value])),
  ) as DiagnosticTrace;
}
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

function validate(value: unknown): PreparationTrace | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const fields = Object.getOwnPropertyDescriptors(value);
  if (fields.operation?.value === 'login-diagnostic') return loginDiagnostic(fields);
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
