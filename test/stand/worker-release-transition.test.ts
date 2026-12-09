const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const child: typeof import('node:child_process') = require('node:child_process');
const { createHash }: typeof import('node:crypto') = require('node:crypto');
const { EventEmitter }: typeof import('node:events') = require('node:events');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { dirname, join, resolve }: typeof import('node:path') = require('node:path');
const { DatabaseSync }: typeof import('node:sqlite') = require('node:sqlite');
const { deserialize }: typeof import('node:v8') = require('node:v8');
const { PassThrough }: typeof import('node:stream') = require('node:stream');
const { gzipSync }: typeof import('node:zlib') = require('node:zlib');
type TestContext = import('node:test').TestContext;
type DatabaseSync = import('node:sqlite').DatabaseSync;
type ExecOptions = import('node:child_process').ExecFileSyncOptions;
type SpawnOptions = import('node:child_process').SpawnOptions;

const exec = child.execFileSync;
const root = '/Library/Application Support/Foliome';
const workerPath = join(root, 'executor/root/launch');
const planner = 'base/system-install-layout.js';
const originalBase = '65ee175bf8843234ff1eded46d7bada244d48835';
const original = 'c8f7a2674a6abcba01dea13912c0b9bc70c05493';
const prepared = '2'.repeat(40);
const final = '3'.repeat(40);
const foreign = '4'.repeat(40);
const boot = '00000000-0000-0000-0000-000000000001';
const admin = join(root, '.install');
const node = join(root, 'base/node');
const pending = join(admin, 'pending.json');
const fence = join(root, '.update-pending');
const authority = join(root, 'installation-release.json');
const bootFile = join(root, 'pf-boot.json');
const proofSha = originalBase;
const guid = '00000000-0000-0000-0000-000000000503';
const setting = ', omit_tools_from=["code_mode","deferred"]';
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const integrity = (bytes: Buffer) =>
  'sha512-' + createHash('sha512').update(bytes).digest('base64');
const asBlob = (bytes: Buffer) =>
  createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex');
const workspace = join(__dirname, '../..');
const { isReleaseCheckPath } = require('../../core/domain/release.ts') as {
  isReleaseCheckPath(file: string): boolean;
};
const pins = Object.fromEntries(
  exec('/usr/bin/git', ['-C', workspace, 'ls-tree', '-r', original], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .flatMap((line) => {
      const [, blob, file] = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(line) ?? [];
      return file && isReleaseCheckPath(file) ? [[file, blob]] : [];
    }),
);

type State = { current: string; previous: string | null };
type Handoff = State & {
  kind: 'update' | 'previous';
  sha: string;
  version: string;
  fromVersion: string;
  workflow: { id: number; runId: number; attempt: number };
  password: boolean;
};
type PlannedFile = {
  path: string;
  uid: number;
  gid: number;
  mode: number;
  content: string;
  acl?: string[];
};
type Plan = {
  paths: { root: string };
  files: PlannedFile[];
  directories: { path: string; uid: number; mode: number; acl: string[] }[];
};
type Planner = (input: unknown) => { ok: true; plan: Plan } | { ok: false };
type Payload = { files: { path: string; hash: string; bytes: Buffer; mode: number }[] };

const { planInstalledSystemInstall } = require('../../base/system-install-layout.js') as {
  planInstalledSystemInstall: Planner;
};
const { readMarker, commitActivation, exclusive } = require('../../base/activation-state.js') as {
  readMarker(file: string, recover?: boolean): State;
  commitActivation(db: DatabaseSync, selection: Handoff, target: string): void;
  exclusive: (file: string, work: () => Promise<void>) => Promise<void>;
};
const { encodeInstallationRelease, initialProofSha256, keySetSha256, receiptDigest } =
  require('../../base/installation-release.js') as {
    encodeInstallationRelease(info: object): string;
    initialProofSha256(sha: string, keys: string, workflow: Handoff['workflow']): string;
    keySetSha256(keys: Record<string, string>): string;
    receiptDigest(files: Record<string, string>): string;
  };

const originals = { ...fs };

async function put(file: string, bytes: string | Buffer, mode = 0o600) {
  await originals.mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await originals.writeFile(file, bytes, { mode });
  await originals.chmod(file, mode);
}

function publicKey(byte: number) {
  return (
    'ssh-ed25519 ' +
    Buffer.concat([
      Buffer.from('0000000b7373682d6564323535313900000020', 'hex'),
      Buffer.alloc(32, byte),
    ]).toString('base64')
  );
}

function tar(files: Record<string, Buffer>) {
  const members: Buffer[] = [];
  for (const [name, bytes] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'ascii');
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000000\0', 136);
    header.fill(32, 148, 156);
    header.write('0', 156);
    header.write('ustar\0' + '00', 257);
    header.write(
      header
        .reduce((sum, byte) => sum + byte, 0)
        .toString(8)
        .padStart(6, '0') + '\0 ',
      148,
    );
    members.push(header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...members, Buffer.alloc(1024)]));
}

const dependencies = { 'playwright-core': '1.64.1' };
const pkg = Buffer.from('{"name":"playwright-core","version":"1.64.1"}\n');
const nodeBytes = Buffer.from('synthetic runtime\n');
const codexBytes = Buffer.from('synthetic worker runtime\n');
const helperBytes = Buffer.from('synthetic PF helper\n');
const archives = {
  node: tar({ 'node-v26.13.1-darwin-arm64/bin/node': nodeBytes }),
  codex: tar({ 'codex-aarch64-apple-darwin': codexBytes }),
  playwrightCore: tar({ 'package/package.json': pkg }),
  pfHelper: helperBytes,
};

const baselineManifest = JSON.parse(
  exec('/usr/bin/git', ['-C', workspace, 'show', original + ':release/manifest.json'], {
    encoding: 'utf8',
  }),
) as {
  version: string;
  node: { version: string; sha256: string };
  codex: { version: string; sha256: string; url: string };
  playwrightCore: { version: string; integrity: string };
  pfHelper: { sha256: string };
};
const oldPlanner = exec('/usr/bin/git', ['-C', workspace, 'show', originalBase + ':' + planner]);
const prepInstaller = exec('/usr/bin/git', [
  '-C',
  workspace,
  'show',
  original + ':base/install-production.js',
]);
const finalPlanner = () => {
  const path = join(workspace, planner);
  return originals
    .readFile(path)
    .then((bytes) =>
      bytes.equals(oldPlanner)
        ? Buffer.from(
            oldPlanner
              .toString()
              .replace('required = true } }', 'required = true' + setting + ' } }'),
          )
        : bytes,
    );
};
const trusted = [
  'activation-state.js',
  'first-install.js',
  'installation-release.js',
  'install-owner.js',
  'install-platform.js',
  'install-production.js',
  'install-root.js',
  'install-transaction.js',
  'launch',
  'launcher.js',
  'pf-reference.js',
  'publisher-verification.js',
  'read-release-file.pl',
  'release-materialization.js',
  'release-observation.js',
  'release-origin.js',
  'release-pipeline.js',
  'system-install-layout.js',
].map((name) => 'base/' + name);
const aliases: Record<string, string> = {
  'base/bootstrap-root.pl': 'bootstrap-root.pl',
  'core/domain/release.ts': 'base/release-policy.ts',
  'core/domain/installed-config.ts': 'base/installed-config.ts',
};
async function rootStand(t: TestContext) {
  const directory = await originals.realpath(
    await originals.mkdtemp(join(tmpdir(), 'worker-release-')),
  );
  async function cleanup() {
    t.mock.restoreAll();
    await originals.rm(directory, { recursive: true, force: true });
  }
  t.after(cleanup);
  const owner = { uid: 501, gid: 20, home: join(directory, 'owner') };
  const agent = { uid: 503, gid: 20, guid, name: 'executor', home: join(directory, 'agent') };
  const keys = { owner: publicKey(1), launch: publicKey(2), host: publicKey(3), dev: publicKey(4) };
  const data = join(owner.home, 'Library/Application Support/Foliome/data');
  const dbPath = join(data, 'core.db');
  const stagePath = (sha: string) => join(data, 'install-staging', sha);
  const updates = join(data, 'updates');
  const archive = archives;
  const system = join(directory, 'system');
  const physical = (file: string) => {
    assert.equal(file, resolve(file));
    if (file === directory || file.startsWith(directory + '/')) return file;
    if (file === '/' || directory.startsWith(file + '/')) return system;
    assert.ok(
      ['/Library/', '/private/etc/'].some((prefix) => file.startsWith(prefix)),
      'unexpected system path',
    );
    return join(system, file);
  };
  const read = (file: string) => originals.readFile(physical(file));
  const lstat = (file: string) => originals.lstat(physical(file));
  const json = async (file: string) => JSON.parse((await read(file)).toString());
  const exists = async (file: string) =>
    lstat(file).then(
      () => true,
      (error) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      },
    );
  const planInput = (sha: string) => ({
    sha,
    owner,
    agent,
    keys,
    runtime: { node: baselineManifest.node.version, codex: baselineManifest.codex.version },
  });
  const expectedPlan = (sha: string, direct: boolean) => {
    const result = planInstalledSystemInstall(planInput(sha));
    assert.ok(result.ok);
    const plan = result.plan;
    const worker = plan.files.find((file) => file.path === workerPath);
    assert.ok(worker);
    const legacy = worker.content.replace(setting, '');
    const expected = legacy.replace(
      'required = true } }',
      'required = true' + (direct ? setting : '') + ' } }',
    );
    assert.equal(expected.includes(setting), direct);
    return { plan, worker: { ...worker, content: expected } };
  };
  const version = (sha: string) =>
    ({
      [original]: '1.0.25',
      [prepared]: '1.0.26',
      [final]: '1.0.27',
      [foreign]: '1.0.28',
    })[sha]!;
  const workflow = (sha: string) => ({
    id: 11,
    runId: 20 + Number(version(sha).split('.')[2]),
    attempt: 1,
  });
  const stages = new Map<string, Awaited<ReturnType<typeof stage>>>();
  async function stage(sha: string) {
    const stagingDir = stagePath(sha);
    const pre = sha === original;
    const manifest = {
      ...baselineManifest,
      schema: 'foliome-release/1',
      version: version(sha),
      node: { ...baselineManifest.node, sha256: digest(archive.node) },
      codex: { ...baselineManifest.codex, sha256: digest(archive.codex) },
      playwrightCore: {
        ...baselineManifest.playwrightCore,
        integrity: integrity(archive.playwrightCore),
      },
      pfHelper: { sha256: digest(archive.pfHelper) },
      rootChange: !pre,
      baseChange: !pre,
      securityFix: null,
      securityNarrowing: null,
    };
    const files: Record<string, Buffer> = {
      'release/manifest.json': Buffer.from(JSON.stringify(manifest)),
      'package.json': Buffer.from(
        JSON.stringify({ name: 'fixture', version: version(sha), dependencies }),
      ),
      'core/system-entrypoint.ts': Buffer.from('// synthetic entrypoint\n'),
    };
    for (const name of [...trusted, ...Object.keys(aliases)]) {
      files[name] =
        name === planner
          ? sha === final
            ? await finalPlanner()
            : oldPlanner
          : name === 'base/install-production.js'
            ? pre
              ? prepInstaller
              : await originals.readFile(join(workspace, name))
            : await originals.readFile(join(workspace, name));
    }
    // Before the writing role changes the installer, give the prepared base its own tree.
    if (!pre && files['base/install-production.js'].equals(prepInstaller))
      files['base/install-production.js'] = Buffer.concat([
        prepInstaller,
        Buffer.from('\n// synthetic prepared release\n'),
      ]);
    for (const [name, bytes] of Object.entries(files)) await put(join(stagingDir, name), bytes);
    for (const [name, bytes] of Object.entries(archive))
      await put(join(stagingDir, '.release-artifacts', name), bytes);
    for (const [name, key] of Object.entries(keys))
      if (name !== 'host') await put(join(stagingDir, '.install-keys', name + '.pub'), key);
    const tree = Object.entries(files).map(([path, bytes]) => ({
      path,
      mode: '100644',
      blobSha: asBlob(bytes),
      sha256: digest(bytes),
    }));
    const packagePins = { 'package.json': { mode: '100644', sha256: digest(pkg) } };
    return {
      ok: true,
      sha,
      version: version(sha),
      stagingDir,
      tree,
      files,
      manifest,
      checks: 'pinned',
      pfHelperSha256: digest(archive.pfHelper),
      workflow: workflow(sha),
      pinnedCheckBlobs: pins,
      archive: {
        sha256: digest(archive.playwrightCore),
        integrity: integrity(archive.playwrightCore),
        files: packagePins,
      },
    };
  }
  const state = () => readMarker(dbPath, true);
  function seedDb(selected: State) {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE activation_state (id INTEGER PRIMARY KEY, current_sha TEXT, previous_sha TEXT) STRICT;
        CREATE TABLE fixture_data (value TEXT NOT NULL) STRICT;
        INSERT INTO fixture_data VALUES ('synthetic');
        CREATE TABLE migration_marks (target TEXT PRIMARY KEY) STRICT;`);
      db.prepare('INSERT INTO activation_state VALUES (1, ?, ?)').run(
        selected.current,
        selected.previous,
      );
    } finally {
      db.close();
    }
  }
  function dataState() {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return {
        values: db
          .prepare('SELECT value FROM fixture_data ORDER BY rowid')
          .all()
          .map((row) => row.value),
        marks: db
          .prepare('SELECT target FROM migration_marks ORDER BY target')
          .all()
          .map((row) => row.target),
      };
    } finally {
      db.close();
    }
  }
  const acl = new Map<string, string[]>();
  const runtime = {
    node: digest(nodeBytes),
    codex: digest(codexBytes),
    pfHelper: digest(archive.pfHelper),
  };
  const rules = { enabled: true, rules: 'synthetic anchor', tables: {} };
  let failSettlement = false;
  let seeInitial: (() => Promise<void>) | undefined;
  let seeDecision: (() => Promise<void>) | undefined;
  let afterDecision: (() => Promise<void>) | undefined;
  let afterWrite: (() => Promise<void>) | undefined;
  let observedTarget: string | undefined;
  let boundaries = 0;
  let commits = 0;
  let reads = 0;
  let decisionError: unknown;

  async function seedProof(sha: string, previous: string, acceptedInitial = proofSha) {
    const selected = stages.get(sha)!;
    const files = Object.fromEntries(selected.tree.map((entry) => [entry.path, entry.sha256]));
    await put(join(data, 'accepted', sha + '.json'), JSON.stringify({ sha, files }));
    await put(
      join(updates, sha + '.json'),
      JSON.stringify({
        checks: 'pinned',
        workflow: selected.workflow,
        initialSha: acceptedInitial,
        runtime: { ...runtime, planner: files[planner] },
        receipt: receiptDigest(files),
        previous,
      }),
    );
  }
  async function seedBase(
    installed: string,
    candidate: typeof original | typeof prepared | typeof final,
  ) {
    const selected = stages.get(candidate)!;
    for (const name of [...trusted, ...Object.keys(aliases)])
      await put(
        physical(join(root, aliases[name] ?? name)),
        selected.files[name],
        name === 'base/launch' ? 0o755 : 0o644,
      );
    await put(physical(node), nodeBytes, 0o755);
    await put(physical(join(root, 'base/bin/foliome-pf-arm64')), archive.pfHelper, 0o755);
    for (const dir of ['base', 'base/bin']) await originals.chmod(physical(join(root, dir)), 0o755);
    await put(physical(join(root, 'base/node.sha256')), digest(nodeBytes) + '\n');
    // Base provenance is supplied independently of the active owner application.
    await put(join(directory, 'base-origin'), installed);
  }

  for (const dir of [
    data,
    updates,
    physical(admin),
    physical('/private/etc/pf.anchors'),
    physical('/Library/LaunchDaemons'),
    physical('/private/etc/ssh'),
  ])
    await originals.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const sha of [original, prepared, final, foreign]) stages.set(sha, await stage(sha));
  await put(physical(join(admin, 'install.lease.sqlite')), '');
  for (const dir of ['/private/etc/ssh', '/private/etc/pf.anchors', '/Library/LaunchDaemons'])
    await originals.chmod(physical(dir), 0o755);

  await put(physical(join('/private/etc/ssh', 'ssh_host_ed25519_key')), 'synthetic key');

  const platform = require('../../base/install-platform.js');
  const origin = require('../../base/release-pipeline.js');
  const pf = require('../../base/pf-reference.js');
  const transaction = require('../../base/activation-state.js');
  const installerPath = require.resolve('../../base/install-production.js');
  const modulePaths = [
    installerPath,
    require.resolve('../../base/installation-release.js'),
    join(dirname(installerPath), 'publisher-verification.js'),
  ];
  const saved = modulePaths.map((file) => require.cache[file]);
  t.after(() =>
    modulePaths.forEach((file, index) => {
      delete require.cache[file];
      const cached = saved[index];
      if (cached) require.cache[file] = cached;
    }),
  );
  const substitute = (object: object, key: string, value: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(object, key)!;
    Object.defineProperty(object, key, { ...descriptor, value });
    t.after(() => Object.defineProperty(object, key, descriptor));
  };
  substitute(process, 'platform', 'darwin');
  substitute(process, 'arch', 'arm64');
  substitute(process, 'execPath', node);
  const credentials = process as NodeJS.Process &
    Required<Pick<NodeJS.Process, 'getuid' | 'geteuid' | 'getgid' | 'getegid'>>;
  let runningAsOwner = false;
  for (const method of ['getuid', 'geteuid'] as const)
    t.mock.method(credentials, method, () => (runningAsOwner ? owner.uid : 0));
  for (const method of ['getgid', 'getegid'] as const)
    t.mock.method(credentials, method, () => (runningAsOwner ? owner.gid : 0));
  t.mock.method(process, 'cwd', () => '/');
  for (const method of [
    'access',
    'chmod',
    'mkdir',
    'readdir',
    'rm',
    'rmdir',
    'unlink',
    'writeFile',
  ] as const) {
    t.mock.method(fs, method, (file: string, ...args: unknown[]) => {
      const invoke = originals[method] as (...args: unknown[]) => unknown;
      return invoke(physical(file), ...args);
    });
  }
  t.mock.method(fs, 'chown', async (file: string, uid: number) => {
    const stat = await lstat(file);
    if (uid === owner.uid) ownerInodes.add(stat.ino);
    else assert.equal(uid, 0);
  });
  const ownerInodes = new Set<number>();
  t.mock.method(fs, 'open', async (file: string, flags?: string | number, mode?: number) => {
    const handle = await originals.open(physical(file), flags, mode);
    const stat = handle.stat.bind(handle);
    handle.stat = (async () =>
      Object.assign(await stat(), {
        uid: file.startsWith(owner.home + '/') ? owner.uid : 0,
        gid: 0,
      })) as typeof handle.stat;
    if (physical(file).startsWith(system + '/'))
      handle.chown = async (uid, gid) => {
        assert.deepEqual([uid, gid], [0, 0]);
      };
    return handle;
  });
  t.mock.method(fs, 'lstat', async (file: string) => {
    const stat = await lstat(file);
    const owned =
      file.startsWith(owner.home + '/') ||
      ownerInodes.has(stat.ino) ||
      file === join(root, 'channel');
    stat.uid = owned ? owner.uid : 0;
    stat.gid = owned ? owner.gid : 0;
    return stat;
  });
  t.mock.method(fs, 'mkdtemp', (file: string) => originals.mkdtemp(physical(file)));
  t.mock.method(fs, 'realpath', (file: string) => originals.realpath(physical(file)));
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    await originals.rename(physical(from), physical(to));
    if (to === workerPath) await afterWrite?.();
  });
  t.mock.method(fs, 'readFile', (file: string, options?: BufferEncoding) => {
    if (file === pending && failSettlement) throw Error('synthetic interruption of journal access');
    if (file === workerPath) reads++;
    return options ? originals.readFile(physical(file), options) : read(file);
  });
  t.mock.method(transaction, 'exclusive', (file: string, work: () => Promise<void>) =>
    exclusive(physical(file), work),
  );

  for (const name of [
    'authorize',
    'rootParents',
    'etcAlias',
    'lintProfiles',
    'startSsh',
    'restoreSsh',
    'restorePf',
    'loadPf',
  ])
    t.mock.method(platform, name, async () => {});
  t.mock.method(platform, 'setAcl', async (file: string, entries: string[]) => {
    acl.set((await lstat(file)).ino.toString(), entries);
  });
  t.mock.method(platform, 'requireAcl', async (file: string, entries: string[]) => {
    const stored = acl.get((await lstat(file)).ino.toString());
    if (stored) assert.deepEqual(stored, entries);
  });
  t.mock.method(
    platform,
    'openProtectedFile',
    async (file: string, mode: number, limit: number) => {
      const stat = await lstat(file);
      assert.ok(
        stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === mode && stat.size <= limit,
      );
      return originals.open(physical(file), 'r');
    },
  );
  t.mock.method(platform, 'protectedDigest', (file: string) => read(file).then(digest));
  t.mock.method(platform, 'installedCodexDigest', async (sha: string, expected?: string) => {
    const actual = digest(await read(join(root, 'executor/share', sha, 'codex')));
    if (expected !== undefined) assert.equal(actual, expected);
    return actual;
  });
  t.mock.method(
    platform,
    'readOwnerStage',
    (home: string, uid: number, relative: string, _mode: number, limit: number) => {
      assert.deepEqual([home, uid], [owner.home, owner.uid]);
      assert.ok(
        relative.includes('/install-staging/') || relative.endsWith('/updates/handoff.json'),
      );
      return read(join(home, relative)).then((bytes) => {
        assert.ok(bytes.length <= limit);
        return bytes;
      });
    },
  );
  t.mock.method(platform, 'localOwner', async () => owner);
  t.mock.method(platform, 'installedOwner', async () => owner);
  t.mock.method(platform, 'localExecutor', async () => agent);
  t.mock.method(platform, 'executorInstaller', () => ({
    prepare: async () => agent,
    finish: async () => {},
  }));
  t.mock.method(platform, 'verifyHostKey', async (file: string) => {
    assert.equal((await read(file)).toString(), 'synthetic key');
    return keys.host;
  });
  t.mock.method(platform, 'output', async (command: string, args: string[]) => {
    assert.deepEqual([command, args], ['/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']]);
    return boot;
  });
  t.mock.method(platform, 'pfSnapshot', async () => ({}));
  t.mock.method(platform, 'sshSnapshot', async () => undefined);
  t.mock.method(platform, 'expectedPfPolicy', async () => rules);
  t.mock.method(platform, 'verifyPfRules', () => true);
  t.mock.method(platform, 'livePfPolicy', async () => ({ ...rules, rules: '' }));
  t.mock.method(platform, 'requireBootEvidence', async (info: object) => {
    if (!platform.matchesBootEvidence(await json(bootFile), info, boot)) throw Error('boundary-pf');
  });
  t.mock.method(platform, 'checkSshContexts', async () => {
    const file = '/private/etc/ssh/authorized_keys/dev';
    assert.equal((await read(file)).toString(), 'restrict,from="127.0.0.1" ' + keys.dev + '\n');
    assert.deepEqual(acl.get((await lstat(file)).ino.toString()), ['user:dev allow read']);
  });
  t.mock.method(platform, 'checkLiveBoundary', async () => {
    boundaries++;
    return rules;
  });
  t.mock.method(platform, 'swapDirectories', async (left: string, right: string) => {
    const temporary = physical(left) + '.swap';
    await originals.rename(physical(left), temporary);
    await originals.rename(physical(right), physical(left));
    await originals.rename(temporary, physical(right));
  });
  t.mock.method(pf, 'pfReference', () => ({ observe: async () => true, ensure: async () => {} }));
  t.mock.method(pf, 'native', async (binary: string, args: string[]) => {
    assert.ok(binary.startsWith(join(admin, 'pf-reference')));
    assert.equal(args[0], 'lo0-status');
    return { code: 0, stdout: 'filter\n' };
  });
  t.mock.method(origin, 'stageReleaseFromOrigin', async ({ commit }: { commit: string }) => {
    observedTarget = commit;
    assert.ok(stages.has(commit));
    return stages.get(commit);
  });
  t.mock.method(
    platform,
    'run',
    async (tool: string, args: string[], options?: { input?: Buffer }) => {
      if (tool === '/sbin/pfctl' || tool === '/usr/bin/plutil') {
        assert.ok(['-n', '-lint'].includes(args[0]));
        return Buffer.alloc(0);
      }
      assert.equal(tool, node);
      assert.equal(args[1], join(root, 'base/install-owner.js'));
      const [, , mode, sha] = args;
      switch (mode) {
        case 'initial-state':
          return Buffer.from('absent');
        case 'activate':
          await seeInitial?.();
          seedDb({ current: sha, previous: null });
          break;
        case 'rollback-initial':
          await originals.rm(dbPath, { force: true });
          break;
        case 'prepare-executor':
        case 'finish-initial':
          break;
        case 'prepare-initial':
          assert.ok(options?.input);
          assert.ok((deserialize(options.input) as Payload).files.length);
          break;
        case 'activation-status':
        case 'recover-activation':
          return Buffer.from(JSON.stringify(state()));
        default:
          assert.fail('unexpected owner operation: ' + mode);
      }
      return Buffer.alloc(0);
    },
  );
  t.mock.method(child, 'execFileSync', (tool: string, args: string[], options: ExecOptions) => {
    assert.ok(['/usr/bin/tar', '/usr/bin/codesign', '/usr/sbin/spctl'].includes(tool));
    if (tool === '/usr/bin/tar') return exec(tool, args, options);
    const bytes = require('node:fs').readFileSync(physical(args.at(-1)!)) as Buffer;
    assert.ok(bytes.equals(nodeBytes) || bytes.equals(codexBytes));
    return Buffer.alloc(0);
  });
  const spawn = child.spawn;
  t.mock.method(child, 'spawn', (tool: string, args: string[], options: SpawnOptions) => {
    if (tool === '/usr/bin/tar') return spawn(tool, args, options);
    assert.equal(tool, node);
    assert.equal(args[2], 'activate-update');
    const transport = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      connected: true,
      kill() {
        this.connected = false;
        queueMicrotask(() => transport.emit('close', 0));
      },
    });
    let selected: Handoff;
    const chunks: Buffer[] = [];
    transport.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    transport.stdin.on('end', () => {
      const payload = deserialize(Buffer.concat(chunks)) as {
        selection: Handoff;
        payload: Payload;
      };
      selected = payload.selection;
      assert.equal(selected.sha, args[3]);
      assert.ok(payload.payload.files.some((file) => file.path === planner));
      transport.emit('message', 'ready');
    });
    return Object.assign(transport, {
      send(operation: string, done: (error?: Error) => void) {
        void (async () => {
          try {
            if (operation === 'commit') {
              await seeDecision?.();
              const db = new DatabaseSync(dbPath);
              try {
                commitActivation(db, selected, selected.sha);
                commits++;
              } finally {
                db.close();
              }
              await afterDecision?.();
            } else assert.equal(operation, 'status');
            done();
            transport.emit('message', { state: state() });
          } catch (error) {
            if (error instanceof assert.AssertionError) decisionError = error;
            done(error as Error);
          }
        })();
      },
    });
  });

  for (const file of modulePaths) delete require.cache[file];
  const installer = require(installerPath) as {
    installApprovedSystem(sha: string, initial: boolean): Promise<void>;
    installedRuntime(value: object): Promise<object>;
  };
  async function install(sha: string, initial = false) {
    decisionError = undefined;
    try {
      await installer.installApprovedSystem(sha, initial);
    } finally {
      if (decisionError) throw decisionError;
    }
  }
  async function seeded(baseSha: string, current: string, previous: string | null) {
    await seedBase(baseSha, current === final ? final : current === prepared ? prepared : original);
    const source = stages.get(current)!;
    const model = expectedPlan(current, current === final);
    for (const dir of model.plan.directories) {
      if (!dir.path.startsWith(root + '/') && !dir.path.startsWith('/private/etc/')) continue;
      await originals.mkdir(physical(dir.path), { recursive: true, mode: dir.mode });
      await originals.chmod(physical(dir.path), dir.mode);
    }
    await originals.mkdir(physical('/private/etc/ssh/sshd_config.d'), {
      recursive: true,
      mode: 0o755,
    });
    await originals.chmod(physical('/private/etc/ssh/sshd_config.d'), 0o755);
    for (const file of model.plan.files.filter((file) => file.uid === 0)) {
      const item = file.path === workerPath ? model.worker : file;
      await put(physical(item.path), item.content, item.mode);
      await platform.setAcl(item.path, item.acl ?? []);
    }
    await put(physical(join(root, 'executor/share', current, 'codex')), codexBytes, 0o755);
    await put(
      physical(join(admin, 'pf-reference/helper-' + runtime.pfHelper)),
      archive.pfHelper,
      0o500,
    );
    seedDb({ current, previous });
    await seedProof(current, previous ?? foreign);
    if (previous && stages.has(previous)) await seedProof(previous, foreign);
    const pfContent = await read('/private/etc/pf.anchors/foliome');
    const info = {
      sha: current,
      initialSha: proofSha,
      initialWorkflow: workflow(original),
      pinnedCheckBlobs: pins,
      keySetSha256: keySetSha256(keys),
      version: source.version,
      ownerUid: owner.uid,
      executorUid: agent.uid,
      executorGuid: agent.guid,
      pfRules: rules.rules,
      pfDigest: digest(pfContent),
      runtime: { ...runtime, planner: digest(await read(join(root, planner))) },
    };
    await put(physical(authority), encodeInstallationRelease(info), 0o644);
    await put(
      physical(bootFile),
      JSON.stringify({
        sha: current,
        bootId: boot,
        pfDigest: info.pfDigest,
        executorUid: agent.uid,
        executorGuid: agent.guid,
        checkedAt: '2026-01-01T00:00:00.000Z',
      }),
      0o644,
    );
  }
  async function initial(sha: string) {
    await seedBase(sha, sha === final ? final : prepared);
    await put(
      physical(join(root, '.initial-approval')),
      sha + ' ' + initialProofSha256(sha, keySetSha256(keys), workflow(sha)) + '\n',
    );
  }
  async function handoff(sha: string, kind: Handoff['kind'] = 'update', password = true) {
    const source = state();
    const value = {
      ...source,
      sha,
      kind,
      password,
      version: version(sha),
      fromVersion: version(source.current),
      workflow: workflow(sha),
    };
    await put(join(updates, 'handoff.json'), JSON.stringify(value));
    return value;
  }
  return {
    directory,
    data,
    dbPath,
    updates,
    owner,
    stages,
    physical,
    read,
    lstat,
    exists,
    json,
    initializer: initial,
    install,
    seeded,
    seedProof,
    state,
    dataState,
    expectedPlan,
    handoff,
    installer,
    pending,
    fence,
    authority,
    bootFile,
    async verifyInstalledFiles(plan: Plan) {
      for (const file of plan.files.filter(({ uid }) => uid === 0)) {
        assert.deepEqual(await read(file.path), Buffer.from(file.content), file.path);
        const installed = await lstat(file.path);
        assert.equal(installed.mode & 0o7777, file.mode, file.path);
        assert.deepEqual(acl.get(installed.ino.toString()) ?? [], file.acl ?? [], file.path);
      }
    },
    async asOwner<T>(work: () => Promise<T>): Promise<T> {
      runningAsOwner = true;
      try {
        return await work();
      } finally {
        runningAsOwner = false;
      }
    },
    observe: () => ({ observedTarget, boundaries, commits, reads }),
    hooks(hooks: {
      initial?: () => Promise<void>;
      before?: () => Promise<void>;
      after?: () => Promise<void>;
      wrote?: () => Promise<void>;
      interrupted?: boolean;
    }) {
      seeInitial = hooks.initial;
      seeDecision = hooks.before;
      afterDecision = hooks.after;
      afterWrite = hooks.wrote;
      failSettlement = hooks.interrupted ?? false;
    },
  };
}

const { verifyNativeArchives } = require('./support/worker-release-transition.ts') as {
  verifyNativeArchives: import('./support/worker-release-transition.ts').VerifyNativeArchives;
};
type ArchivePaths = import('./support/worker-release-transition.ts').ArchivePaths;
const { test }: typeof import('node:test') = require('node:test');
const { acceptUpdate } = require('../../core/adapters/update/install.ts') as {
  acceptUpdate(input: object): Promise<void>;
};
type Stand = Awaited<ReturnType<typeof rootStand>>;
const steps = [
  { label: 'preparation', base: originalBase, from: original, to: prepared, previous: null },
  { label: 'final', base: prepared, from: prepared, to: final, previous: original },
] as const;

async function fresh(t: TestContext, step: (typeof steps)[number]) {
  const f = await rootStand(t);
  await f.seeded(step.base, step.from, step.previous);
  assert.equal((await f.read(join(f.directory, 'base-origin'))).toString(), step.base);
  assert.deepEqual(f.state(), { current: step.from, previous: step.previous });
  assert.equal(digest(await f.read(join(root, planner))), digest(oldPlanner));
  await f.installer.installedRuntime(await f.json(f.authority));
  return f;
}

async function pair(f: Stand, current: string, previous: string | null, basePlanner: Buffer) {
  assert.deepEqual(f.state(), { current, previous });
  const authority = await f.json(f.authority);
  assert.equal(authority.sha, current);
  assert.equal(authority.runtime.planner, digest(basePlanner));
  const { matchesBootEvidence } = require('../../base/install-platform.js');
  assert.equal(matchesBootEvidence(await f.json(f.bootFile), authority, boot), true);
  await f.installer.installedRuntime(authority);
  assert.deepEqual(await f.read(join(root, planner)), basePlanner);
  assert.deepEqual(
    await f.read(workerPath),
    Buffer.from(f.expectedPlan(current, current === final).worker.content),
  );
  assert.equal((await f.lstat(workerPath)).mode & 0o7777, 0o755);
  assert.equal(await f.exists(f.fence), false);
  assert.equal(await f.exists(f.pending), false);
}

test('updates the exact predecessor pair without changing the old planner', async (t) => {
  const f = await fresh(t, steps[0]);
  const before = await f.read(join(root, 'base/install-production.js'));
  const historical = await f.json(f.authority);
  const selected = await f.handoff(prepared);
  let decisions = 0;
  f.hooks({
    before: async () => {
      decisions++;
      assert.deepEqual((await f.json(f.pending)).activation, selected);
      assert.equal(await f.exists(f.fence), true);
      assert.equal(f.state().current, original);
      assert.deepEqual(
        await f.read(workerPath),
        Buffer.from(f.expectedPlan(prepared, false).worker.content),
      );
      assert.deepEqual(await f.read(join(root, planner)), oldPlanner);
      assert.notDeepEqual(await f.read(join(root, 'base/install-production.js')), before);
      const receipt = await f.json(f.authority);
      assert.equal(receipt.initialSha, historical.initialSha);
      assert.deepEqual(receipt.initialWorkflow, historical.initialWorkflow);
      assert.deepEqual(receipt.pinnedCheckBlobs, historical.pinnedCheckBlobs);
    },
  });
  await f.install(prepared);
  assert.equal(decisions, 1);
  assert.equal(f.observe().boundaries, 1);
  await pair(f, prepared, original, oldPlanner);
});

test('installs and repeats each candidate on clean synthetic state', async (t) => {
  for (const sha of [prepared, final]) {
    await t.test(sha === prepared ? 'prepared' : 'final', async (t) => {
      const f = await rootStand(t);
      await f.initializer(sha);
      assert.equal(await f.exists(f.dbPath), false);
      assert.equal(await f.exists(f.authority), false);
      let initialDecision = 0;
      f.hooks({
        initial: async () => {
          initialDecision++;
          assert.equal(await f.exists(f.dbPath), false);
          assert.equal((await f.json(f.pending)).initial.sha, sha);
          assert.equal((await f.json(f.authority)).sha, sha);
          assert.equal(await f.exists(f.fence), true);
        },
      });
      await f.install(sha, true);
      const target = f.stages.get(sha)!;
      const installed = await f.read(f.authority);
      const data = f.dataState();
      await f.install(sha, true);
      assert.equal(initialDecision, 1);
      assert.equal(f.observe().boundaries, 2);
      assert.deepEqual(f.dataState(), data);
      assert.deepEqual(await f.read(f.authority), installed);
      await pair(f, sha, null, target.files[planner]);
    });
  }
});

test('generates and verifies the installed worker bytes before commit including a changed file', async (t) => {
  for (const tamper of [false, true]) {
    await t.test(
      tamper ? 'post-write change with an intact target' : 'matching installed bytes',
      async (t) => {
        const f = await fresh(t, steps[1]);
        const oldAuthority = await f.read(f.authority);
        const oldInstaller = await f.read(join(root, 'base/install-production.js'));
        const oldWorker = await f.read(workerPath);
        const target = f.stages.get(final)!;
        const expected = f.expectedPlan(final, true);
        const selected = await f.handoff(final);
        let writes = 0;
        let decisions = 0;
        const productionPlanner = expected.plan.files.find(({ path }) => path === workerPath)!;
        const planSnapshot = structuredClone(expected.plan);
        f.hooks({
          wrote: async () => {
            writes++;
            assert.equal(await f.exists(f.fence), true);
            assert.equal(f.state().current, prepared);
            assert.deepEqual(await f.read(f.authority), oldAuthority);
            assert.deepEqual(await f.read(join(root, planner)), oldPlanner);
            assert.deepEqual(await f.read(workerPath), Buffer.from(expected.worker.content));
            if (tamper) {
              await fs.appendFile(f.physical(workerPath), '\n# synthetic change after write\n');
              assert.notDeepEqual(await f.read(workerPath), Buffer.from(expected.worker.content));
            }
          },
          before: async () => {
            decisions++;
            assert.equal(tamper, false, 'changed worker must never reach the decision');
            assert.deepEqual((await f.json(f.pending)).activation, selected);
            assert.equal(f.state().current, prepared);
            assert.ok(
              productionPlanner.content.includes(setting),
              'final planner must independently produce direct bytes',
            );
            assert.deepEqual(productionPlanner, expected.worker);
            await f.verifyInstalledFiles(expected.plan);
            assert.deepEqual(await f.read(workerPath), Buffer.from(productionPlanner.content));
            assert.equal((await f.lstat(workerPath)).mode & 0o7777, productionPlanner.mode);
            assert.deepEqual(await f.read(join(root, planner)), target.files[planner]);
            const receipt = await f.json(f.authority);
            assert.equal(receipt.sha, final);
            assert.equal(receipt.version, target.manifest.version);
            assert.equal(selected.workflow.runId, target.workflow.runId);
            assert.deepEqual(
              await f.read(join(target.stagingDir, 'release/manifest.json')),
              target.files['release/manifest.json'],
            );
            assert.equal(receipt.runtime.planner, digest(target.files[planner]));
            assert.equal((await f.json(f.bootFile)).bootId, boot);
          },
        });
        if (tamper) {
          const refused = await f.install(final).then(
            () => null,
            (error: Error) => error,
          );
          assert.equal(f.observe().commits, 0);
          await pair(f, prepared, original, oldPlanner);
          assert.deepEqual(await f.read(f.authority), oldAuthority);
          assert.deepEqual(await f.read(workerPath), oldWorker);
          assert.deepEqual(await f.read(join(root, 'base/install-production.js')), oldInstaller);
          assert.deepEqual(expected.plan, planSnapshot);
          assert.deepEqual(await f.read(join(target.stagingDir, planner)), target.files[planner]);
          assert.equal(writes, 1, 'tamper must run after production wrote the correct worker');
          assert.equal(refused?.message, 'boundary-refused');
          assert.equal(decisions, 0);
          assert.ok(f.observe().reads > 0);
        } else {
          await f.install(final);
          assert.equal(writes, 1);
          assert.equal(decisions, 1);
          await pair(f, final, prepared, target.files[planner]);
        }
      },
    );
  }
  await t.test(
    'rejects separately changed installed bytes at the production read-back port',
    async (t) => {
      const f = await fresh(t, steps[1]);
      const file = f.physical(workerPath);
      const sourceBytes = await f.read(workerPath);
      const oldReceipt = await f.read(f.authority);
      const { plan, worker } = f.expectedPlan(final, true);
      const direct = {
        ...plan,
        files: plan.files.map((item) => (item.path === workerPath ? worker : item)),
      };
      const installedBytes = Buffer.from(worker.content);
      const { installationJournal } = require('../../base/install-transaction.js');
      const journal = installationJournal(f.directory, async (path: string) =>
        assert.equal(path, file),
      );
      const transaction = await journal.begin();
      await transaction.replace(
        file,
        (temp: string) => fs.writeFile(temp, installedBytes, { mode: 0o755 }),
        () => {},
      );
      assert.deepEqual(await f.read(workerPath), installedBytes);
      await fs.appendFile(file, '\n# changed after successful installation\n');
      assert.notDeepEqual(await f.read(workerPath), installedBytes);
      const { verifyInstalledWorkerAndCommit } = require('../../base/install-production.js') as {
        verifyInstalledWorkerAndCommit?: (
          plan: object,
          ports: {
            readSystemFile(path: string): Promise<Buffer>;
            commit(): Promise<void>;
          },
        ) => Promise<void>;
      };
      try {
        assert.equal(
          typeof verifyInstalledWorkerAndCommit,
          'function',
          'production read-back port is unavailable',
        );
        let readBack = 0;
        await assert.rejects(
          verifyInstalledWorkerAndCommit!(direct, {
            readSystemFile(path) {
              assert.equal(path, workerPath);
              readBack++;
              return f.read(path);
            },
            commit: () => transaction.commit(),
          }),
          { message: 'boundary-refused' },
        );
        assert.equal(readBack, 1);
        assert.equal((await f.json(join(f.directory, 'pending.json'))).committed, false);
      } finally {
        await journal.recover();
        assert.deepEqual(await f.read(workerPath), sourceBytes);
        assert.deepEqual(await f.read(f.authority), oldReceipt);
        await pair(f, prepared, original, oldPlanner);
      }
    },
  );
});

test('cancels administrator confirmation without applying either update', async (t) => {
  for (const step of steps) {
    await t.test(step.label, async (t) => {
      const f = await fresh(t, step);
      const before = await f.read(f.authority);
      await f.handoff(step.to, 'update', false);
      await assert.rejects(f.install(step.to), { message: 'boundary-state' });
      await pair(f, step.from, step.previous, oldPlanner);
      assert.deepEqual(await f.read(f.authority), before);
      assert.equal(f.observe().observedTarget, undefined);
      assert.deepEqual(f.dataState(), { values: ['synthetic'], marks: [] });
      const { askAdministrator } = require('../../base/launcher.js') as {
        askAdministrator?: (
          sha: string,
          run: (command: string, args: string[]) => Promise<{ stdout: string }>,
        ) => Promise<void>;
      };
      assert.equal(
        typeof askAdministrator,
        'function',
        'launcher administrator confirmation port is unavailable',
      );
      let prompts = 0;
      await assert.rejects(
        askAdministrator!(step.to, async (program, args) => {
          assert.equal(program, '/usr/bin/osascript');
          assert.ok(args[1].includes(step.to));
          prompts++;
          return { stdout: 'admin-canceled\n' };
        }),
        { message: 'admin-canceled' },
      );
      assert.equal(prompts, 1);
      assert.equal(f.observe().commits, 0);
      await pair(f, step.from, step.previous, oldPlanner);
    });
  }
});

type Interruption = 'before' | 'after';
async function interrupted(f: Stand, selection: Handoff, phase: Interruption) {
  let decision = 0;
  let committed = 0;
  f.hooks({
    before: async () => {
      decision++;
      assert.deepEqual((await f.json(f.pending)).activation, selection);
      assert.deepEqual(f.state(), { current: selection.current, previous: selection.previous });
      if (phase === 'before') throw Error('interrupted at owner decision');
    },
    after: async () => {
      committed++;
      assert.equal(f.state().current, selection.sha);
      throw Error('interrupted after owner decision');
    },
    interrupted: true,
  });
  const result = await f.install(selection.sha).then(
    () => null,
    (error: Error) => error,
  );
  assert.equal(
    decision,
    1,
    'installation must reach the durable owner decision. Result ' + (result?.message ?? 'ok'),
  );
  assert.equal(committed, phase === 'before' ? 0 : 1);
  assert.equal(result?.message, 'restore-failed');
  assert.equal(await f.exists(f.fence), true);
  assert.equal(await f.exists(f.pending), true);
  assert.deepEqual((await f.json(f.pending)).activation, selection);
  assert.equal(f.state().current, phase === 'before' ? selection.current : selection.sha);
  f.hooks({});
}

test('restores the original pair when interrupted before the decision', async (t) => {
  for (const step of steps) {
    await t.test(step.label, async (t) => {
      const f = await fresh(t, step);
      const sourceReceipt = await f.read(f.authority);
      const sourceBase = await f.read(join(root, 'base/install-production.js'));
      await interrupted(f, await f.handoff(step.to), 'before');
      await f.install(step.to);
      await pair(f, step.from, step.previous, oldPlanner);
      assert.deepEqual(await f.read(f.authority), sourceReceipt);
      assert.deepEqual(await f.read(join(root, 'base/install-production.js')), sourceBase);
      assert.equal(f.observe().commits, 0);
      assert.deepEqual(f.dataState(), { values: ['synthetic'], marks: [] });
    });
  }
});

test('recovers each update after the decision and applies any required migration exactly once', async (t) => {
  for (const step of steps) {
    await t.test(step.label + ' without migration', async (t) => {
      const f = await fresh(t, step);
      await interrupted(f, await f.handoff(step.to), 'after');
      assert.deepEqual(f.dataState(), { values: ['synthetic'], marks: [] });
      await f.install(step.to);
      await pair(f, step.to, step.from, f.stages.get(step.to)!.files[planner]);
      assert.equal(f.observe().commits, 1);
      assert.deepEqual(f.dataState(), { values: ['synthetic'], marks: [] });
    });
    await t.test(step.label + ' with migration', async (t) => {
      const f = await fresh(t, step);
      const stateFile = join(f.data, 'activation.json');
      await put(stateFile, JSON.stringify(f.state()));
      const calls: string[] = [];
      let atDecision: ReturnType<Stand['dataState']> | undefined;
      const migrate = (db: DatabaseSync) => {
        if (db.prepare('PRAGMA database_list').get()!.file === f.dbPath) {
          calls.push(
            String(db.prepare('SELECT current_sha FROM activation_state').get()!.current_sha),
          );
        }
        db.exec("INSERT INTO fixture_data VALUES ('migrated')");
      };
      // The public SQLite adapter owns the live transaction and exposes its commit boundaries.
      const options = {
        allowed: true,
        sessionActive: false,
        sha: step.to,
        dbPath: f.dbPath,
        stateFile,
        migrate,
        selfCheck: () => {},
        compatible: () => true,
      };
      await f.asOwner(() =>
        acceptUpdate({
          ...options,
          lifecycle: ({ phase }: { phase: string }) => {
            if (phase === 'after-commit') {
              atDecision = f.dataState();
              throw Error('synthetic interruption after activation');
            }
          },
        }),
      );
      assert.equal(f.state().current, step.to);
      const repeated = await f
        .asOwner(() => acceptUpdate(options))
        .then(
          () => null,
          (error: Error) => error,
        );
      assert.deepEqual(atDecision, { values: ['synthetic'], marks: [] });
      assert.deepEqual(f.dataState(), { values: ['synthetic', 'migrated'], marks: [step.to] });
      assert.equal(repeated, null);
      assert.deepEqual(calls, [step.to], 'the live migration must run once after the decision');
    });
  }
});

test('retries only the exact pending pair and repeats committed state safely', async (t) => {
  for (const step of steps) {
    for (const phase of ['before', 'after'] as const) {
      for (const mismatch of ['target', 'source', 'none'] as const) {
        await t.test(step.label + ' ' + phase + ' ' + mismatch, async (t) => {
          const f = await fresh(t, step);
          const selected = await f.handoff(step.to);
          await interrupted(f, selected, phase);
          if (mismatch !== 'none') {
            if (mismatch === 'source')
              await put(
                join(f.updates, 'handoff.json'),
                JSON.stringify({ ...selected, current: foreign }),
              );
            await assert.rejects(
              f.install(mismatch === 'target' ? foreign : step.to),
              /boundary-state|restore-failed/,
            );
            assert.equal(await f.exists(f.fence), true);
            assert.deepEqual((await f.json(f.pending)).activation, selected);
            await put(join(f.updates, 'handoff.json'), JSON.stringify(selected));
          }
          await f.install(step.to);
          if (phase === 'before') {
            await pair(f, step.from, step.previous, oldPlanner);
            await f.install(step.to);
          }
          const targetPlanner = f.stages.get(step.to)!.files[planner];
          await pair(f, step.to, step.from, targetPlanner);
          const receipt = await f.read(f.authority);
          await f.install(step.to);
          await pair(f, step.to, step.from, targetPlanner);
          assert.deepEqual(await f.read(f.authority), receipt);
          assert.equal(f.observe().commits, 1);
          assert.deepEqual(f.dataState(), { values: ['synthetic'], marks: [] });
        });
      }
    }
  }
});

test('recovers both rollbacks without migrating or changing their installed base and data', async (t) => {
  for (const step of steps) {
    for (const phase of ['normal', 'before', 'after'] as const) {
      await t.test(step.label + ' ' + phase, async (t) => {
        const f = await rootStand(t);
        await f.seeded(step.to, step.to, step.from);
        const savedBase = await f.read(join(root, planner));
        const tools = await f.read(join(root, 'base/install-production.js'));
        const originalReceipt = await f.json(f.authority);
        const db = new DatabaseSync(f.dbPath);
        try {
          db.prepare('INSERT INTO migration_marks VALUES (?)').run(step.to);
        } finally {
          db.close();
        }
        const baselineData = f.dataState();
        const devKey = await f.read('/private/etc/ssh/authorized_keys/dev');
        const selected = await f.handoff(step.from, 'previous');
        if (phase !== 'normal') {
          await interrupted(f, selected, phase);
          await f.install(step.from);
        }
        if (phase === 'before') await pair(f, step.to, step.from, savedBase);
        if (phase !== 'after') await f.install(step.from);
        await pair(f, step.from, null, savedBase);
        const receipt = await f.json(f.authority);
        assert.equal(receipt.executorGuid, originalReceipt.executorGuid);
        assert.equal(receipt.executorUid, originalReceipt.executorUid);
        assert.equal(receipt.keySetSha256, originalReceipt.keySetSha256);
        assert.deepEqual(await f.read('/private/etc/ssh/authorized_keys/dev'), devKey);
        assert.deepEqual(await f.read(join(root, 'base/install-production.js')), tools);
        assert.deepEqual(f.dataState(), baselineData);
        assert.equal(f.observe().commits, 1);
        await f.install(step.from);
        await pair(f, step.from, null, savedBase);
        assert.deepEqual(f.dataState(), baselineData);
        await f.handoff(step.to);
        await assert.rejects(
          f.install(step.to),
          /boundary-state|incompatible|release-verification/,
        );
        await pair(f, step.from, null, savedBase);
      });
    }
  }
});

test('rejects incompatible accepted source history before update or rollback', async (t) => {
  for (const kind of ['update', 'previous'] as const) {
    await t.test(kind, async (t) => {
      const f = await rootStand(t);
      const source = kind === 'update' ? original : prepared;
      const target = kind === 'update' ? prepared : original;
      const previous = kind === 'update' ? foreign : original;
      const base = kind === 'update' ? originalBase : prepared;
      await f.seeded(base, source, previous);
      const saved = await f.read(f.authority);
      const proofFile = join(f.updates, source + '.json');
      const proof = await f.json(proofFile);
      const { savedCurrentMetadata } = require('../../base/launcher.js') as {
        savedCurrentMetadata(
          paths: object,
          updates: string,
          state: object,
          authority: object,
        ): Promise<unknown>;
      };
      const paths = { uid: f.owner.uid, data: f.data, accepted: join(f.data, 'accepted') };
      await savedCurrentMetadata(paths, f.updates, f.state(), await f.json(f.authority));
      await put(proofFile, JSON.stringify({ ...proof, initialSha: foreign }));
      await f.handoff(target, kind);
      const ownerFailure = await savedCurrentMetadata(
        paths,
        f.updates,
        f.state(),
        JSON.parse(saved.toString()),
      ).then(
        () => null,
        (error: Error) => error,
      );
      const rootFailure = await f.install(target).then(
        () => null,
        (error: Error) => error,
      );
      assert.match(
        ownerFailure?.message ?? '',
        /receipt|release-verification|boundary-state/,
        'accepted metadata must refuse the foreign initial history',
      );
      assert.match(
        rootFailure?.message ?? '',
        /boundary-state|incompatible|release-verification|receipt/,
      );
      assert.equal(f.observe().commits, 0);
      await pair(f, source, previous, oldPlanner);
      assert.deepEqual(await f.read(f.authority), saved);
    });
  }
});

const archiveLimit = 256 * 1024 * 1024;
const executableLimit = 512 * 1024 * 1024;
const archivePaths = {
  nodeArchive: 'FOLIOME_NODE_ARCHIVE',
  codexArchive: 'FOLIOME_CODEX_ARCHIVE',
  playwrightArchive: 'FOLIOME_PLAYWRIGHT_ARCHIVE',
  playwrightRegistry: 'FOLIOME_PLAYWRIGHT_REGISTRY',
  pfHelper: 'FOLIOME_PF_HELPER',
};
async function nativePaths(): Promise<ArchivePaths | undefined> {
  const values = process.env.FOLIOME_RELEASE_FIXTURES
    ? JSON.parse(await fs.readFile(process.env.FOLIOME_RELEASE_FIXTURES, 'utf8'))
    : Object.fromEntries(
        Object.entries(archivePaths).map(([field, env]) => [field, process.env[env]]),
      );
  if (
    !Object.values(archivePaths).some((env) => process.env[env]) &&
    !process.env.FOLIOME_RELEASE_FIXTURES
  )
    return undefined;
  for (const field of Object.keys(archivePaths)) {
    assert.equal(typeof values?.[field], 'string', 'BLOCKED: missing fixture path ' + field);
    assert.ok(values[field].startsWith('/'), 'fixture paths must be absolute');
  }
  return values;
}

test('verifies signed arm64 archives and unpacks the verified executable under separate limits', async (t) => {
  await t.test('archive observation and a detached signature at the test port', async (t) => {
    const { mkdtemp, rm, truncate } = fs;
    const { tmpdir } = require('node:os') as typeof import('node:os');
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const crypto: typeof import('node:crypto') = require('node:crypto');
    const { observeRelease } = require('../../base/release-observation.js') as {
      observeRelease(input: object): Promise<{ ok: boolean; code?: string }>;
    };
    const dir = await mkdtemp(join(tmpdir(), 'worker-archive-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      execFileSync(
        '/usr/bin/git',
        [
          '-C',
          dir,
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          ...args,
        ],
        { encoding: 'utf8' },
      ).trim();
    git('init', '-q');
    const bytes = Buffer.from('synthetic signed archive bytes\n');
    await put(join(dir, 'marker'), bytes);
    git('add', 'marker');
    git('commit', '-qm', 'Fixture');
    const commit = git('rev-parse', 'HEAD');
    const stagingRoot = join(dir, 'stage');
    await fs.mkdir(stagingRoot, { mode: 0o700 });
    const archivePath = join(dir, 'archive');
    const signaturePath = join(dir, 'signature');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    await put(archivePath, bytes);
    const signature = crypto.sign('sha256', bytes, privateKey);
    await put(signaturePath, signature);
    let observations = 0;
    const input = {
      repository: dir,
      commit,
      stagingRoot,
      allowedPaths: ['marker'],
      manifest: {
        commit,
        files: {
          marker: {
            mode: '100644',
            sha256: digest(bytes),
            blobSha: crypto
              .createHash('sha1')
              .update('blob ' + bytes.length + '\0')
              .update(bytes)
              .digest('hex'),
          },
        },
      },
      artifacts: ['codex', 'node', 'playwrightCore'].map((name) => ({
        name,
        archivePath,
        signaturePath,
        sha256: digest(bytes),
      })),
      verifyPublisher(packet: { name: string; bytes: Buffer; signature: Buffer }) {
        assert.ok(input.artifacts.some(({ name }) => name === packet.name));
        assert.deepEqual(packet.bytes, bytes);
        observations++;
        return crypto.verify('sha256', packet.bytes, publicKey, packet.signature);
      },
    };
    assert.equal((await observeRelease(input)).ok, true);
    await put(signaturePath, Buffer.alloc(signature.length, 1));
    assert.deepEqual(await observeRelease(input), { ok: false, code: 'signature' });
    assert.equal(observations, 4);
    await put(signaturePath, signature);
    await truncate(archivePath, archiveLimit + 1);
    assert.deepEqual(await observeRelease(input), { ok: false, code: 'artifact' });
    assert.equal(observations, 4, 'oversize archive must never reach signature verification');
  });
  await t.test('installed executable has a separate upper bound', async (t) => {
    const { tmpdir } = require('node:os') as typeof import('node:os');
    const child: typeof import('node:child_process') = require('node:child_process');
    const dir = await fs.mkdtemp(join(tmpdir(), 'worker-executable-'));
    const binary = join(dir, 'codex');
    await put(binary, '', 0o755);
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    await fs.truncate(binary, executableLimit + 1);
    const target = join(root, 'executor/share', final, 'codex');
    const translated = (name: string) => {
      assert.ok(name === target || target.startsWith(name === '/' ? name : name + '/'));
      return name === target ? binary : dir;
    };
    const { lstat, open } = fs;
    const spawn = child.spawn;
    t.mock.method(fs, 'lstat', async (file: string) =>
      Object.assign(await lstat(translated(file)), { uid: 0, gid: 0 }),
    );
    t.mock.method(fs, 'open', (file: string, flags: number) => open(translated(file), flags));
    t.mock.method(
      child,
      'spawn',
      (program: string, args: string[], options: import('node:child_process').SpawnOptions) => {
        assert.equal(program, '/bin/ls');
        assert.equal(args[0], '-lde');
        return spawn(
          program,
          [process.platform === 'darwin' ? '-lde' : '-ld', translated(args[1])],
          options,
        );
      },
    );
    const modulePath = require.resolve('../../base/install-platform.js');
    const saved = require.cache[modulePath];
    delete require.cache[modulePath];
    try {
      const { installedCodexDigest } = require(modulePath);
      await assert.rejects(installedCodexDigest(final, '0'.repeat(64)), {
        message: 'boundary-permissions',
      });
    } finally {
      t.mock.restoreAll();
      delete require.cache[modulePath];
      if (saved) require.cache[modulePath] = saved;
    }
  });
  await t.test('native publisher and executable on the pinned arm64 release', async (t) => {
    const paths = await nativePaths();
    if (process.platform !== 'darwin' || process.arch !== 'arm64' || !paths) {
      const reason =
        'BLOCKED: local Darwin arm64 and five explicit archive fixture paths are required';
      if (process.env.FOLIOME_REQUIRE_NATIVE_RELEASE === '1') assert.fail(reason);
      t.skip(reason);
      return;
    }
    await verifyNativeArchives(t, {
      original,
      baselineManifest,
      paths,
      archiveLimit,
      executableLimit,
    });
  });
});
