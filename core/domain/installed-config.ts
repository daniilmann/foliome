function exact<Key extends string>(
  value: unknown,
  keys: readonly Key[],
): value is Record<Key, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

const sourceFields = ['url', 'sessionId', 'sourceId', 'accessId', 'instruction'] as const;
type Source = Record<(typeof sourceFields)[number], string>;

function isSource(value: unknown): value is Source {
  return (
    exact(value, sourceFields) &&
    Object.values(value).every(
      (v) =>
        typeof v === 'string' &&
        v.length > 0 &&
        v.length <= 4096 &&
        !/[\u0000-\u001f\u007f]/.test(v),
    )
  );
}

function parseSource(value: unknown): Source {
  if (!isSource(value)) throw Error('owner-config');
  if (!sourceUrl(value.url)) throw Error('owner-config');
  return value;
}

function sourceUrl(raw: string): URL | undefined {
  if (/[\u0000-\u001f\u007f]/.test(raw)) return;
  const authority = /^https:\/\/([^/?#\\]+)(?:[/?#]|$)/i.exec(raw)?.[1];
  if (!authority || authority.includes('@')) return;
  const url = URL.parse(raw);
  if (url?.protocol === 'https:' && url.hostname && !url.port && !url.hash) return url;
}

function parse(value: unknown): { source: Source; executorUid: number } {
  if (
    !exact(value, ['source', 'executorUid']) ||
    typeof value.executorUid !== 'number' ||
    !Number.isSafeInteger(value.executorUid) ||
    value.executorUid <= 0
  )
    throw Error('owner-config');
  return { source: parseSource(value.source), executorUid: value.executorUid };
}

export declare const parseInstalledConfig: typeof parse;
export declare const parseInstalledSource: typeof parseSource;
export declare const parseInstalledSourceUrl: typeof sourceUrl;
declare const exports: {
  parseInstalledConfig: typeof parse;
  parseInstalledSource: typeof parseSource;
  parseInstalledSourceUrl: typeof sourceUrl;
};
exports.parseInstalledConfig = parse;
exports.parseInstalledSource = parseSource;
exports.parseInstalledSourceUrl = sourceUrl;
