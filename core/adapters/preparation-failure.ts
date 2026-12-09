const preparationFailureCodes = [
  'source-frame-changed',
  'source-target-unsupported',
  'source-target-message',
  'source-target-setup',
  'source-session-closed',
  'source-window-closed',
  'source-navigation-timeout',
  'source-http-error',
  'source-tls-error',
  'source-origin-refused',
  'source-load-failed',
  'login-document-check',
  'login-structure-check',
  'login-snapshot-check',
  'login-policy-check',
  'login-observation-failed',
] as const;

export type PreparationFailure = (typeof preparationFailureCodes)[number];
export declare const failureCodes: typeof preparationFailureCodes;
declare const exports: { failureCodes: typeof preparationFailureCodes };
exports.failureCodes = preparationFailureCodes;
