type LoginPolicy = { authOrigin: string; manualLoginActive: () => boolean };

function httpsOrigin(raw: string): string | undefined {
  const authority = /^https:\/\/([^/?#\\]+)(?:[/?#]|$)/i.exec(raw)?.[1];
  if (!authority || authority.includes('@')) return;
  const address = URL.parse(raw);
  if (address?.protocol === 'https:' && !address.username && !address.password)
    return address.origin;
}

function configuredLoginOrigin(value: unknown, sourceOrigin: string): string | undefined {
  if (
    typeof value === 'string' &&
    httpsOrigin(value) === value &&
    value !== sourceOrigin &&
    !new URL(value).port
  )
    return value;
}

function allowsDocumentOrigin(
  destination: string,
  sourceOrigin: string,
  main: boolean,
  login?: LoginPolicy,
): boolean {
  if (login && destination === login.authOrigin) return main && login.manualLoginActive();
  return !main || destination === sourceOrigin;
}

export type { LoginPolicy };
export declare const httpsRequestOrigin: typeof httpsOrigin;
export declare const parseLoginOrigin: typeof configuredLoginOrigin;
export declare const allowsSourceDocument: typeof allowsDocumentOrigin;
declare const exports: {
  httpsRequestOrigin: typeof httpsOrigin;
  parseLoginOrigin: typeof configuredLoginOrigin;
  allowsSourceDocument: typeof allowsDocumentOrigin;
};
exports.httpsRequestOrigin = httpsOrigin;
exports.parseLoginOrigin = configuredLoginOrigin;
exports.allowsSourceDocument = allowsDocumentOrigin;
