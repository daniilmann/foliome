const operations = [
  'source-chrome',
  'source-context',
  'source-page',
  'source-network',
  'source-collector',
  'source-navigation',
  'source-response',
  'source-frame',
  'source-child',
  'source-session',
  'login-confirmation',
  'login-document',
  'login-structure',
  'login-snapshot',
  'login-policy',
  'boundary-observation',
  'boundary-permissions',
  'boundary-home',
  'boundary-app',
  'boundary-data',
  'boundary-channel',
  'boundary-socket',
  'boundary-admin',
  'boundary-pf',
  'worker-launch',
  'worker-exit',
  'channel-open',
  'current_task',
  'snapshot',
  'readText',
] as const;
const outcomes = ['start', 'ok', 'pending', 'refused', 'failed', 'closed'] as const;
const reasons = [
  'snapshot-invalid',
  'structure-limit',
  'evaluation',
  'exit-before-call',
  'exit-before-read',
  'setup-page',
  'setup-bypass',
  'setup-fetch',
  'setup-attach',
  'setup-resume',
  'message-invalid',
  'blocked',
  'protocol-unavailable',
  'session-revoked',
  'session-unavailable',
  'stale',
  'unsupported',
  'blocked-payment',
  'blocked-change',
  'unclassified',
  'secret-field',
  'not-declared',
  'limit',
  'hidden',
  'disabled',
  'foreign-frame',
  'ambiguous',
  'not-found',
  'invalid-params',
  'method-not-found',
  'not-initialized',
  'target-shared-worker',
  'target-service-worker',
  'target-page',
  'target-other',
  'frame-mismatch',
  'unexpected-origin',
  'stale-document',
  'missing-context',
  'closed-shadow',
  'coverage-invalid',
  'transport',
  'timeout',
  'nonzero-exit',
  'exit-unknown',
  'internal',
  'busy',
  'refused',
  'unavailable',
  'rejected',
  'setup',
  'session-closed',
  'http-1xx',
  'http-2xx',
  'http-3xx',
  'http-4xx',
  'http-5xx',
  'http-other',
  'request-failed',
] as const;
export type Trace = Readonly<{
  level: 'debug' | 'error';
  code: 'preparation-trace';
  operation: (typeof operations)[number];
  outcome: (typeof outcomes)[number];
  reason?: (typeof reasons)[number];
  elapsedMs?: number;
  exitCode?: number;
}>;
function validate(value: unknown): Trace | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const fields = Object.getOwnPropertyDescriptors(value);
  if (
    Reflect.ownKeys(fields).some(
      (key) =>
        typeof key !== 'string' ||
        !['level', 'code', 'operation', 'outcome', 'reason', 'elapsedMs', 'exitCode'].includes(
          key,
        ) ||
        !Object.hasOwn(fields[key], 'value'),
    )
  )
    return undefined;
  const { level, code, operation, outcome, reason, elapsedMs, exitCode } = Object.fromEntries(
    Object.entries(fields).map(([key, descriptor]) => [key, descriptor.value]),
  );
  if (
    (level !== 'debug' && level !== 'error') ||
    code !== 'preparation-trace' ||
    !operations.some((item) => item === operation) ||
    !outcomes.some((item) => item === outcome) ||
    (Object.hasOwn(fields, 'reason') && !reasons.some((item) => item === reason)) ||
    (Object.hasOwn(fields, 'elapsedMs') &&
      (typeof elapsedMs !== 'number' || !Number.isSafeInteger(elapsedMs) || elapsedMs < 0)) ||
    (Object.hasOwn(fields, 'exitCode') &&
      (operation !== 'worker-exit' ||
        typeof exitCode !== 'number' ||
        !Number.isInteger(exitCode) ||
        exitCode < 0 ||
        exitCode > 255))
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
  } as Trace;
}
export declare const validatePreparationTrace: typeof validate;
declare const exports: { validatePreparationTrace: typeof validate };
exports.validatePreparationTrace = validate;
