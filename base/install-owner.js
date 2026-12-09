'use strict';

// This fixed entry runs after dropping to the verified console UID. It owns only
// the inert application tree and the first SQLite marker.
const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { deserialize } = require('node:v8');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');
const {
  exclusive,
  initialDatabasePaths,
  marker,
  readMarker,
  sameSelection,
  activationCommitted,
  commitActivation,
  finishActivationMigration,
} = require('./activation-state.js');
const {
  preflightAcceptedRelease,
  preflightSelection,
  releaseProof,
  savedCurrentMetadata,
  verifyInventory,
} = require('./launcher.js');
const { installationJournal, stat, syncDirectory } = require('./install-transaction.js');
const {
  isReleaseNewer,
  parseHandoff,
  readInstallationRelease,
} = require('./installation-release.js');
const { hasCleanInstallerEnvironment, requireAcl } = require('./install-platform.js');

const root = '/Library/Application Support/Foliome';
const shaPattern = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const maxPayload = 96 * 1024 * 1024;
const maxUpdatePayload = 384 * 1024 * 1024;
const uid = process.getuid();
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function requireDir(dir, mode = 0o700) {
  const s = await fs.lstat(dir);
  if (!s.isDirectory() || s.uid !== uid || (s.mode & 0o7777) !== mode) throw Error('owner-path');
}

function ownedFile(s, mode) {
  return s?.isFile() && s.uid === uid && s.nlink === 1 && (s.mode & 0o7777) === mode;
}

async function ensureDir(dir) {
  try {
    await fs.mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await requireDir(dir);
}

async function profileParent(dir, create = false) {
  if (create && !(await stat(dir))) await ensureDir(dir);
  const s = await fs.lstat(dir);
  if (!s.isDirectory() || s.uid !== uid || s.mode & 0o7022) throw Error('owner-path');
}

async function input(limit = maxPayload, optional = false) {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) throw Error('owner-input');
    chunks.push(chunk);
  }
  if (size === 0 && optional) return null;
  return deserialize(Buffer.concat(chunks, size));
}

async function prepare({ sha, data, app, releases }, payload, verifyOnly = false) {
  const { files, settings } = payload;
  if (
    !Array.isArray(files) ||
    !files.length ||
    files.length > 2200 ||
    (settings !== undefined &&
      (!Array.isArray(settings) ||
        settings.length !== 2 ||
        settings.some((value) => typeof value !== 'string' || value.length > 4096)))
  )
    throw Error('owner-input');
  const release = path.join(releases, sha);
  const scratch = path.join(releases, '.install-' + sha);
  const receipt = path.join(data, 'accepted', sha + '.json');
  const ssh = path.join(data, 'ssh_config');
  const hosts = path.join(data, 'known_hosts');
  const hashes = Object.create(null);
  for (const file of files) {
    const parts = file.path.split('/');
    if (
      file.path.length > 1024 ||
      parts.some(
        (part) => !/^[A-Za-z0-9_@.+-]{1,255}$/.test(part) || part === '.' || part === '..',
      ) ||
      ![0o600, 0o700].includes(file.mode) ||
      !sha256.test(file.hash) ||
      !Buffer.isBuffer(file.bytes) ||
      digest(file.bytes) !== file.hash ||
      Object.hasOwn(hashes, file.path)
    )
      throw Error('owner-input');
    hashes[file.path] = file.hash;
  }
  if (!Object.hasOwn(hashes, 'core/system-entrypoint.ts')) throw Error('owner-input');

  const journalDir = path.join(data, 'owner-install');
  if (!verifyOnly) await ensureDir(journalDir);
  const journal = installationJournal(journalDir, async (target) => {
    if (
      ![ssh, hosts].includes(target) &&
      !(
        path.dirname(target) === path.join(data, 'accepted') &&
        /^[a-f0-9]{40}\.json$/.test(path.basename(target))
      )
    )
      throw Error('owner-path');
    await requireDir(path.dirname(target));
  });
  if (!verifyOnly) await journal.recover();
  if (await stat(release)) {
    // Only allow the exact privately published bytes on a retry.
    const expected = JSON.stringify({ sha, files: hashes });
    if (
      !ownedFile(await fs.lstat(receipt), 0o600) ||
      (await fs.readFile(receipt, 'utf8')) !== expected
    )
      throw Error('owner-receipt');
    await verifyInventory(release, receipt, sha, uid);
  } else {
    if (verifyOnly) throw Error('owner-receipt');
    const expected = JSON.stringify({ sha, files: hashes });
    const previousReceipt = await stat(receipt);
    if (
      previousReceipt &&
      (!ownedFile(previousReceipt, 0o600) || (await fs.readFile(receipt, 'utf8')) !== expected)
    )
      throw Error('owner-receipt');
    const oldScratch = await stat(scratch);
    if (oldScratch) {
      await requireDir(scratch);
      await fs.rm(scratch, { recursive: true });
    }
    await fs.mkdir(scratch, { mode: 0o700 });
    try {
      for (const file of files) {
        const target = path.join(scratch, file.path);
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await fs.writeFile(target, file.bytes, { flag: 'wx', mode: file.mode });
      }
      await requireDir(app);
      if (!previousReceipt) {
        const transfer = await journal.begin();
        try {
          await transfer.replace(
            receipt,
            (file) => fs.writeFile(file, expected, { flag: 'wx', mode: 0o600 }),
            (s) => {
              if (s) throw Error('owner-receipt');
            },
          );
          await transfer.commit();
        } finally {
          await journal.recover();
        }
      }
      await fs.rename(scratch, release);
      await syncDirectory(releases);
    } finally {
      if (await stat(scratch)) await fs.rm(scratch, { recursive: true });
    }
  }

  if (settings === undefined) {
    if (verifyOnly) throw Error('owner-input');
    return;
  }
  if (verifyOnly) {
    for (const [index, target] of [ssh, hosts].entries()) {
      const existing = await fs.lstat(target);
      if (
        !ownedFile(existing, 0o600) ||
        existing.size > 4096 ||
        (await fs.readFile(target, 'utf8')) !== settings[index]
      )
        throw Error('owner-path');
    }
    return;
  }
  const config = await journal.begin();
  try {
    for (const [target, contents] of [
      [ssh, settings[0]],
      [hosts, settings[1]],
    ]) {
      const existing = await stat(target);
      if (existing) {
        if (
          !ownedFile(existing, 0o600) ||
          existing.size > 4096 ||
          (await fs.readFile(target, 'utf8')) !== contents
        )
          throw Error('owner-path');
        continue;
      }
      await config.replace(
        target,
        (file) => fs.writeFile(file, contents, { flag: 'wx', mode: 0o600 }),
        (s) => {
          if (s) throw Error('owner-path');
        },
      );
    }
    await config.commit();
  } finally {
    await journal.recover();
  }
}

function requireRootParent() {
  if (
    execFileSync('/bin/ps', ['-p', String(process.ppid), '-o', 'uid='], {
      env: {},
      cwd: '/',
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 1024,
    }).trim() !== '0'
  )
    throw Error('owner-authority');
}

async function requireInitialAuthority(sha) {
  requireRootParent();
  const approved = await readInstallationRelease();
  if (approved.sha !== sha || approved.initialSha !== sha || approved.ownerUid !== uid)
    throw Error('owner-authority');
}

async function requireInitialMarker(file, sha, links = 1) {
  const entry = await fs.lstat(file);
  if (
    !entry.isFile() ||
    entry.uid !== uid ||
    entry.nlink !== links ||
    (entry.mode & 0o7777) !== 0o600
  )
    throw Error('owner-database');
  const wal = await stat(file + '-wal');
  const shm = await stat(file + '-shm');
  if (
    (await stat(file + '-journal')) ||
    !!wal !== !!shm ||
    (wal && (!ownedFile(wal, 0o600) || !ownedFile(shm, 0o600)))
  )
    throw Error('owner-database');
  const source = pathToFileURL(file);
  if (!wal) source.searchParams.set('immutable', '1');
  const db = new DatabaseSync(source, { readOnly: true, defensive: true });
  try {
    const state = marker(db);
    if (state?.current !== sha || state.previous !== null) throw Error('owner-database');
  } finally {
    db.close();
  }
}

function sameInitialLink(active, pending) {
  return (
    active?.isFile() &&
    pending?.isFile() &&
    active.uid === uid &&
    pending.uid === uid &&
    active.nlink === 2 &&
    pending.nlink === 2 &&
    (active.mode & 0o7777) === 0o600 &&
    (pending.mode & 0o7777) === 0o600 &&
    active.dev === pending.dev &&
    active.ino === pending.ino
  );
}

async function alreadyActive(live, staging, sha) {
  const active = await stat(live);
  if (!active) return false;
  await requireInitialMarker(live, sha, sameInitialLink(active, await stat(staging)) ? 2 : 1);
  return true;
}

async function prepareInitialDatabase({ sha, data, releases }) {
  const { live, staging } = initialDatabasePaths(data, sha);
  if (await alreadyActive(live, staging, sha)) return;
  for (const suffix of ['', '-journal', '-shm', '-wal'])
    if (await stat(live + suffix)) throw Error('owner-database');
  for (const suffix of ['', '-journal', '-shm', '-wal']) {
    const stale = await stat(staging + suffix);
    if (stale) {
      if (!ownedFile(stale, 0o600)) throw Error('owner-database');
      await fs.unlink(staging + suffix);
    }
  }
  const file = await fs.open(staging, 'wx', 0o600);
  await file.close();
  const release = path.join(releases, sha);
  await verifyInventory(release, path.join(data, 'accepted', sha + '.json'), sha, uid);
  const db = new DatabaseSync(staging, { defensive: true });
  try {
    // On first install the accepted release initializes the same schema used by
    // its ordinary entry. This process has the owner's UID and no root groups.
    const { createActionProtocol } = require(
      path.join(release, 'core/adapters/store/action-protocol.ts'),
    );
    const { createTextSnapshotStore } = require(
      path.join(release, 'core/adapters/store/text-snapshot-store.ts'),
    );
    createActionProtocol(db, Date.now);
    createTextSnapshotStore(db, Date.now);
    db.exec('BEGIN IMMEDIATE');
    db.exec(
      'CREATE TABLE activation_state (id INTEGER PRIMARY KEY CHECK (id = 1), current_sha TEXT NOT NULL, previous_sha TEXT) STRICT',
    );
    db.prepare('INSERT INTO activation_state VALUES (1, ?, NULL)').run(sha);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  await requireInitialMarker(staging, sha);
  await syncDirectory(data);
}

const systemAppName = 'Система.app';
const systemAppScript = `
ObjC.import('AppKit');
function run() {
  const previous = ($.NSEvent.modifierFlags & $.NSEventModifierFlagOption) !== 0;
  const task = $.NSTask.alloc.init;
  task.launchPath = '/Library/Application Support/Foliome/base/launch';
  task.arguments = previous ? ['--previous'] : [];
  task.currentDirectoryPath = '/';
  task.environment = $({});
  const sink = $.NSFileHandle.fileHandleWithNullDevice;
  task.standardInput = sink;
  task.standardOutput = sink;
  task.standardError = sink;
  task.launch;
}
`.trim();

async function verifySystemApp(bundle) {
  const executable = path.join(bundle, 'Contents/MacOS/applet');
  const script = path.join(bundle, 'Contents/Resources/Scripts/main.scpt');
  let entries = 0;
  async function visit(dir) {
    await requireDir(dir);
    await requireAcl(dir, []);
    for await (const { name } of await fs.opendir(dir)) {
      if (++entries > 64) throw Error('owner-app');
      const file = path.join(dir, name);
      const info = await fs.lstat(file);
      if (info.isDirectory()) await visit(file);
      else {
        if (!ownedFile(info, file === executable ? 0o700 : 0o600)) throw Error('owner-app');
        await requireAcl(file, []);
      }
    }
  }
  await visit(bundle);
  if (!ownedFile(await fs.lstat(executable), 0o700) || !ownedFile(await fs.lstat(script), 0o600))
    throw Error('owner-app');
  const options = { cwd: '/', env: {}, timeout: 10000, maxBuffer: 65536, encoding: 'utf8' };
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', bundle], options);
  if (execFileSync('/usr/bin/osadecompile', [script], options).trim() !== systemAppScript)
    throw Error('owner-app');
}

async function installSystemApp(app) {
  await requireDir(app);
  await requireAcl(path.dirname(app), []);
  await requireAcl(app, []);
  const bundle = path.join(app, systemAppName);
  const scratch = path.join(app, '.system-app');
  if (await stat(scratch)) {
    await requireDir(scratch);
    await requireAcl(scratch, []);
    await fs.rm(scratch, { recursive: true });
  }
  if (await stat(bundle)) return verifySystemApp(bundle);
  await fs.mkdir(scratch, { mode: 0o700 });
  try {
    const staged = path.join(scratch, systemAppName);
    execFileSync('/usr/bin/osacompile', ['-l', 'JavaScript', '-o', staged, '-e', systemAppScript], {
      cwd: scratch,
      env: { TMPDIR: scratch },
      timeout: 10000,
      stdio: 'ignore',
    });
    await verifySystemApp(staged);
    await fs.rename(staged, bundle);
    await syncDirectory(app);
  } finally {
    await fs.rm(scratch, { recursive: true });
  }
}

async function activate({ sha, data, releases }) {
  await requireInitialAuthority(sha);
  const release = path.join(releases, sha);
  await verifyInventory(release, path.join(data, 'accepted', sha + '.json'), sha, uid);
  const { live, staging } = initialDatabasePaths(data, sha);
  if (await alreadyActive(live, staging, sha)) return;
  for (const suffix of ['-journal', '-shm', '-wal'])
    if ((await stat(live + suffix)) || (await stat(staging + suffix)))
      throw Error('owner-database');
  await requireInitialMarker(staging, sha);
  await fs.link(staging, live);
  await syncDirectory(data);
  if (!sameInitialLink(await stat(live), await stat(staging))) throw Error('owner-database');
  await requireInitialMarker(live, sha, 2);
}

async function settleInitial(mode, { sha, data, app }) {
  requireRootParent();
  const { live, staging } = initialDatabasePaths(data, sha);
  const active = await stat(live);
  if (mode === 'initial-state') {
    if (active) {
      if (await stat(staging)) throw Error('owner-database');
      await requireInitialMarker(live, sha);
    }
    process.stdout.write(active ? 'existing' : 'absent');
    return;
  }
  if (mode === 'rollback-initial-existing') {
    if (await stat(staging)) throw Error('owner-database');
    await requireInitialMarker(live, sha);
    return;
  }
  if (mode === 'rollback-initial') {
    if (!active) {
      await syncDirectory(data);
      return;
    }
    if (!sameInitialLink(active, await stat(staging))) throw Error('owner-database');
    for (const file of [live, staging])
      for (const suffix of ['-journal', '-shm', '-wal'])
        if (await stat(file + suffix)) throw Error('owner-database');
    await requireInitialMarker(live, sha, 2);
    await fs.unlink(live);
    await syncDirectory(data);
    return;
  }
  await requireInitialAuthority(sha);
  if (!active) throw Error('owner-database');
  if (sameInitialLink(active, await stat(staging))) {
    await requireInitialMarker(live, sha, 2);
    await fs.unlink(staging);
  }
  await syncDirectory(data);
  await requireInitialMarker(live, sha);
  await installSystemApp(app);
}

// The installed P1 entry has no product migration. The same completion
// transaction is used by the decision and by recovery when one is supplied.
async function ownerActivation(mode, paths, migration) {
  requireRootParent();
  const { home, data, sha } = paths;
  const file = path.join(data, 'core.db');
  const lease = path.join(data, 'activation.json');
  if (mode !== 'activate-update') {
    async function status(recover, selection, finish = false) {
      if (!ownedFile(await fs.lstat(file), 0o600)) throw Error('owner-database');
      if (recover) {
        for (const suffix of ['-journal', '-wal', '-shm']) {
          const sidecar = await stat(file + suffix);
          if (sidecar && !ownedFile(sidecar, 0o600)) throw Error('owner-database');
        }
      }
      const selected = readMarker(file, recover);
      if (!selected) throw Error('owner-database');
      if (selection) {
        if (activationCommitted(selected, selection)) {
          if (finish && migration && selection.kind === 'update') {
            const authority = await readInstallationRelease();
            if (
              authority.ownerUid !== uid ||
              authority.sha !== selection.sha ||
              authority.version !== selection.version
            )
              throw Error('owner-authority');
            const db = new DatabaseSync(file, { defensive: true });
            try {
              db.exec('PRAGMA trusted_schema = OFF');
              finishActivationMigration(db, selection, migration);
            } finally {
              db.close();
            }
          }
        } else if (finish || !sameSelection(selected, selection)) throw Error('owner-database');
      }
      process.stdout.write(JSON.stringify(selected));
    }
    // SQLite may have to roll back an interrupted write before it can read its marker.
    if (mode === 'recover-activation' || mode === 'finish-activation') {
      const pending = await input(8192, true);
      const selection = pending && parseHandoff(pending);
      const finish = mode === 'finish-activation';
      if ((finish && !selection) || (selection && (selection.sha !== sha || !selection.password)))
        throw Error('owner-authority');
      return exclusive(lease, () => status(true, selection, finish), true);
    }
    return status(false);
  }
  if (!process.send || !process.connected) throw Error('owner-authority');
  const {
    payload,
    selection: pending,
    selectedNode,
    runtime,
    checks,
  } = await input(maxUpdatePayload);
  const selection = parseHandoff(pending);
  if (selection.sha !== sha || !selection.password) throw Error('owner-authority');
  await exclusive(lease, async () => {
    const live = await fs.lstat(file);
    function state(db) {
      db.exec('PRAGMA trusted_schema = OFF');
      return marker(db);
    }
    if (!ownedFile(live, 0o600)) throw Error('owner-database');
    if (!sameSelection(readMarker(file), selection)) throw Error('owner-database');
    const authority = await readInstallationRelease();
    if (authority.ownerUid !== uid) throw Error('owner-authority');
    const accepted = path.join(data, 'accepted');
    const updates = path.join(data, 'updates');
    for (const dir of [paths.app, paths.releases, accepted, updates]) {
      await requireDir(dir);
      await requireAcl(dir, []);
    }
    const active = await savedCurrentMetadata(
      { ...paths, accepted, uid },
      updates,
      selection,
      authority,
    );
    if (
      active.manifest.version !== selection.fromVersion ||
      !(selection.kind === 'update'
        ? isReleaseNewer(selection.version, selection.fromVersion)
        : isReleaseNewer(selection.fromVersion, selection.version))
    )
      throw Error('owner-authority');
    await prepare(paths, payload, true);
    const targetFiles = Object.fromEntries(payload.files.map(({ path, hash }) => [path, hash]));
    const target = await releaseProof({ ...paths, uid }, updates, sha, authority, targetFiles);
    if (
      target.checks !== checks ||
      !runtime ||
      ['node', 'codex', 'planner', 'pfHelper'].some(
        (key) => target.runtime[key] !== runtime[key],
      ) ||
      ['id', 'runId', 'attempt'].some((key) => target.workflow[key] !== selection.workflow[key]) ||
      (selection.kind === 'update' && target.previous !== selection.current)
    )
      throw Error('owner-authority');
    let runtimeWork;
    try {
      let runtimeNode;
      if (selectedNode !== undefined) {
        if (!Buffer.isBuffer(selectedNode) || digest(selectedNode) !== runtime.node)
          throw Error('owner-authority');
        const tmp = path.join(data, 'tmp');
        await requireDir(tmp);
        await requireAcl(tmp, []);
        runtimeWork = await fs.mkdtemp(path.join(tmp, 'runtime-'));
        runtimeNode = path.join(runtimeWork, 'node');
        await fs.writeFile(runtimeNode, selectedNode, { flag: 'wx', mode: 0o700 });
      }
      await preflightSelection(home, selection, runtimeNode, active.files, targetFiles);
      await prepare(paths, payload, true);
    } finally {
      if (runtimeWork) await fs.rm(runtimeWork, { recursive: true });
    }
    async function verifySource() {
      const now = await fs.lstat(file);
      if (!ownedFile(now, 0o600) || now.dev !== live.dev || now.ino !== live.ino)
        throw Error('owner-database');
    }
    await verifySource();
    if (!sameSelection(readMarker(file), selection)) throw Error('owner-database');
    const decision = new Promise((resolve, reject) => {
      process.once('message', resolve);
      process.once('disconnect', reject);
    });
    process.send('ready');
    const operation = await decision;
    if (operation !== 'commit' && operation !== 'status') throw Error('owner-authority');
    await verifySource();
    const db = new DatabaseSync(file, { readOnly: operation === 'status', defensive: true });
    try {
      const selected = state(db);
      if (!sameSelection(selected, selection)) throw Error('owner-database');
      if (operation === 'commit') {
        commitActivation(db, selection, sha);
        finishActivationMigration(db, selection, migration);
      }
      process.send({ state: state(db) }, () => process.disconnect());
    } finally {
      db.close();
    }
  });
}

async function main() {
  if (!hasCleanInstallerEnvironment()) throw Error('owner-boundary');
  const [mode, sha] = process.argv.slice(2);
  const user = os.userInfo();
  if (
    process.platform !== 'darwin' ||
    __filename !== path.join(root, 'base/install-owner.js') ||
    process.execPath !== path.join(root, 'base/node') ||
    process.argv.length !== 4 ||
    ![
      'prepare',
      'prepare-initial',
      'activate',
      'initial-state',
      'rollback-initial',
      'rollback-initial-existing',
      'finish-initial',
      'prepare-executor',
      'activate-update',
      'activation-status',
      'recover-activation',
      'finish-activation',
    ].includes(mode) ||
    !shaPattern.test(sha) ||
    !uid ||
    process.geteuid() !== uid ||
    user.uid !== uid ||
    user.gid !== process.getgid() ||
    process.getegid() !== user.gid ||
    process.getgroups().some((gid) => gid !== user.gid)
  )
    throw Error('owner-boundary');
  process.umask(0o077);
  const home = user.homedir;
  const library = path.join(home, 'Library');
  const support = path.join(library, 'Application Support');
  const application = path.join(support, 'Foliome');
  await requireDir(home);
  if (mode === 'prepare-executor') {
    if (user.username !== 'executor' || home !== '/Users/executor') throw Error('owner-path');
    for (const dir of [library, support]) await profileParent(dir, true);
    for (const dir of [application, path.join(application, 'codex'), path.join(application, 'tmp')])
      await ensureDir(dir);
    return;
  }
  for (const dir of [library, support]) await profileParent(dir);
  await requireDir(application);
  const data = path.join(application, 'data');
  await requireDir(data);
  const app = path.join(application, 'app');
  const releases = path.join(app, 'releases');
  if (
    ['activate-update', 'activation-status', 'recover-activation', 'finish-activation'].includes(
      mode,
    )
  )
    return ownerActivation(mode, { home, sha, data, app, releases });
  if (mode === 'prepare-initial') requireRootParent();
  await exclusive(path.join(data, 'activation.json'), async () => {
    if (
      ['initial-state', 'rollback-initial', 'rollback-initial-existing', 'finish-initial'].includes(
        mode,
      )
    )
      return settleInitial(mode, { sha, data, app });
    for (const dir of [app, releases, path.join(data, 'accepted'), path.join(data, 'tmp')])
      await ensureDir(dir);
    const keys = path.join(data, 'ssh');
    await requireDir(keys);
    for (const name of ['launch_ed25519', 'owner_ed25519'])
      if (!ownedFile(await fs.lstat(path.join(keys, name)), 0o600)) throw Error('owner-keys');
    const paths = { sha, data, app, releases };
    if (mode === 'activate') await activate(paths);
    else {
      await prepare(paths, await input());
      if (mode === 'prepare-initial') {
        await prepareInitialDatabase(paths);
        await preflightAcceptedRelease({
          home,
          systemRoot: root,
          sha,
          accept: (requested) => requested === sha,
          initial: true,
          compatible: true,
        });
      }
    }
  });
}

module.exports = { ownerActivation, prepare };

if (require.main === module)
  main().catch((error) => {
    process.exitCode = 1;
    if (
      process.connected &&
      ['self-check', 'incompatible', 'self-check-timeout', 'self-check-unavailable'].includes(
        error.message,
      )
    ) {
      process.send({ preflight: error.message }, () => process.disconnect());
      return;
    }
    if (process.connected) process.disconnect();
  });
