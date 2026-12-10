type Shape = 'tools' | 'additional_tools' | 'legacy';
type Event =
  | { kind: 'checkpoint'; value: string; missingReason?: string }
  | { kind: 'exit'; shape: Shape; code: number }
  | { kind: 'runtime'; shape: Shape }
  | { kind: 'catalog' }
  | { kind: 'output'; shape: Exclude<Shape, 'legacy'> };
type Subcase = { name: string; events: Event[] };
type Expectations = { root: Event[]; subcases: Subcase[] };

const installationSteps = ['preparation', 'final'];
const phases = ['before', 'after'];
const installationCases = new Set(Array.from({ length: 11 }, (_, i) => '5.' + (i + 6)));
const checkpoint = (value: string): Event => ({ kind: 'checkpoint', value });
const verified = checkpoint('verified-installation-fixture');
const completedAsyncReturn = checkpoint(
  'approved-async-post-finished-and-return-before-confirmation',
);
const denied = (family: 'local' | 'source', tools: string[]) =>
  tools.map((tool) => checkpoint(`closed-${family}-effect tool=${tool}`));
const branch = (names: string[], events: Event[] = []): Subcase[] =>
  names.map((name) => ({ name, events }));
const archive = (shape: Shape, name: string, extra: Event[]): Subcase => ({
  name,
  events: [
    { kind: 'runtime', shape },
    { kind: 'exit', shape, code: 0 },
    checkpoint('archive-worker-revoked shape=' + shape),
    checkpoint('archive-worker-process-group-released shape=' + shape),
    ...extra,
  ],
});
const direct = (shape: Exclude<Shape, 'legacy'>, name: string) =>
  archive(shape, name, [
    { kind: 'output', shape },
    ...(shape === 'tools' ? [{ kind: 'catalog' } as const] : []),
    checkpoint('archived-cli-three-correlated-receipts shape=' + shape),
    checkpoint('archive-mcp-discovery shape=' + shape),
    checkpoint('archive-worker-sqlite-ui shape=' + shape),
  ]);

const subcases: Record<string, Subcase[]> = {
  '8.2': branch([
    'failed and unreached observations',
    'an unreached required check alone gates the release',
    'all required observations reached',
    'production reporter binds evidence to its branch',
    'verified final installer observations remain independent of missing historical source',
    'required suite omissions need exact independent evidence',
    'documents metadata grants no official execution and missing source stays blocked',
  ]),
  '5.5': [
    ...branch([
      'archive observation and a detached signature at the test port',
      'installed executable has a separate upper bound',
    ]),
    ...branch(
      ['native publisher and executable on the pinned arm64 release'],
      [checkpoint('arm64-node-executable'), checkpoint('arm64-codex-executable')],
    ),
  ],
  '5.6': branch(['prepared', 'final'], [verified]),
  '5.8': [
    ...branch(
      ['post-write change with an intact target'],
      [verified, checkpoint('installed-worker-readback-refused-and-compensated')],
    ),
    ...branch(
      ['matching installed bytes'],
      [verified, checkpoint('installed-worker-readback-and-decision')],
    ),
    ...branch(
      ['rejects separately changed installed bytes at the production read-back port'],
      [verified],
    ),
  ],
  '5.9': branch(installationSteps, [verified]),
  '5.10': branch(installationSteps, [verified]),
  '5.11': branch(
    installationSteps.flatMap((step) =>
      [' without migration', ' with migration'].map((suffix) => step + suffix),
    ),
    [verified],
  ),
  '5.12': branch(
    installationSteps.flatMap((step) =>
      phases.flatMap((phase) =>
        ['target', 'source', 'none'].map((kind) => [step, phase, kind].join(' ')),
      ),
    ),
    [verified],
  ),
  '5.13': branch(
    installationSteps.flatMap((step) => ['normal', ...phases].map((phase) => step + ' ' + phase)),
    [
      {
        kind: 'checkpoint',
        value: 'rollback-migration-effects apply=0 mark=0',
        missingReason: 'rollback-migration-observation-missing',
      },
      verified,
      checkpoint('rollback-exact-repeat-preserved-base-and-data'),
    ],
  ),
  '5.14': [
    ...branch(
      [
        'foreign origin workflow',
        'protected receipt with a different planner digest',
        'staged archive differs from the observed release archive',
        'unexpected worker bytes in the generated plan',
      ],
      [verified],
    ),
    ...branch(
      ['installed worker differs after a correct write'],
      [verified, checkpoint('installed-worker-readback-refused-and-compensated')],
    ),
  ],
  '5.15': branch(
    ['boot evidence from the previous boot', 'another target while an exact pair is pending'],
    [verified],
  ),
  '5.16': branch(['update', 'previous'], [verified]),
  '5.17': [
    ...branch(
      ['matching installed bytes'],
      [checkpoint('installed-worker-readback-before-decision')],
    ),
    ...branch(
      ['different installed bytes'],
      [checkpoint('installed-worker-replacement-refused-before-decision')],
    ),
  ],
  '6.3': [
    direct('tools', 'declarations in tools'),
    direct('additional_tools', 'declarations in input additional_tools including discovery'),
  ],
  '6.4': [
    archive('legacy', 'stock legacy Code Mode without host', [
      checkpoint('archived-cli-hostless-rejection'),
      checkpoint('legacy-host-refusal'),
    ]),
  ],
  '6.5': branch(['text output with exit zero and no called tools', 'discovery only']),
  '6.6': branch(
    [
      'empty tools list',
      'empty tool result',
      'malformed result envelope',
      'denied MCP result',
      'invalid call metadata',
    ],
    [checkpoint('selected-mcp-reply-received')],
  ),
  '6.7': [
    ...branch(
      ['stock worker selects a declared built-in via local Responses'],
      [
        { kind: 'runtime', shape: 'additional_tools' },
        { kind: 'exit', shape: 'additional_tools', code: 0 },
        checkpoint('archive-built-in-receipt-and-separate-mcp-inventory'),
        checkpoint('archive-worker-process-group-released shape=additional_tools'),
      ],
    ),
    ...branch(
      ['local operation families stay outside the active MCP inventory'],
      denied('local', ['shell', 'read_file', 'write_file', 'fetch', 'list_connectors']),
    ),
  ],
  '6.9': [
    ...branch(
      [
        'approved fetch return: response-callback',
        'approved fetch return: page-timer',
        'approved fetch return: direct stopPropagation',
      ],
      [completedAsyncReturn],
    ),
    ...branch(
      [
        'approved fetch return: delegated submit',
        'approved fetch return: delegated stopPropagation',
      ],
      [completedAsyncReturn, checkpoint('delegated-form-return-confirmed')],
    ),
    ...branch(
      ['approved fetch return: review pause'],
      [completedAsyncReturn, checkpoint('first-owner-confirmation-after-review-pause')],
    ),
    ...branch(
      ['approved fetch return: fragment'],
      [completedAsyncReturn, checkpoint('fragment-confirmed-on-committed-loader')],
    ),
    ...branch([
      'approved redirect and return via current document',
      'approved fetch return: same-document',
      'early confirmation on the agreed login origin',
      'foreign https redirect',
      'foreign https redirect after manual login submission',
      'former login origin after confirmation',
      'same URL new document during confirmation',
      'document context disappears during confirmation',
    ]),
  ],
  '6.10': branch([
    'confirmation before input',
    'confirmation with password still visible',
    'password requested again',
    'one-time code requested again',
  ]),
  '6.11': branch(
    ['navigation deadline', 'HTTP 503', 'TLS handshake error'],
    [checkpoint('specified-browser-navigation-failure')],
  ),
  '6.12': branch([
    'stale observation after a same-URL document change',
    'confirmation adapter rejects a foreign frame, origin and session',
  ]),
  '6.13': [
    ...branch(
      ['manual navigation, page message, missing form and timer without input'],
      [checkpoint('manual-navigation-message-and-timer')],
    ),
    ...branch(['one trusted confirmation of current manual input']),
  ],
  '6.15': [
    ...branch(
      ['6.15 active-login', '6.15 manual-not-current', '6.15 active-login-and-manual-not-current'],
      [checkpoint('confirmation-waiting-reason-logged')],
    ),
    ...branch(['6.15 one confirmation after current manual input']),
  ],
  '6.16': [
    ...branch(
      ['6.16 waiting-navigation', '6.16 waiting-login-origin'],
      [checkpoint('confirmation-waiting-reason-logged')],
    ),
    ...branch(
      ['6.16 committed transition remains pending without current evidence'],
      [checkpoint('committed-navigation-remains-waiting')],
    ),
  ],
  '7.3': [
    ['snapshot construction', 'snapshot-build'],
    ['snapshot storage', 'snapshot-store'],
    ['active filter after outcome', 'snapshot-filter'],
  ].map(([name, reason]) => ({
    name,
    events: [
      checkpoint('durable-outcome-before-' + reason),
      checkpoint('consumed-reference-stale-with-fresh-protected-snapshot'),
    ],
  })),
  '7.4': branch(
    ['drop before broker write', 'drop after write before client receipt'],
    [checkpoint('durable-read-without-client-receipt')],
  ),
  '7.5': branch(['verdict', 'outcome', 'navigation without MCP', 'non-GET without MCP']),
  '7.6': branch([
    'unsupported method',
    'unsupported option',
    'old snapshot',
    'changed node',
    'classifier refusal',
  ]),
  '7.7': branch(['verdict pending', 'outcome pending', 'publication pending']).map(({ name }) => ({
    name,
    events: [checkpoint('revoked-' + name.replaceAll(' ', '-'))],
  })),
  '7.8': branch(
    ['prior exit zero', 'prior nonzero exit', 'prior signal exit'],
    [checkpoint('late-exit-stale-fresh-and-revocation')],
  ),
};

function expectations(id: string): Expectations {
  const root: Record<string, Event[]> = {
    '5.7': [verified],
    '6.14': denied('source', ['click', 'fill', 'goto', 'download', 'enterSecret', 'evaluate']),
    '7.2': [checkpoint('correlated-receipt-and-revocation')],
    '7.10': [checkpoint('source-snapshot-stale-refusal-stdout-stderr-exit')],
  };
  return {
    root: root[id] ?? [],
    subcases: subcases[id] ?? [],
  };
}

export type { Expectations, Event, Shape };
export declare const expectedEvents: typeof expectations;
export declare const exactTransitionCases: ReadonlySet<string>;
module.exports = { expectedEvents: expectations, exactTransitionCases: installationCases };
