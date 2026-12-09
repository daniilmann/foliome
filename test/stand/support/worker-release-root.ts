const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { AsyncLocalStorage }: typeof import('node:async_hooks') = require('node:async_hooks');
const child: typeof import('node:child_process') = require('node:child_process');
const { createHash }: typeof import('node:crypto') = require('node:crypto');
const { EventEmitter }: typeof import('node:events') = require('node:events');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { dirname, isAbsolute, join, resolve }: typeof import('node:path') = require('node:path');
const {
  constants,
  mkdtempSync,
  readFileSync,
  rmSync,
}: typeof import('node:fs') = require('node:fs');
const { DatabaseSync }: typeof import('node:sqlite') = require('node:sqlite');
const { deserialize }: typeof import('node:v8') = require('node:v8');
const { PassThrough, Writable }: typeof import('node:stream') = require('node:stream');
const { gzipSync }: typeof import('node:zlib') = require('node:zlib');
type TestContext = import('node:test').TestContext;
type DatabaseSync = import('node:sqlite').DatabaseSync;
type ExecOptions = import('node:child_process').ExecFileSyncOptions;
type SpawnOptions = import('node:child_process').SpawnOptions;

const exec = child.execFileSync;
const nodeProgram = process.execPath;
const root = '/Library/Application Support/Foliome';
const workerPath = join(root, 'executor/root/launch');
const planner = 'base/system-install-layout.js';
const originalBase = '65ee175bf8843234ff1eded46d7bada244d48835';
const original = 'c8f7a2674a6abcba01dea13912c0b9bc70c05493';
const syntheticPrepare = '2'.repeat(40);
const syntheticTarget = '3'.repeat(40);
const foreign = '4'.repeat(40);
const boot = '00000000-0000-0000-0000-000000000001';
const admin = join(root, '.install');
const node = join(root, 'base/node');
const pending = join(admin, 'pending.json');
const fence = join(root, '.update-pending');
const authority = join(root, 'installation-release.json');
const bootFile = join(root, 'pf-boot.json');
const transitionResult = join(admin, 'transition-result.json');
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
const workspace = join(__dirname, '../../..');
function historyRepository() {
  const commits = [originalBase, original];
  const available = (repo: string, sha: string) => {
    const result = child.spawnSync(
      '/usr/bin/git',
      ['--no-replace-objects', '-C', repo, 'cat-file', '-t', sha],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    if (result.error) throw result.error;
    return result.status === 0 && result.stdout.trim() === 'commit';
  };
  if (commits.every((sha) => available(workspace, sha))) return workspace;
  const shallow = exec('/usr/bin/git', ['-C', workspace, 'rev-parse', '--is-shallow-repository'], {
    encoding: 'utf8',
  }).trim();
  if (shallow !== 'true') throw Error('baseline commits unavailable in non-shallow repository');

  const directory = mkdtempSync(join(tmpdir(), 'foliome-history-'));
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  process.once('exit', cleanup);
  try {
    const env = {
      PATH: '/usr/bin:/bin',
      HOME: directory,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    const git = (...args: string[]) =>
      exec(
        '/usr/bin/git',
        [
          '--no-optional-locks',
          '--no-replace-objects',
          '-C',
          directory,
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.templateDir=/dev/null',
          '-c',
          'protocol.allow=never',
          '-c',
          'protocol.https.allow=always',
          '-c',
          'credential.helper=',
          '-c',
          'http.followRedirects=false',
          '-c',
          'http.sslVerify=true',
          '-c',
          'http.proxy=',
          '-c',
          'fetch.fsckObjects=true',
          ...args,
        ],
        { env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' },
      );
    git('init', '--bare');
    git(
      'fetch',
      '--depth=1',
      '--no-tags',
      '--no-write-fetch-head',
      'https://github.com/daniilmann/foliome.git',
      ...commits,
    );
    for (const sha of commits) {
      if (
        git('cat-file', '-t', sha).trim() !== 'commit' ||
        git('rev-parse', '--verify', sha).trim() !== sha
      )
        throw Error('baseline commit verification failed');
    }
    return directory;
  } catch (error) {
    process.removeListener('exit', cleanup);
    cleanup();
    throw error;
  }
}
const history = historyRepository();
const { isReleaseCheckPath } = require('../../../core/domain/release.ts') as {
  isReleaseCheckPath(file: string): boolean;
};
const pins = Object.fromEntries(
  exec('/usr/bin/git', ['-C', history, 'ls-tree', '-r', original], { encoding: 'utf8' })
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
type Migration = {
  applied(db: DatabaseSync, selection: Handoff): boolean;
  apply(db: DatabaseSync, selection: Handoff): void;
  mark(db: DatabaseSync, selection: Handoff): void;
};
type OwnerIO = {
  stdin: import('node:stream').PassThrough;
  stdout?: import('node:stream').Writable;
  events?: import('node:events').EventEmitter;
  connected?: boolean;
  send?(message: 'ready' | { state: State }, done?: () => void): void;
  disconnect?(): void;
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

const { planInstalledSystemInstall } = require('../../../base/system-install-layout.js') as {
  planInstalledSystemInstall: Planner;
};
const { readMarker, commitActivation, exclusive, holdsExclusive } =
  require('../../../base/activation-state.js') as {
    readMarker(file: string, recover?: boolean): State;
    commitActivation(db: DatabaseSync, selection: Handoff, target: string): void;
    holdsExclusive(file: string): boolean;
    exclusive: <T>(
      file: string,
      work: (outside: (work: () => Promise<T>) => Promise<T>) => Promise<T>,
      retryBusy?: boolean,
    ) => Promise<T>;
  };
const { encodeInstallationRelease, initialProofSha256, keySetSha256, receiptDigest } =
  require('../../../base/installation-release.js') as {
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
  exec('/usr/bin/git', ['-C', history, 'show', original + ':release/manifest.json'], {
    encoding: 'utf8',
  }),
) as {
  version: string;
  node: { version: string; sha256: string };
  codex: { version: string; sha256: string; url: string };
  playwrightCore: { version: string; integrity: string };
  pfHelper: { sha256: string };
};
const historicalFiles = new Map<string, Buffer>();
function historical(sha: string, file: string) {
  const object = sha + ':' + file;
  let bytes = historicalFiles.get(object);
  if (!bytes) {
    bytes = exec('/usr/bin/git', ['-C', history, 'show', object]);
    historicalFiles.set(object, bytes);
  }
  return bytes;
}
const oldPlanner = historical(originalBase, planner);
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
type RuntimeDigests = { node: string; codex: string; pfHelper: string };
type ReleaseRole = 'baselineBase' | 'baselineApp' | 'prepare' | 'target';
const releaseRoles: ReleaseRole[] = ['baselineBase', 'baselineApp', 'prepare', 'target'];
type ExactStage = {
  ok: true;
  sha: string;
  parent?: string;
  version: string;
  stagingDir: string;
  tree: { path: string; mode: string; blobSha: string; sha256: string }[];
  runtime: RuntimeDigests;
  workflow: Handoff['workflow'];
  pfHelperSha256: string;
  pinnedCheckBlobs: Record<string, string>;
  archive: {
    sha256: string;
    integrity: string;
    files: Record<string, { mode: string; sha256: string }>;
  };
  state: { sha: string; tree: string; manifestSha256: string };
};
type ExactRelease = ExactStage & {
  checkout: string;
  verified: string;
  manifest: typeof baselineManifest;
};
type Exact = Record<ReleaseRole, ExactRelease>;

function releaseStand() {
  const config = process.env.FOLIOME_GATE_TRANSITION_FIXTURE;
  if (!config) {
    if (process.env.FOLIOME_REQUIRE_EXACT_TRANSITION === '1')
      throw Error('BLOCKED: exact transition fixture absent');
    return {
      originalBase,
      original,
      prepared: syntheticPrepare,
      final: syntheticTarget,
      rootStand,
    };
  }
  const input = JSON.parse(readFileSync(config, 'utf8')) as Record<
    ReleaseRole,
    {
      sha: string;
      tree: string;
      checkout: string;
      verified: string;
    }
  >;
  const exact = Object.fromEntries(
    releaseRoles.map((role) => {
      const { sha, tree, checkout, verified } = input[role];
      assert.ok(
        /^[a-f0-9]{40}$/.test(sha) &&
          /^[a-f0-9]{40}$/.test(tree) &&
          isAbsolute(checkout) &&
          isAbsolute(verified),
        'BLOCKED: invalid exact transition role',
      );
      const stage = JSON.parse(readFileSync(join(verified, 'stage.json'), 'utf8')) as ExactStage;
      const manifestBytes = readFileSync(join(stage.stagingDir, 'release/manifest.json'));
      const manifest = JSON.parse(manifestBytes.toString('utf8')) as typeof baselineManifest;
      const rev = exec('/usr/bin/git', ['-C', checkout, 'rev-parse', 'HEAD', 'HEAD^{tree}'], {
        encoding: 'utf8',
      });
      assert.ok(
        stage.ok &&
          stage.sha === sha &&
          stage.state.sha === sha &&
          stage.state.tree === tree &&
          stage.stagingDir === join(verified, 'release') &&
          stage.state.manifestSha256 === digest(manifestBytes) &&
          stage.version === manifest.version &&
          rev === sha + '\n' + tree + '\n',
        'BLOCKED: exact transition stage binding',
      );
      return [role, { ...stage, checkout, verified, manifest }];
    }),
  ) as Exact;
  assert.ok(
    exact.baselineBase.sha === originalBase &&
      exact.baselineApp.sha === original &&
      new Set(releaseRoles.map((role) => exact[role].sha)).size === releaseRoles.length &&
      exact.target.parent === exact.prepare.sha &&
      exact.prepare.workflow.runId !== exact.target.workflow.runId &&
      releaseRoles.every((role) => exact[role].workflow.id === exact.baselineBase.workflow.id),
    'BLOCKED: inconsistent exact transition roles',
  );
  return {
    originalBase,
    original,
    prepared: exact.prepare.sha,
    final: exact.target.sha,
    rootStand: (t: TestContext, realOwner = false) => rootStand(t, realOwner, exact),
  };
}

const payloads = new Map<string, Buffer>();
async function verifiedBytes(file: string, hash: string) {
  let bytes = payloads.get(hash);
  if (!bytes) {
    bytes = await originals.readFile(file);
    assert.ok(digest(bytes) === hash, 'BLOCKED: verified runtime bytes changed');
    payloads.set(hash, bytes);
  }
  return bytes;
}

async function rootStand(t: TestContext, realOwner = false, exact?: Exact) {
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
  const app = join(dirname(data), 'app');
  const releases = join(app, 'releases');
  const dbPath = join(data, 'core.db');
  const stagePath = (sha: string) => join(data, 'install-staging', sha);
  const updates = join(data, 'updates');
  const prepared = exact?.prepare.sha ?? syntheticPrepare;
  const final = exact?.target.sha ?? syntheticTarget;
  const stagesBySha = new Map(
    releaseRoles.flatMap((role) => (exact ? [[exact[role].sha, exact[role]] as const] : [])),
  );
  const fixturePins = exact?.baselineBase.pinnedCheckBlobs ?? pins;
  const exactFile = (role: ExactRelease, file: string) => join(role.stagingDir, file);
  const binaries = async (sha: string) => {
    const role = stagesBySha.get(sha);
    if (!role) return { node: nodeBytes, codex: codexBytes, pfHelper: archives.pfHelper };
    const [node, codex, pfHelper] = await Promise.all([
      verifiedBytes(join(role.verified, 'node'), role.runtime.node),
      verifiedBytes(join(role.verified, 'codex'), role.runtime.codex),
      verifiedBytes(exactFile(role, '.release-artifacts/pfHelper'), role.runtime.pfHelper),
    ]);
    return { node, codex, pfHelper };
  };
  if (exact) {
    await Promise.all(releaseRoles.map((role) => binaries(exact[role].sha)));
    t.diagnostic('checkpoint=verified-installation-fixture');
  }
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
  const planInput = (sha: string) => {
    const manifest = stagesBySha.get(sha)?.manifest ?? baselineManifest;
    return {
      sha,
      owner,
      agent,
      keys,
      runtime: { node: manifest.node.version, codex: manifest.codex.version },
    };
  };
  const expectedPlan = (sha: string, direct: boolean) => {
    const input = planInput(sha);
    const tree = exact && (direct ? exact.target : exact.prepare);
    const result =
      tree || direct
        ? (JSON.parse(
            exec(
              nodeProgram,
              [
                ...(tree ? ['--require', './scripts/checks/check-set.cjs'] : []),
                '-e',
                'process.stdout.write(JSON.stringify(require("./base/system-install-layout.js").planInstalledSystemInstall(JSON.parse(process.argv[1]))))',
                JSON.stringify(input),
              ],
              {
                cwd: tree ? tree.checkout : stagePath(syntheticTarget),
                encoding: 'utf8',
                env: { PATH: '/usr/bin:/bin' },
                timeout: 15_000,
              },
            ),
          ) as ReturnType<Planner>)
        : planInstalledSystemInstall(input);
    assert.ok(result.ok);
    const plan = result.plan;
    const worker = plan.files.find((file) => file.path === workerPath);
    assert.ok(worker);
    if (tree || direct) {
      assert.equal(worker.content.includes(setting), direct);
      return { plan, worker };
    }
    const legacy = worker.content.replace(setting, '');
    const expected = legacy.replace(
      'required = true } }',
      'required = true' + (direct ? setting : '') + ' } }',
    );
    assert.equal(expected.includes(setting), direct);
    return { plan, worker: { ...worker, content: expected } };
  };
  const version = (sha: string) =>
    stagesBySha.get(sha)?.version ??
    {
      [original]: '1.0.25',
      [prepared]: '1.0.26',
      [final]: '1.0.27',
      [foreign]: '1.0.28',
    }[sha]!;
  const workflow = (sha: string) =>
    stagesBySha.get(sha)?.workflow ?? {
      id: exact?.baselineBase.workflow.id ?? 11,
      runId: 20 + Number(version(sha).split('.')[2]),
      attempt: 1,
    };
  const stages = new Map<string, Awaited<ReturnType<typeof stage>>>();
  async function stage(sha: string) {
    const stagingDir = stagePath(sha);
    const verified = stagesBySha.get(sha);
    if (verified) {
      await originals.cp(verified.stagingDir, stagingDir, {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
      });
      for (const [name, key] of Object.entries(keys))
        if (name !== 'host') await put(join(stagingDir, '.install-keys', name + '.pub'), key);
      const files = Object.fromEntries(
        await Promise.all(
          [...trusted, ...Object.keys(aliases), 'release/manifest.json'].map(
            async (name) => [name, await originals.readFile(join(stagingDir, name))] as const,
          ),
        ),
      );
      const candidatePins = verified.pinnedCheckBlobs;
      const changed =
        Object.keys(candidatePins).length !== Object.keys(fixturePins).length ||
        Object.entries(candidatePins).some(([path, blob]) => fixturePins[path] !== blob);
      return { ...verified, stagingDir, files, checks: changed ? 'changed' : 'pinned' };
    }
    const archive = archives;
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
      files[name] = pre
        ? historical(original, name)
        : name === planner
          ? sha === final
            ? await finalPlanner()
            : oldPlanner
          : await originals.readFile(join(workspace, name));
    }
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
      parent: sha === final ? prepared : pre ? undefined : original,
      version: version(sha),
      stagingDir,
      tree,
      files,
      manifest,
      checks: 'pinned',
      pfHelperSha256: digest(archive.pfHelper),
      workflow: workflow(sha),
      runtime: {
        node: digest(nodeBytes),
        codex: digest(codexBytes),
        pfHelper: digest(archive.pfHelper),
      },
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
  const runtime = (sha: string) => stages.get(sha)!.runtime;
  const rules = { enabled: true, rules: 'synthetic anchor', tables: {} };
  let failSettlement = false;
  let seeInitial: (() => Promise<void>) | undefined;
  let seeDecision: (() => Promise<void>) | undefined;
  let afterDecision: (() => Promise<void>) | undefined;
  let afterWrite: (() => Promise<void>) | undefined;
  let afterRecovery: (() => void) | undefined;
  let migration: Migration | undefined;
  let observedTarget: string | undefined;
  let boundaries = 0;
  let commits = 0;
  let reads = 0;
  let decisionError: unknown;
  let bootNumber = 1;
  let currentBoot = boot;
  let atConsole = true;
  let hasLiveEvidence = true;
  let beforePublish: ((file: string) => void) | undefined;
  let afterPublish: ((file: string) => void) | undefined;
  let afterUnlink: ((file: string) => void) | undefined;
  let beforeOwnerFence: (() => Promise<void>) | undefined;
  let beforeBootCheck: (() => Promise<void>) | undefined;
  let onSystemContention: (() => void) | undefined;
  const finishes: Handoff[] = [];
  const bootWrites: string[] = [];
  const ownerAttempts: { selection: Handoff; ready: boolean; error?: string }[] = [];
  const ownerOperations: string[] = [];
  const recoveries: Handoff[] = [];
  const inventories: string[] = [];
  let systemContentions = 0;
  let initialFinishes = 0;
  const ownerContext = new AsyncLocalStorage<{ io?: OwnerIO }>();

  async function seedProof(sha: string, previous: string, acceptedInitial = proofSha) {
    const selected = stages.get(sha)!;
    let files = Object.fromEntries(selected.tree.map((entry) => [entry.path, entry.sha256]));
    if (realOwner || exact) {
      const {
        materializeRelease,
        releaseReceipt,
      } = require('../../../base/release-materialization.js');
      await originals.mkdir(releases, { recursive: true, mode: 0o700 });
      const release = await ownerContext.run({}, () =>
        materializeRelease({ stage: selected, approval: sha, releasesRoot: releases }),
      );
      assert.equal(release.ok, true);
      files = releaseReceipt(release).files;
    } else {
      for (const [file, bytes] of Object.entries(selected.files))
        await put(join(releases, sha, file), bytes);
    }
    await put(join(data, 'accepted', sha + '.json'), JSON.stringify({ sha, files }));
    await put(
      join(updates, sha + '.json'),
      JSON.stringify({
        checks: selected.checks,
        workflow: selected.workflow,
        initialSha: acceptedInitial,
        runtime: { ...runtime(sha), planner: files[planner] },
        receipt: receiptDigest(files),
        previous,
      }),
    );
  }
  async function seedBase(
    installed: string,
    candidate: typeof original | typeof prepared | typeof final,
  ) {
    const selected = stages.get(installed) ?? stages.get(candidate)!;
    const installedBinaries = await binaries(installed);
    for (const name of [...trusted, ...Object.keys(aliases)])
      await put(
        physical(join(root, aliases[name] ?? name)),
        installed === originalBase ? historical(originalBase, name) : selected.files[name],
        name === 'base/launch' ? 0o755 : 0o644,
      );
    await put(physical(node), installedBinaries.node, 0o755);
    await put(physical(join(root, 'base/bin/foliome-pf-arm64')), installedBinaries.pfHelper, 0o755);
    for (const dir of ['base', 'base/bin']) await originals.chmod(physical(join(root, dir)), 0o755);
    await put(physical(join(root, 'base/node.sha256')), digest(installedBinaries.node) + '\n');
    // Base provenance is supplied independently of the active owner application.
    await put(join(directory, 'base-origin'), installed);
  }

  for (const dir of [
    data,
    updates,
    join(data, 'tmp'),
    physical(admin),
    physical('/private/etc/pf.anchors'),
    physical('/Library/LaunchDaemons'),
    physical('/private/etc/ssh'),
  ])
    await originals.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const sha of [original, prepared, final, foreign, ...(exact ? [originalBase] : [])])
    stages.set(sha, await stage(sha));
  await put(physical(join(admin, 'install.lease.sqlite')), '');
  for (const dir of ['/private/etc/ssh', '/private/etc/pf.anchors', '/Library/LaunchDaemons'])
    await originals.chmod(physical(dir), 0o755);

  await put(physical(join('/private/etc/ssh', 'ssh_host_ed25519_key')), 'synthetic key');

  const platform = require('../../../base/install-platform.js');
  const origin = require('../../../base/release-pipeline.js');
  const pf = require('../../../base/pf-reference.js');
  const transaction = require('../../../base/activation-state.js');
  const installerPath = require.resolve('../../../base/install-production.js');
  const modulePaths = [
    installerPath,
    require.resolve('../../../base/installation-release.js'),
    join(dirname(installerPath), 'publisher-verification.js'),
    ...(realOwner
      ? [
          require.resolve('../../../base/install-owner.js'),
          require.resolve('../../../base/launcher.js'),
        ]
      : []),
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
  for (const method of ['getuid', 'geteuid'] as const)
    t.mock.method(credentials, method, () => (ownerContext.getStore() ? owner.uid : 0));
  for (const method of ['getgid', 'getegid'] as const)
    t.mock.method(credentials, method, () => (ownerContext.getStore() ? owner.gid : 0));
  if (realOwner) {
    // The root and owner handlers overlap while waiting on IPC. Route standard streams
    // and IPC through the synthetic owner context for each invocation.
    for (const name of ['stdin', 'stdout', 'connected', 'send', 'disconnect'] as const) {
      const saved = Object.getOwnPropertyDescriptor(process, name);
      Object.defineProperty(process, name, {
        configurable: true,
        get: () => {
          const io = ownerContext.getStore()?.io;
          return io ? io[name] : saved?.get ? saved.get.call(process) : saved?.value;
        },
      });
      t.after(() => {
        if (saved) Object.defineProperty(process, name, saved);
        else Reflect.deleteProperty(process, name);
      });
    }
    const once = process.once;
    t.mock.method(
      process,
      'once',
      (name: string | symbol, listener: (...args: unknown[]) => void) => {
        const events = ownerContext.getStore()?.io?.events;
        if (events && (name === 'message' || name === 'disconnect')) {
          events.once(name, listener);
          return process;
        }
        return once.call(process, name, listener);
      },
    );
  }
  function runOwner(mode: string, sha: string, io: OwnerIO): Promise<void> {
    return ownerContext.run({ io }, () => {
      const { ownerActivation } = require('../../../base/install-owner.js');
      return ownerActivation(mode, { home: owner.home, sha, data, app, releases }, migration);
    });
  }
  t.mock.method(process, 'cwd', () => '/');
  for (const method of [
    'access',
    'chmod',
    'mkdir',
    'opendir',
    'readdir',
    'rm',
    'rmdir',
    'writeFile',
  ] as const) {
    t.mock.method(fs, method, (file: string, ...args: unknown[]) => {
      const invoke = originals[method] as (...args: unknown[]) => unknown;
      return invoke(physical(file), ...args);
    });
  }
  t.mock.method(fs, 'unlink', async (file: string) => {
    await originals.unlink(physical(file));
    afterUnlink?.(file);
  });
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
    if (file === fence && ownerContext.getStore()) await beforeOwnerFence?.();
    const stat = await lstat(file);
    const owned =
      file === owner.home ||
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
    beforePublish?.(to);
    await originals.rename(physical(from), physical(to));
    if (to === workerPath) await afterWrite?.();
    if (to === bootFile) bootWrites.push((await json(bootFile)).sha);
    afterPublish?.(to);
  });
  t.mock.method(fs, 'readFile', (file: string, options?: BufferEncoding) => {
    if (file === pending && failSettlement) throw Error('synthetic interruption of journal access');
    if (file === workerPath) reads++;
    return options ? originals.readFile(physical(file), options) : read(file);
  });
  t.mock.method(
    transaction,
    'exclusive',
    (file: string, work: Parameters<typeof exclusive>[1], retryBusy?: boolean) => {
      const lock = physical(file);
      if (file === join(admin, 'install') && holdsExclusive(lock)) {
        systemContentions++;
        onSystemContention?.();
      }
      return exclusive(lock, work, retryBusy);
    },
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
      if (file === pending && failSettlement)
        throw Error('synthetic interruption of journal access');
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
    'requireInstalledWorker',
    async (info: { workerDigest?: string; runtime: { planner: string } }) => {
      if (!info.workerDigest) return;
      assert.equal(digest(await read(workerPath)), info.workerDigest);
      assert.equal(digest(await read(join(root, planner))), info.runtime.planner);
    },
  );
  t.mock.method(
    platform,
    'readOwnerStage',
    (home: string, uid: number, relative: string, _mode: number, limit: number) => {
      assert.deepEqual([home, uid], [owner.home, owner.uid]);
      assert.ok(relative.includes('/install-staging/') || relative.includes('/updates/'));
      return read(join(home, relative)).then((bytes) => {
        assert.ok(bytes.length <= limit);
        return bytes;
      });
    },
  );
  t.mock.method(platform, 'localOwner', async () => {
    if (!atConsole) throw Error('boundary-account');
    return owner;
  });
  t.mock.method(platform, 'installedOwner', async (uid: number) => {
    assert.equal(uid, owner.uid);
    return owner;
  });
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
    return currentBoot;
  });
  t.mock.method(platform, 'pfSnapshot', async () => ({}));
  t.mock.method(platform, 'sshSnapshot', async () => undefined);
  t.mock.method(platform, 'expectedPfPolicy', async () => rules);
  t.mock.method(platform, 'verifyPfRules', () => true);
  t.mock.method(platform, 'livePfPolicy', async () => ({ ...rules, rules: '' }));
  t.mock.method(platform, 'requireBootEvidence', async (info: object, allowPriorBoot = false) => {
    const evidence = await json(bootFile);
    if (platform.matchesBootEvidence(evidence, info, currentBoot)) return true;
    if (allowPriorBoot && platform.matchesBootEvidence(evidence, info, evidence.bootId))
      return false;
    throw Error('boundary-pf');
  });
  t.mock.method(platform, 'checkSshContexts', async () => {
    const file = '/private/etc/ssh/authorized_keys/dev';
    assert.equal((await read(file)).toString(), 'restrict,from="127.0.0.1" ' + keys.dev + '\n');
    assert.deepEqual(acl.get((await lstat(file)).ino.toString()), ['user:dev allow read']);
  });
  t.mock.method(platform, 'checkLiveBoundary', async () => {
    boundaries++;
    await beforeBootCheck?.();
    if (!hasLiveEvidence) throw Error('boundary-pf-effects');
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
  t.mock.method(
    origin,
    'stageReleaseFromOrigin',
    async ({ commit }: { commit: string }, { mode }: { mode: string }) => {
      observedTarget = commit;
      assert.ok(stages.has(commit));
      const selected = stages.get(commit)!;
      return exact && mode === 'initial' ? { ...selected, checks: 'pinned' } : selected;
    },
  );
  t.mock.method(
    platform,
    'run',
    async (
      tool: string,
      args: string[],
      options?: { input?: Buffer; uid?: number; gid?: number },
    ) => {
      if (tool === '/sbin/pfctl' || tool === '/usr/bin/plutil') {
        assert.ok(['-n', '-lint'].includes(args[0]));
        return Buffer.alloc(0);
      }
      assert.equal(tool, node);
      if (args[1] === '-e') {
        const [, , , separator, home, uid, gid, sha, mode] = args;
        assert.deepEqual(
          [separator, home, uid, gid, options?.uid, options?.gid],
          ['--', owner.home, String(owner.uid), String(owner.gid), owner.uid, owner.gid],
        );
        assert.ok(mode === 'check' || mode === 'digest');
        inventories.push(sha);
        const { verifyInventory } = require('../../../base/launcher.js');
        const files = await ownerContext.run({}, () =>
          verifyInventory(
            join(releases, sha),
            join(data, 'accepted', sha + '.json'),
            sha,
            owner.uid,
          ),
        );
        return Buffer.from(mode === 'digest' ? receiptDigest(files) : 'ok');
      }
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
          break;
        case 'finish-initial':
          initialFinishes++;
          break;
        case 'prepare-initial':
          assert.ok(options?.input);
          assert.ok((deserialize(options.input) as Payload).files.length);
          break;
        case 'activation-status':
        case 'recover-activation':
        case 'finish-activation': {
          if (mode === 'finish-activation') finishes.push(deserialize(options!.input!) as Handoff);
          if (!realOwner) return Buffer.from(JSON.stringify(state()));
          const stdin = new PassThrough();
          stdin.end(options?.input);
          const chunks: Buffer[] = [];
          const stdout = new Writable({
            write(chunk: Buffer, _encoding, done) {
              chunks.push(chunk);
              done();
            },
          });
          if (mode === 'recover-activation') {
            assert.ok(options?.input);
            recoveries.push(deserialize(options.input) as Handoff);
          }
          await runOwner(mode, sha, { stdin, stdout });
          if (mode === 'recover-activation') afterRecovery?.();
          return Buffer.concat(chunks);
        }
        default:
          assert.fail('unexpected owner operation: ' + mode);
      }
      return Buffer.alloc(0);
    },
  );
  t.mock.method(child, 'execFileSync', (tool: string, args: string[], options: ExecOptions) => {
    if (realOwner && tool === '/bin/ps') {
      assert.ok(ownerContext.getStore());
      assert.deepEqual(args, ['-p', String(process.ppid), '-o', 'uid=']);
      return '0\n';
    }
    assert.ok(['/usr/bin/tar', '/usr/bin/codesign', '/usr/sbin/spctl'].includes(tool));
    if (tool === '/usr/bin/tar') return exec(tool, args, options);
    const bytes = require('node:fs').readFileSync(physical(args.at(-1)!)) as Buffer;
    assert.ok(
      exact
        ? payloads.get(digest(bytes))?.equals(bytes)
        : bytes.equals(nodeBytes) || bytes.equals(codexBytes),
    );
    return Buffer.alloc(0);
  });
  const spawn = child.spawn;
  function ownerTransport(sha: string) {
    const events = new EventEmitter();
    const stdin = new PassThrough();
    const input = new PassThrough();
    const chunks: Buffer[] = [];
    let reply: { state: State } | undefined;
    let operation: string | undefined;
    const transport = Object.assign(new EventEmitter(), {
      stdin,
      connected: true,
      kill() {
        if (!this.connected) return;
        this.connected = false;
        events.emit('disconnect');
      },
      send(value: string, done: () => void) {
        ownerOperations.push(value);
        operation = value;
        void Promise.resolve()
          .then(() => (value === 'commit' ? seeDecision?.() : undefined))
          .then(() => {
            events.emit('message', value);
            done();
          })
          .catch((error: Error) => {
            if (error instanceof assert.AssertionError) decisionError = error;
            this.kill();
          });
      },
    });
    stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    stdin.on('end', async () => {
      const bytes = Buffer.concat(chunks);
      const { selection } = deserialize(bytes) as { selection: Handoff };
      const attempt: (typeof ownerAttempts)[number] = { selection, ready: false };
      ownerAttempts.push(attempt);
      const io: OwnerIO = {
        stdin: input,
        events,
        get connected() {
          return transport.connected;
        },
        send(message, done) {
          if (message === 'ready') {
            attempt.ready = true;
            transport.emit('message', message);
          } else reply = message;
          done?.();
        },
        disconnect: () => transport.kill(),
      };
      input.end(bytes);
      try {
        await runOwner('activate-update', sha, io);
      } catch (error) {
        if (error instanceof assert.AssertionError) decisionError = error;
        attempt.error = error instanceof Error ? error.message : 'owner transport disconnected';
      } finally {
        try {
          if (operation === 'commit' && state().current === selection.sha) {
            commits++;
            await afterDecision?.();
          }
          if (reply) transport.emit('message', reply);
        } catch (error) {
          if (error instanceof assert.AssertionError) decisionError = error;
        } finally {
          transport.connected = false;
          transport.emit('close', reply ? 0 : 1);
        }
      }
    });
    return transport;
  }
  t.mock.method(child, 'spawn', (tool: string, args: string[], options: SpawnOptions) => {
    if (tool === '/usr/bin/tar') return spawn(tool, args, options);
    if (realOwner && tool === '/usr/bin/env') {
      assert.ok(ownerContext.getStore());
      assert.ok(String(options.cwd).startsWith(releases + '/'));
      assert.equal(args[4], node);
      assert.ok(args[6] === '-e' || args[7] === '--self-check');
      const check = new EventEmitter();
      queueMicrotask(() => check.emit('close', 0));
      return check;
    }
    assert.equal(tool, node);
    assert.equal(args[2], 'activate-update');
    if (realOwner) return ownerTransport(args[3]);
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
    installApprovedSystem(
      sha: string,
      initial: boolean,
      legacy?: undefined,
      recovery?: string,
    ): Promise<void>;
    restoreBootBoundary(): Promise<void>;
    recoveryConfirmation(selection: Handoff): Promise<string>;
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
  async function seeded(
    baseSha: string,
    current: string,
    previous: string | null,
    inherited = false,
  ) {
    await seedBase(baseSha, current === final ? final : current === prepared ? prepared : original);
    const source = stages.get(current)!;
    const model = expectedPlan(baseSha, current === final);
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
    if (realOwner) {
      for (const name of ['ssh_config', 'known_hosts']) {
        const file = model.plan.files.find(({ path }) => path === join(data, name));
        assert.ok(file);
        await put(file.path, file.content, file.mode);
      }
    }
    const installedBinaries = await binaries(baseSha);
    await put(
      physical(join(root, 'executor/share', baseSha, 'codex')),
      installedBinaries.codex,
      0o755,
    );
    await put(
      physical(join(admin, 'pf-reference/helper-' + digest(installedBinaries.pfHelper))),
      installedBinaries.pfHelper,
      0o500,
    );
    seedDb({ current, previous });
    await originals.chmod(dbPath, 0o600);
    await seedProof(current, previous ?? foreign);
    if (previous && stages.has(previous))
      await seedProof(previous, previous === prepared ? original : foreign);
    const pfContent = await read('/private/etc/pf.anchors/foliome');
    const info = {
      sha: baseSha,
      initialSha: proofSha,
      initialWorkflow: workflow(exact ? originalBase : original),
      pinnedCheckBlobs: fixturePins,
      keySetSha256: keySetSha256(keys),
      version: baseSha === originalBase ? '1.0.24' : source.version,
      ownerUid: owner.uid,
      executorUid: agent.uid,
      executorGuid: agent.guid,
      pfRules: rules.rules,
      pfDigest: digest(pfContent),
      runtime: {
        ...runtime(exact ? baseSha : current),
        planner: digest(await read(join(root, planner))),
      },
      ...(baseSha !== originalBase &&
        !inherited && {
          workerDigest: digest(model.worker.content),
          transition: {
            kind: 'update',
            sha: baseSha,
            current: baseSha === final ? prepared : original,
            previous: baseSha === final ? original : null,
            version: source.version,
            fromVersion: version(baseSha === final ? prepared : original),
            workflow: source.workflow,
            password: true,
          },
        }),
    };
    await put(physical(authority), encodeInstallationRelease(info), 0o644);
    await put(
      physical(bootFile),
      JSON.stringify({
        sha: baseSha,
        bootId: currentBoot,
        pfDigest: info.pfDigest,
        executorUid: agent.uid,
        executorGuid: agent.guid,
        ...(info.workerDigest && {
          workerDigest: info.workerDigest,
          planner: info.runtime.planner,
        }),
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
    if (!(await exists(join(releases, sha)))) await seedProof(sha, source.current);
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
    recover: (sha: string, confirmation: string) =>
      installer.installApprovedSystem(sha, false, undefined, confirmation),
    reboot() {
      currentBoot = boot.slice(0, -1) + String(++bootNumber);
      atConsole = false;
    },
    logIn() {
      atConsole = true;
    },
    bootId: () => currentBoot,
    liveEvidence(available: boolean) {
      hasLiveEvidence = available;
    },
    seeded,
    seedProof,
    state,
    dataState,
    expectedPlan,
    handoff,
    installer,
    launch(
      confirm: () => Promise<boolean>,
      authorize: (sha: string, confirmation: string) => Promise<void>,
    ) {
      const { launchOwner } = require('../../../base/launcher.js');
      return ownerContext.run({}, () =>
        launchOwner({
          home: owner.home,
          confirm,
          authorize: (sha: string, confirmation: string) =>
            ownerContext.exit(() => authorize(sha, confirmation)),
        }),
      ) as Promise<boolean>;
    },
    pending,
    fence,
    authority,
    bootFile,
    transitionResult,
    async verifyInstalledFiles(plan: Plan) {
      for (const file of plan.files.filter(({ uid }) => uid === 0)) {
        assert.deepEqual(await read(file.path), Buffer.from(file.content), file.path);
        const installed = await lstat(file.path);
        assert.equal(installed.mode & 0o7777, file.mode, file.path);
        assert.deepEqual(acl.get(installed.ino.toString()) ?? [], file.acl ?? [], file.path);
      }
    },
    useMigration(port: Migration) {
      assert.equal(realOwner, true);
      migration = port;
    },
    observe: () => ({
      observedTarget,
      boundaries,
      commits,
      reads,
      bootWrites,
      ownerAttempts,
      ownerOperations,
      recoveries,
      finishes,
      inventories,
      systemContentions,
      initialFinishes,
    }),
    hooks(hooks: {
      initial?: () => Promise<void>;
      before?: () => Promise<void>;
      after?: () => Promise<void>;
      wrote?: () => Promise<void>;
      recovered?: () => void;
      interrupted?: boolean;
      beforePublish?: (file: string) => void;
      afterPublish?: (file: string) => void;
      afterUnlink?: (file: string) => void;
      beforeOwnerFence?: () => Promise<void>;
      beforeBootCheck?: () => Promise<void>;
      onSystemContention?: () => void;
    }) {
      seeInitial = hooks.initial;
      seeDecision = hooks.before;
      afterDecision = hooks.after;
      afterWrite = hooks.wrote;
      afterRecovery = hooks.recovered;
      failSettlement = hooks.interrupted ?? false;
      beforePublish = hooks.beforePublish;
      afterPublish = hooks.afterPublish;
      afterUnlink = hooks.afterUnlink;
      beforeOwnerFence = hooks.beforeOwnerFence;
      beforeBootCheck = hooks.beforeBootCheck;
      onSystemContention = hooks.onSystemContention;
    },
  };
}

type Stand = Awaited<ReturnType<typeof rootStand>>;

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

const support = {
  baselineManifest,
  boot,
  digest,
  final: syntheticTarget,
  foreign,
  interrupted,
  oldPlanner,
  original,
  originalBase,
  planner,
  prepared: syntheticPrepare,
  put,
  root,
  rootStand,
  releaseStand,
  setting,
  workerPath,
};

export type RootStandSupport = typeof support;
export type { Planner, Stand };
module.exports = support;
