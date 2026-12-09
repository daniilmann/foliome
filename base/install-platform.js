// @ts-check
'use strict';

const fs = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { stat, syncDirectory } = require('./install-transaction.js');
const { maxRuntimeBytes } = require('./publisher-verification.js');

const root = '/Library/Application Support/Foliome';
const base = path.join(root, 'base');
const pfHelperFile = path.join(base, 'bin', 'foliome-pf-arm64');
const ssh = '/private/etc/ssh';
const sshMain = path.join(ssh, 'sshd_config');
const sshProfile = path.join(ssh, 'sshd_config.d/000-foliome.conf');
const hostFile = path.join(ssh, 'ssh_host_ed25519_key');
const pfFile = '/private/etc/pf.anchors/foliome';
const plist = '/Library/LaunchDaemons/foliome-pf.plist';
const rootFence = path.join(root, '.update-pending');
const bootEvidence = path.join(root, 'pf-boot.json');
const anchor = 'com.apple/foliome';
const executor = 'executor';
const executorHome = '/Users/executor';
const executorShell = '/bin/sh';
const staff = 20;
const guidPattern = /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/;
const uidRange = { first: 503, last: 59999 };
const sshService = 'system/com.openssh.sshd';
const sshJob = '/System/Library/LaunchDaemons/ssh.plist';
const shaPattern = /^[a-f0-9]{40}$/;
const privateKeyMode = 0o600;
const programs = new Set([
  '/bin/chmod',
  '/bin/launchctl',
  '/bin/ls',
  '/usr/bin/curl',
  '/usr/sbin/netstat',
  '/usr/sbin/sysctl',
  '/sbin/pfctl',
  '/usr/bin/dscl',
  '/usr/bin/id',
  '/usr/bin/osascript',
  '/usr/bin/perl',
  '/usr/bin/plutil',
  '/usr/bin/ssh-keygen',
  '/usr/bin/ssh-keyscan',
  '/usr/bin/sudo',
  '/usr/sbin/sshd',
  path.join(base, 'node'),
]);

function hasCleanInstallerEnvironment() {
  // macOS can supply this key even when the installer starts with env -i.
  if (process.platform === 'darwin') delete process.env.__CF_USER_TEXT_ENCODING;
  return Object.keys(process.env).length === 0;
}

/** @typedef {{input?: Buffer | string, limit?: number, timeout?: number, uid?: number,
 *             gid?: number, absent?: number, denied?: RegExp, quiet?: boolean,
 *             accepted?: number[]}} RunOptions */
/** @param {string} program @param {string[]} args @param {RunOptions} [options]
 *  @returns {Promise<Buffer | null>} */
function run(
  program,
  args,
  {
    input,
    limit = 65536,
    timeout = 10000,
    uid,
    gid,
    absent,
    denied,
    quiet = false,
    accepted = [],
  } = {},
) {
  if (!programs.has(program)) throw Error('boundary-program');
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: '/',
      env: denied ? { LC_ALL: 'C' } : {},
      stdio: [
        input === undefined ? 'ignore' : 'pipe',
        quiet ? 'ignore' : 'pipe',
        quiet ? 'ignore' : 'pipe',
      ],
      timeout,
      killSignal: 'SIGKILL',
      uid,
      gid,
    });
    /** @type {Buffer[]} */
    const output = [];
    /** @type {Buffer[]} */
    const errors = [];
    let total = 0;
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', (chunk) => {
        total += chunk.length;
        if (total > limit) child.kill('SIGKILL');
        else if (stream === child.stdout) output.push(chunk);
        else if (denied) errors.push(chunk);
      });
    }
    child.once('error', () => reject(Error('boundary-program')));
    child.once('close', (code) => {
      if (code === absent && absent !== undefined && total <= limit) resolve(null);
      else if (
        (code === 0 || code === 1) &&
        total <= limit &&
        denied?.test(Buffer.concat([...output, ...errors]).toString('utf8'))
      )
        resolve(null);
      else if ((code === 0 || (code !== null && accepted.includes(code))) && total <= limit)
        resolve(Buffer.concat(output));
      else reject(Error('boundary-program'));
    });
    if (child.stdin) {
      child.stdin.on('error', () => child.kill('SIGKILL'));
      child.stdin.end(input);
    }
  });
}

/** @param {string} program @param {string[]} args */
async function output(program, args) {
  const bytes = await run(program, args);
  if (!bytes) throw Error('boundary-program');
  return bytes.toString('utf8').trim();
}

/** @param {string} file */
async function acl(file) {
  const listing = await output('/bin/ls', ['-lde', file]);
  const entries = listing.split('\n').slice(1);
  if (entries.some((line) => !/^\s*\d+: /.test(line))) throw Error('boundary-permissions');
  return entries.map((line) => line.trim().replace(/^\d+: /, ''));
}

/** @param {import('node:fs').Stats | null} s @param {number} uid @param {number} mode
 *  @param {number} [gid] */
function fileMode(s, uid, mode, gid) {
  return (
    s?.isFile() &&
    s.nlink === 1 &&
    s.uid === uid &&
    (gid === undefined || s.gid === gid) &&
    (s.mode & 0o7777) === mode
  );
}

/** @param {import('node:fs').Stats | null} s @param {number} uid @param {number} mode
 *  @param {number} [gid] */
function dirMode(s, uid, mode, gid) {
  return (
    s?.isDirectory() &&
    s.uid === uid &&
    (gid === undefined || s.gid === gid) &&
    (s.mode & 0o7777) === mode
  );
}

/** @param {string} directory */
async function rootParents(directory) {
  const parents = directory === '/' ? [] : directory.slice(1).split('/');
  let target = '/';
  for (const part of ['', ...parents]) {
    target = path.join(target, part);
    const s = await fs.lstat(target);
    if (
      !s.isDirectory() ||
      s.uid !== 0 ||
      s.mode & 0o7022 ||
      (await acl(target)).some((entry) => entry !== 'group:everyone deny delete')
    )
      throw Error('boundary-permissions');
  }
}

async function etcAlias() {
  const alias = await fs.lstat('/etc');
  if (
    !alias.isSymbolicLink() ||
    alias.uid !== 0 ||
    !['private/etc', '/private/etc'].includes(await fs.readlink('/etc')) ||
    (await fs.realpath('/etc')) !== '/private/etc'
  )
    throw Error('boundary-permissions');
  await rootParents('/private/etc');
}

const fixed = new Set([
  base,
  path.join(root, 'installation.json'),
  path.join(root, 'channel'),
  path.join(root, 'executor'),
  path.join(root, 'executor/root'),
  path.join(root, 'executor/root/work'),
  path.join(root, 'executor/root/launch'),
  path.join(root, 'executor/root/owner-entry'),
  path.join(root, 'executor/root/channel-client'),
  path.join(root, 'executor/share'),
  path.join(root, 'installation-release.json'),
  bootEvidence,
  requireBootEvidence,
  path.join(ssh, 'authorized_keys'),
  path.join(ssh, 'authorized_keys/executor'),
  path.join(ssh, 'authorized_keys/dev'),
  path.join(ssh, 'sshd_config.d'),
  sshMain,
  sshProfile,
  hostFile,
  pfFile,
  plist,
]);

/** @param {string} target */
function isApprovedSystemPath(target) {
  if (fixed.has(target) || target === pfHelperFile || target === path.dirname(pfHelperFile))
    return true;
  const parts = target.slice(root.length + 1).split('/');
  return (
    target.startsWith(root + '/executor/share/') &&
    shaPattern.test(parts[2]) &&
    (parts.length === 3 || (parts.length === 4 && parts[3] === 'codex'))
  );
}

/** @param {string} target */
async function authorize(target) {
  if (!isApprovedSystemPath(target)) throw Error('install-files');
  await rootParents(path.dirname(target));
}

/** @param {string} file @param {string[]} entries */
async function setAcl(file, entries) {
  await run('/bin/chmod', ['-N', file]);
  for (const entry of entries) await run('/bin/chmod', ['+a', entry, file]);
  await requireAcl(file, entries);
}

/** @param {string} file @param {string[]} entries */
async function requireAcl(file, entries) {
  if (JSON.stringify(await acl(file)) !== JSON.stringify(entries))
    throw Error('boundary-permissions');
}

/** @param {string} file @param {number} mode @param {number} limit */
async function openProtectedFile(file, mode, limit) {
  await rootParents(path.dirname(file));
  const handle = await fs.open(
    file,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const opened = await handle.stat();
    if (!fileMode(opened, 0, mode, 0) || opened.size > limit) throw Error('boundary-permissions');
    await requireAcl(file, []);
    const named = await fs.lstat(file);
    if (opened.dev !== named.dev || opened.ino !== named.ino) throw Error('boundary-permissions');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** @param {string} file @param {number} mode @param {number} limit */
async function protectedDigest(file, mode, limit) {
  const handle = await openProtectedFile(file, mode, limit);
  try {
    const before = await handle.stat();
    if (before.size === 0 || before.size > limit) throw Error('boundary-permissions');
    const digest = createHash('sha256');
    let length = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, end: before.size - 1 })) {
      length += chunk.length;
      digest.update(chunk);
    }
    const after = await fs.lstat(file);
    if (
      length !== before.size ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.ctimeMs !== before.ctimeMs ||
      after.size !== before.size
    )
      throw Error('boundary-permissions');
    return digest.digest('hex');
  } finally {
    await handle.close();
  }
}

/** @param {string} sha @param {string} [expected] */
async function installedCodexDigest(sha, expected) {
  if (!shaPattern.test(sha)) throw Error('boundary-base');
  const digest = await protectedDigest(
    path.join(root, 'executor/share', sha, 'codex'),
    0o755,
    maxRuntimeBytes,
  );
  if (expected !== undefined && digest !== expected) throw Error('boundary-base');
  return digest;
}

/** @param {{workerDigest?: string, runtime?: {planner: string}}} authority
 * @param {string} [planner] */
async function requireInstalledWorker(authority, planner) {
  if (!authority.workerDigest) return;
  const actualPlanner =
    planner ??
    (await protectedDigest(path.join(base, 'system-install-layout.js'), 0o644, 8 * 1024 * 1024));
  if (
    actualPlanner !== authority.runtime?.planner ||
    (await protectedDigest(path.join(root, 'executor/root/launch'), 0o755, 65536)) !==
      authority.workerDigest
  )
    throw Error('boundary-base');
}

/**
 * @param {unknown} value
 * @param {{sha: string, pfDigest: string, executorUid: number, executorGuid: string, workerDigest?: string, runtime?: {planner: string}}} authority
 * @param {string} bootId
 */
function matchesBootEvidence(value, authority, bootId) {
  if (!value || typeof value !== 'object') return false;
  const evidence = /** @type {Record<string, unknown>} */ (value);
  return (
    Object.keys(evidence).length === (authority.workerDigest ? 8 : 6) &&
    (authority.workerDigest
      ? evidence.workerDigest === authority.workerDigest &&
        evidence.planner === authority.runtime?.planner
      : !Object.hasOwn(evidence, 'workerDigest') && !Object.hasOwn(evidence, 'planner')) &&
    typeof bootId === 'string' &&
    /^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/.test(bootId) &&
    evidence.bootId === bootId.toLowerCase() &&
    evidence.sha === authority.sha &&
    evidence.pfDigest === authority.pfDigest &&
    evidence.executorUid === authority.executorUid &&
    evidence.executorGuid === authority.executorGuid &&
    typeof evidence.checkedAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(evidence.checkedAt) &&
    Number.isFinite(Date.parse(evidence.checkedAt))
  );
}

/** @param {Parameters<typeof matchesBootEvidence>[1]} authority */
async function requireBootEvidence(authority, allowPriorBoot = false) {
  const handle = await openProtectedFile(bootEvidence, 0o644, 2048);
  try {
    const bytes = Buffer.alloc(2049);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size === bytes.length) throw Error('boundary-entry');
    const evidence = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)),
    );
    const bootId = await output('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']);
    if (matchesBootEvidence(evidence, authority, bootId)) return true;
    if (allowPriorBoot && matchesBootEvidence(evidence, authority, evidence?.bootId ?? ''))
      return false;
    throw Error('boundary-entry');
  } finally {
    await handle.close();
  }
}

async function checkOwnedBoundary() {
  if (
    process.platform !== 'darwin' ||
    process.arch !== 'arm64' ||
    process.execPath !== path.join(base, 'node') ||
    __filename !== path.join(base, 'install-platform.js') ||
    process.execArgv.join(' ') !== '--disable-sigusr1' ||
    process.cwd() !== '/' ||
    !hasCleanInstallerEnvironment()
  )
    throw Error('boundary-entry');
  const { readInstallationRelease } = require('./installation-release.js');
  const authority = await readInstallationRelease();
  if (
    authority.ownerUid !== process.getuid() ||
    authority.ownerUid !== process.geteuid() ||
    !authority.runtime?.pfHelper ||
    (await stat(rootFence))
  )
    throw Error('boundary-entry');
  await requireBootEvidence(authority);
  await requireInstalledWorker(authority);
  await canary();
  if (await stat(rootFence)) throw Error('boundary-entry');
}

/** @param {string} sha @param {string} mode */
async function requireExecutorEntry(sha, mode) {
  if (
    process.platform !== 'darwin' ||
    process.arch !== 'arm64' ||
    process.execPath !== path.join(base, 'node') ||
    __filename !== path.join(base, 'install-platform.js') ||
    process.execArgv.join(' ') !== '--disable-sigusr1' ||
    process.cwd() !== '/' ||
    !hasCleanInstallerEnvironment() ||
    !shaPattern.test(sha)
  )
    throw Error('boundary-entry');
  await rootParents(root);
  await requireAcl(root, []);
  const before = await fs.lstat(root, { bigint: true });
  const checkFence = async () => {
    if (await stat(rootFence)) throw Error('boundary-entry');
    const now = await fs.lstat(root, { bigint: true });
    if (before.dev !== now.dev || before.ino !== now.ino || before.ctimeNs !== now.ctimeNs)
      throw Error('boundary-entry');
  };
  await checkFence();

  const { readInstallationRelease } = require('./installation-release.js');
  const authority = await readInstallationRelease();
  if (!authority.runtime?.pfHelper) throw Error('boundary-entry');
  await requireBootEvidence(authority);
  await requireInstalledWorker(authority);
  const agent = await account(executor, true);
  if (
    authority.sha !== sha ||
    authority.executorUid !== agent.uid ||
    authority.executorGuid !== agent.guid ||
    agent.uid !== process.getuid() ||
    agent.uid !== process.geteuid() ||
    agent.gid !== staff ||
    agent.gid !== process.getgid() ||
    agent.gid !== process.getegid() ||
    agent.home !== executorHome ||
    agent.shell !== executorShell ||
    (await protectedDigest(path.join(root, 'installation.json'), 0o644, 4096)) !==
      createHash('sha256')
        .update(JSON.stringify({ executorName: executor, executorUid: agent.uid }) + '\n')
        .digest('hex') ||
    (await protectedDigest(pfFile, 0o644, 65536)) !== authority.pfDigest
  )
    throw Error('boundary-entry');
  if (mode !== 'executor-channel') await installedCodexDigest(sha, authority.runtime.codex);
  await canary();
  await checkFence();
  if (mode === 'executor-worker' || mode === 'executor-sign-in')
    await waitForExecutorNetwork(checkFence);
}

/** @param {string} value */
function numeric(value) {
  if (!/^[1-9][0-9]{0,9}$/.test(value) || Number(value) > 0x7fffffff)
    throw Error('boundary-account');
  return Number(value);
}

/** @param {string} record @param {string[]} required @param {string[]} [optional] */
function accountAttributes(record, required, optional = []) {
  const properties = /** @type {Record<string, string>} */ (Object.create(null));
  for (const line of record.split('\n')) {
    const [, label, value] = /^(dsAttrTypeNative:IsHidden|[A-Za-z]+): (.+)$/.exec(line) ?? [];
    const key = label === 'dsAttrTypeNative:IsHidden' ? 'IsHidden' : label;
    if ((!required.includes(key) && !optional.includes(key)) || Object.hasOwn(properties, key))
      throw Error('boundary-account');
    properties[key] = value;
  }
  if (required.some((key) => !Object.hasOwn(properties, key))) throw Error('boundary-account');
  return properties;
}

/** @param {string} name @param {boolean} [agent] */
async function account(name, agent = false) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(name)) throw Error('boundary-account');
  const attributes = ['UniqueID', 'PrimaryGroupID', 'NFSHomeDirectory', 'UserShell'];
  if (agent) attributes.push('RecordName', 'GeneratedUID', 'IsHidden');
  const record = await output('/usr/bin/dscl', ['.', '-read', '/Users/' + name, ...attributes]);
  const properties = accountAttributes(record, attributes);
  if (
    agent &&
    (properties.RecordName !== executor ||
      properties.IsHidden !== '1' ||
      !guidPattern.test(properties.GeneratedUID))
  )
    throw Error('boundary-account');
  const uid = numeric(properties.UniqueID);
  const gid = numeric(properties.PrimaryGroupID);
  const home = properties.NFSHomeDirectory;
  if (
    !/^\/Users\/[A-Za-z0-9_. -]+$/.test(home) ||
    (await output('/usr/bin/id', ['-u', name])) !== String(uid) ||
    (await output('/usr/bin/id', ['-g', name])) !== String(gid)
  )
    throw Error('boundary-account');
  return { uid, gid, home, shell: properties.UserShell, name, guid: properties.GeneratedUID };
}

/** @param {{home: string, uid: number, gid: number}} person */
async function profile(person) {
  await rootParents(path.dirname(person.home));
  if (
    !dirMode(await fs.lstat(person.home), person.uid, 0o700, person.gid) ||
    (await fs.realpath(person.home)) !== person.home
  )
    throw Error('boundary-account');
  // Allow macOS's stock delete-deny on a profile, never an access grant.
  const entries = await acl(person.home);
  if (entries.length && (entries.length !== 1 || entries[0] !== 'group:everyone deny delete'))
    throw Error('boundary-account');
}

async function localOwner() {
  const console = await fs.lstat('/dev/console');
  if (!console.isCharacterDevice() || console.uid < 501) throw Error('boundary-account');
  return installedOwner(console.uid);
}

/** @param {number} uid */
async function installedOwner(uid) {
  if (!Number.isSafeInteger(uid) || uid < 501) throw Error('boundary-account');
  const who = await account(await output('/usr/bin/id', ['-nu', String(uid)]));
  if (who.uid !== uid || ['dev', executor].includes(who.name)) throw Error('boundary-account');
  await profile(who);
  return who;
}

/** @param {number} uid */
function localUid(uid) {
  return output('/usr/bin/dscl', ['.', '-search', '/Users', 'UniqueID', String(uid)]);
}

/** @param {string} name */
async function userExists(name) {
  return (await run('/usr/bin/id', ['-u', name], { absent: 1 })) !== null;
}

async function executorExists() {
  return (
    (await output('/usr/bin/dscl', ['.', '-search', '/Users', 'RecordName', executor])) !== '' ||
    (await userExists(executor))
  );
}

/** @param {string} name @param {number} gid @param {typeof output} read */
async function requireUniqueGroup(name, gid, read) {
  const expected = name + '\t\tPrimaryGroupID = (\n    ' + gid + '\n)';
  for (const node of ['.', '/Search']) {
    if (
      (await read('/usr/bin/dscl', [node, '-search', '/Groups', 'PrimaryGroupID', String(gid)])) !==
      expected
    )
      throw Error('boundary-account');
  }
}

/**
 * macOS reports these groups even for a non-admin local account.
 * Verify the directory records rather than treating their GIDs as sufficient.
 * @param {string} effective @param {string} guid @param {typeof output} [read]
 */
async function checkExecutorGroups(effective, guid, read = output) {
  const groups = effective.split(' ').map(numeric);
  if (groups.some((gid) => ![12, 20, 61, 100, 399, 701, 702].includes(gid)))
    throw Error('boundary-account');

  const fields = ['RecordName', 'PrimaryGroupID'];
  if (groups.includes(399)) {
    await requireUniqueGroup('com.apple.access_ssh', 399, read);
    const required = [...fields, 'GroupMembership', 'GroupMembers'];
    const sshGroup = accountAttributes(
      await read('/usr/bin/dscl', ['.', '-read', '/Groups/com.apple.access_ssh', ...required]),
      required,
    );
    if (
      sshGroup.RecordName !== 'com.apple.access_ssh' ||
      sshGroup.PrimaryGroupID !== '399' ||
      !sshGroup.GroupMembership.split(' ').includes(executor) ||
      !sshGroup.GroupMembers.split(' ').includes(guid)
    )
      throw Error('boundary-account');
  }

  // OpenDirectory assigns these fixed GUIDs to its well-known built-in groups.
  const builtIn = (/** @type {string} */ suffix) => 'ABCDEFAB-CDEF-ABCD-EFAB-CDEF000000' + suffix;
  for (const { gid, name, parents } of [
    { gid: 100, name: '_lpoperator', parents: [builtIn('3D'), builtIn('62')] },
    { gid: 702, name: 'com.apple.sharepoint.group.2', parents: [builtIn('0C')] },
  ]) {
    if (!groups.includes(gid)) continue;
    await requireUniqueGroup(name, gid, read);
    const required = [...fields, 'NestedGroups'];
    const ownMembers = ['GroupMembership', 'GroupMembers'];
    const inherited = accountAttributes(
      await read('/usr/bin/dscl', ['.', '-read', '/Groups/' + name, ...required, ...ownMembers]),
      required,
      ownMembers,
    );
    if (
      inherited.RecordName !== name ||
      inherited.PrimaryGroupID !== String(gid) ||
      ownMembers.some((key) => Object.hasOwn(inherited, key)) ||
      inherited.NestedGroups.split(' ').sort().join(' ') !== parents.join(' ')
    )
      throw Error('boundary-account');
  }
}

/** @param {{uid: number}} owner */
async function executorIdentity(owner) {
  const agent = await account(executor, true);
  await checkExecutorGroups(await output('/usr/bin/id', ['-G', executor]), agent.guid);
  const shell = await fs.lstat(executorShell);
  if (
    agent.uid === owner.uid ||
    agent.uid < 501 ||
    agent.home !== executorHome ||
    agent.shell !== executorShell ||
    agent.gid !== staff ||
    (await output('/usr/bin/dscl', ['.', '-read', '/Groups/staff', 'PrimaryGroupID'])) !==
      'PrimaryGroupID: 20' ||
    (await localUid(agent.uid)) !== executor + '\t\tUniqueID = (\n    ' + agent.uid + '\n)' ||
    !fileMode(shell, 0, 0o755, 0) ||
    (await acl(executorShell)).length ||
    (await output('/usr/bin/id', ['-u', 'dev'])) === String(agent.uid) ||
    (await run('/usr/bin/sudo', ['-n', '-l', '-U', executor], {
      denied: /^User executor is not allowed to run sudo on [A-Za-z0-9_.-]+\.\n?$/,
    })) !== null
  )
    throw Error('boundary-account');
  return agent;
}

/** @param {{uid: number}} owner */
async function localExecutor(owner) {
  const agent = await executorIdentity(owner);
  await profile(agent);
  return agent;
}

// OpenDirectory creates the entire record with the recorded GUID and refuses a
// duplicate name. A sequence of dscl -create calls can overwrite attributes.
const accountScript = String.raw`
ObjC.import('Foundation');
ObjC.import('OpenDirectory');
function run(args) {
  const fail = () => { throw Error('boundary-account'); };
  const raw = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const data = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(raw, $.NSUTF8StringEncoding)));
  const { uid, guid, password } = data;
  if (!Number.isInteger(uid) || uid < 503 || uid > 59999 ||
      !/^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(guid)) fail();
  const error = Ref();
  const node = $.ODNode.nodeWithSessionNameError($.ODSession.defaultSession, '/Local/Default', error);
  if (node.isNil()) fail();
  const users = 'dsRecTypeStandard:Users';
  const fields = {
    'dsAttrTypeStandard:RecordName': ['executor'],
    'dsAttrTypeStandard:GeneratedUID': [guid],
    'dsAttrTypeStandard:UniqueID': [String(uid)],
    'dsAttrTypeStandard:PrimaryGroupID': ['20'],
    'dsAttrTypeStandard:NFSHomeDirectory': ['/Users/executor'],
    'dsAttrTypeStandard:UserShell': ['/bin/sh'],
    'dsAttrTypeNative:IsHidden': ['1'],
  };
  if (args[0] === 'create') {
    // An invalid crypt value keeps the record unusable before password setup.
    fields['dsAttrTypeStandard:Password'] = ['*'];
    if (node.createRecordWithRecordTypeNameAttributesError(users, 'executor', fields, error).isNil())
      fail();
  } else if (args[0] === 'password' && /^Aa0![a-f0-9]{64}$/.test(password)) {
    const record = node.recordWithRecordTypeNameAttributesError(users, 'executor', Object.keys(fields), error);
    if (record.isNil() || Object.entries(fields).some(([key, [value]]) => {
      const values = ObjC.deepUnwrap(record.valuesForAttributeError(key, error));
      return !Array.isArray(values) || values.length !== 1 || values[0] !== value;
    })) fail();
    if (!record.changePasswordToPasswordError(null, password, error) ||
        !record.verifyPasswordError(password, error)) fail();
  } else fail();
}
`;

// renamex_np(RENAME_EXCL) publishes only into a vacant name, even if an empty
// directory appears between the installer's checks and the rename.
const homeScript = String.raw`
ObjC.import('Foundation');
ObjC.bindFunction('renamex_np', ['int', ['char *', 'char *', 'unsigned int']]);
function run([guid]) {
  if (!/^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(guid) ||
      $.renamex_np('/Users/.foliome-executor-' + guid, '/Users/executor', 4) !== 0)
    throw Error('boundary-account');
}
`;

const swapScript = String.raw`
ObjC.import('Foundation');
ObjC.bindFunction('renamex_np', ['int', ['char *', 'char *', 'unsigned int']]);
function run([target, staged]) {
  if ($.renamex_np(target, staged, 2) !== 0) throw Error('install-files');
}
`;

/** @param {string} target @param {string} staged */
async function swapDirectories(target, staged) {
  if (path.dirname(target) !== path.dirname(staged)) throw Error('install-files');
  await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', swapScript, target, staged]);
}

/** @typedef {{uid: number, guid: string}} AccountIdentity */
/** @typedef {Awaited<ReturnType<typeof localExecutor>>} LocalExecutor */
/** @typedef {{sha: string, ownerUid: number, uid: number, guid: string, passwordSet: boolean,
 *           home: {dev: string, ino: string} | null}} ExecutorProgress */
/** @typedef {{
 *   exists: typeof executorExists,
 *   available: (uid: number) => Promise<boolean>,
 *   identity: typeof executorIdentity,
 *   validate: typeof localExecutor,
 *   create: (identity: AccountIdentity) => Promise<unknown>,
 *   password: (identity: AccountIdentity) => Promise<unknown>,
 *   publishHome: (guid: string) => Promise<unknown>,
 *   ownHome: (file: import('node:fs/promises').FileHandle, uid: number, gid: number) => Promise<void>,
 *   checkParents: typeof rootParents,
 *   checkAcl: typeof requireAcl,
 * }} ExecutorEffects */

/** @param {'create' | 'password'} operation @param {AccountIdentity} identity */
async function changeExecutor(operation, { uid, guid }) {
  const data = Buffer.from(
    JSON.stringify({
      uid,
      guid,
      ...(operation === 'password' && { password: 'Aa0!' + randomBytes(32).toString('hex') }),
    }),
  );
  try {
    await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', accountScript, operation], {
      input: data,
      quiet: true,
    });
  } finally {
    data.fill(0);
  }
}

/** @type {ExecutorEffects} */
const executorEffects = {
  exists: executorExists,
  available: async (uid) => (await localUid(uid)) === '' && !(await userExists(String(uid))),
  identity: executorIdentity,
  validate: localExecutor,
  create: (identity) => changeExecutor('create', identity),
  password: (identity) => changeExecutor('password', identity),
  publishHome: (guid) =>
    run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', homeScript, guid], { quiet: true }),
  ownHome: (file, uid, gid) => file.chown(uid, gid),
  checkParents: rootParents,
  checkAcl: requireAcl,
};

/**
 * Called under the installation lease after the administrator-approved SHA
 * is verified. The root file transaction is restored independently; this
 * record allows forward recovery of the same account without resetting an
 * existing user's account or recursively removing anything in their profile.
 * @param {string} directory
 * @param {{effects?: ExecutorEffects, home?: string, uid?: number, gid?: number,
 *          staffGid?: number}} [fixture]
 */
function executorInstaller(
  directory,
  { effects = executorEffects, home = executorHome, uid = 0, gid = 0, staffGid = staff } = {},
) {
  const record = path.join(directory, 'executor-progress.json');
  const next = path.join(directory, 'executor-progress.next');
  const users = path.dirname(home);
  const fail = () => {
    throw Error('boundary-account');
  };

  /** @returns {Promise<ExecutorProgress | null>} */
  async function progress() {
    const s = await stat(record);
    if (!s) return null;
    if (!fileMode(s, uid, 0o600, gid) || s.size > 1024) fail();
    await effects.checkAcl(record, []);
    const value = /** @type {ExecutorProgress | null} */ (
      JSON.parse(await fs.readFile(record, 'utf8'))
    );
    if (
      !value ||
      typeof value.sha !== 'string' ||
      !shaPattern.test(value.sha) ||
      !Number.isInteger(value.ownerUid) ||
      value.ownerUid < 501 ||
      !Number.isInteger(value.uid) ||
      value.uid < uidRange.first ||
      value.uid > uidRange.last ||
      value.uid === value.ownerUid ||
      typeof value.guid !== 'string' ||
      !guidPattern.test(value.guid) ||
      typeof value.passwordSet !== 'boolean' ||
      (value.home !== null &&
        (!value.passwordSet ||
          typeof value.home?.dev !== 'string' ||
          typeof value.home.ino !== 'string' ||
          !/^[0-9]{1,20}$/.test(value.home.dev) ||
          !/^[0-9]{1,20}$/.test(value.home.ino)))
    )
      fail();
    return value;
  }

  /** @param {ExecutorProgress} value */
  async function save(value) {
    await fs.rm(next, { force: true });
    const file = await fs.open(next, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(next, record);
    await syncDirectory(directory);
  }

  /** @param {string} target */
  async function homeEntry(target) {
    try {
      return await fs.lstat(target, { bigint: true });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    }
  }

  /** @param {Awaited<ReturnType<typeof homeEntry>>} s @param {ExecutorProgress} value */
  function sameHome(s, value) {
    return (
      s?.isDirectory() &&
      s.dev.toString() === value.home?.dev &&
      s.ino.toString() === value.home.ino
    );
  }

  /** @param {ExecutorProgress} value @param {LocalExecutor} agent */
  function match(value, agent) {
    if (value.uid !== agent.uid || value.guid !== agent.guid) fail();
  }

  /** @param {ExecutorProgress} value */
  async function prepareHome(value) {
    const stage = path.join(users, '.foliome-executor-' + value.guid);
    let existing = await homeEntry(home);
    if (!existing) {
      if (!value.home) {
        try {
          await fs.mkdir(stage, { mode: 0o700 });
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
        }
        const staged = await fs.lstat(stage, { bigint: true });
        if (
          !staged.isDirectory() ||
          staged.uid !== BigInt(uid) ||
          (staged.mode & 0o7777n) !== 0o700n ||
          (await fs.readdir(stage)).length !== 0
        )
          fail();
        await effects.checkAcl(stage, []);
        await syncDirectory(users);
        value.home = { dev: staged.dev.toString(), ino: staged.ino.toString() };
        await save(value);
      }
      if (!sameHome(await homeEntry(stage), value)) fail();
      await effects.publishHome(value.guid);
      await syncDirectory(users);
      existing = await homeEntry(home);
    }
    if (!existing || !sameHome(existing, value)) throw Error('boundary-account');
    if (existing.uid === BigInt(uid)) {
      const handle = await fs.open(
        home,
        fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
      );
      try {
        if (!sameHome(await handle.stat({ bigint: true }), value)) fail();
        await effects.checkAcl(home, []);
        await handle.chmod(0o700);
        await effects.ownHome(handle, value.uid, staffGid);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
  }

  return {
    /** @param {string} sha @param {{uid: number}} owner
     *  @param {{uid: number, guid: string, home: {dev: string, ino: string}} | null} [legacy] */
    async prepare(sha, owner, legacy = null) {
      if (!shaPattern.test(sha) || !Number.isInteger(owner.uid) || owner.uid < 501) fail();
      await effects.checkParents(users);
      let value = await progress();
      const exists = await effects.exists();
      if (legacy) {
        if (!exists) throw Error('boundary-account');
        const adopted = await effects.validate(owner);
        const accepted = {
          sha,
          ownerUid: owner.uid,
          uid: legacy.uid,
          guid: legacy.guid,
          passwordSet: true,
          home: legacy.home,
        };
        match(accepted, adopted);
        const existingHome = await homeEntry(home);
        if (!sameHome(existingHome, accepted)) fail();
        if (value) {
          if (
            value.sha !== sha ||
            value.ownerUid !== owner.uid ||
            !value.passwordSet ||
            !sameHome(existingHome, value)
          )
            fail();
          match(value, adopted);
        } else await save(accepted);
        return adopted;
      }
      if (!value && exists) fail();
      if (!value) {
        if (await homeEntry(home)) fail();
        let candidate = uidRange.first;
        while (
          candidate <= uidRange.last &&
          (candidate === owner.uid || !(await effects.available(candidate)))
        )
          candidate++;
        if (candidate > uidRange.last) fail();
        value = {
          sha,
          ownerUid: owner.uid,
          uid: candidate,
          guid: randomUUID().toUpperCase(),
          passwordSet: false,
          home: null,
        };
        await save(value);
      }
      if (value.sha !== sha || value.ownerUid !== owner.uid) fail();
      const existing = await homeEntry(home);
      if (existing && !sameHome(existing, value)) fail();
      if (!exists && !(await effects.exists())) {
        if (value.passwordSet || !(await effects.available(value.uid))) fail();
        await effects.create(value);
      }
      match(value, await effects.identity(owner));
      if (!value.passwordSet) {
        await effects.password(value);
        value.passwordSet = true;
        await save(value);
      }
      await prepareHome(value);
      const agent = await effects.validate(owner);
      match(value, agent);
      if (!sameHome(await homeEntry(home), value)) fail();
      return agent;
    },
    /** @param {{initialSha: string, ownerUid: number}} current @param {LocalExecutor} agent */
    async finish(current, agent) {
      const value = await progress();
      if (!value) return;
      if (
        value.sha !== current.initialSha ||
        value.ownerUid !== current.ownerUid ||
        !value.passwordSet ||
        !sameHome(await homeEntry(home), value)
      )
        fail();
      match(value, agent);
      await fs.unlink(record);
      await syncDirectory(directory);
    },
  };
}

/** @param {string} home @param {number} uid @param {string} relative
 *  @param {number} mode @param {number} limit */
async function readOwnerStage(home, uid, relative, mode, limit) {
  return run(
    '/usr/bin/perl',
    [
      path.join(base, 'read-release-file.pl'),
      home,
      relative,
      String(uid),
      mode.toString(8),
      String(limit),
    ],
    { limit: limit + 65536, timeout: 45000 },
  );
}

/** @param {string} file */
const hostPublicKey = async (file) => {
  const raw = await output('/usr/bin/ssh-keygen', ['-y', '-f', file]);
  const match = /^(ssh-ed25519 [A-Za-z0-9+/]{68})(?: [^\r\n]*)?$/.exec(raw);
  if (!match) throw Error('boundary-ssh');
  return match[1];
};

/** @param {string} file */
async function verifyHostKey(file) {
  if (!fileMode(await fs.lstat(file), 0, privateKeyMode, 0)) throw Error('boundary-ssh');
  await requireAcl(file, []);
  return hostPublicKey(file);
}

async function lintProfiles(sshConfig = sshMain, pfConfig = pfFile, job = plist) {
  await run('/usr/sbin/sshd', ['-t', '-f', sshConfig]);
  await run('/sbin/pfctl', ['-n', '-a', anchor, '-f', pfConfig]);
  await run('/usr/bin/plutil', ['-lint', '--', job]);
}

async function checkSshContexts() {
  await etcAlias();
  await rootParents(ssh);
  if (await stat(path.join(ssh, 'sshrc'))) throw Error('boundary-ssh');
  const expected = new Map(
    Object.entries({
      allowagentforwarding: 'no',
      allowstreamlocalforwarding: 'no',
      allowtcpforwarding: 'no',
      authenticationmethods: 'publickey',
      authorizedkeyscommand: 'none',
      authorizedkeyscommanduser: 'none',
      authorizedkeysfile: '/etc/ssh/authorized_keys/%u',
      authorizedprincipalscommand: 'none',
      authorizedprincipalscommanduser: 'none',
      authorizedprincipalsfile: 'none',
      disableforwarding: 'yes',
      forcecommand: 'none',
      hostkey: '/etc/ssh/ssh_host_ed25519_key',
      hostkeyalgorithms: 'ssh-ed25519',
      kbdinteractiveauthentication: 'no',
      listenaddress: '127.0.0.1:22',
      passwordauthentication: 'no',
      permitrootlogin: 'no',
      permittty: 'yes',
      permittunnel: 'no',
      permituserenvironment: 'no',
      permituserrc: 'no',
      pubkeyacceptedalgorithms: 'ssh-ed25519',
      pubkeyauthentication: 'yes',
      strictmodes: 'yes',
      trustedusercakeys: 'none',
      usedns: 'no',
      x11forwarding: 'no',
    }),
  );
  for (const user of [executor, 'dev']) {
    const effective = await output('/usr/sbin/sshd', [
      '-T',
      '-f',
      sshMain,
      '-C',
      `user=${user},host=127.0.0.1,addr=127.0.0.1,laddr=127.0.0.1,lport=22`,
    ]);
    const missing = new Map(expected);
    const users = [];
    for (const line of effective.split('\n')) {
      const separator = line.indexOf(' ');
      if (separator <= 0) throw Error('boundary-ssh');
      const option = line.slice(0, separator);
      const value = line.slice(separator + 1);
      if (['acceptenv', 'setenv', 'subsystem'].includes(option)) throw Error('boundary-ssh');
      if (option === 'allowusers') users.push(...value.split(' '));
      if (expected.has(option) && (missing.get(option) !== value || !missing.delete(option)))
        throw Error('boundary-ssh');
    }
    if (missing.size || users.join(' ') !== 'executor@127.0.0.1 dev@127.0.0.1')
      throw Error('boundary-ssh');
  }
}

async function sshSnapshot() {
  await rootParents(path.dirname(sshJob));
  if (!fileMode(await fs.lstat(sshJob), 0, 0o644, 0)) throw Error('boundary-ssh');
  await requireAcl(sshJob, []);
  const recorded = await output('/bin/launchctl', ['print-disabled', 'system']);
  const entries = recorded.split('\n').filter((line) => line.includes('"com.openssh.sshd"'));
  if (entries.length > 1) throw Error('boundary-ssh');
  const override = /^\s*"com\.openssh\.sshd"\s*=>\s*(disabled|enabled|true|false)\s*$/.exec(
    entries[0],
  );
  if (entries.length && !override) throw Error('boundary-ssh');
  const defaultDisabled = override
    ? ''
    : await output('/usr/bin/plutil', [
        '-extract',
        'Disabled',
        'raw',
        '-expect',
        'bool',
        '-o',
        '-',
        '--',
        sshJob,
      ]);
  if (!override && !['true', 'false'].includes(defaultDisabled)) throw Error('boundary-ssh');
  const disabled = override
    ? ['disabled', 'true'].includes(override[1])
    : defaultDisabled === 'true';
  const loaded = (await run('/bin/launchctl', ['print', sshService], { absent: 113 })) !== null;
  if (loaded && disabled) throw Error('boundary-ssh');
  return { loaded, disabled };
}

/** @param {Awaited<ReturnType<typeof sshSnapshot>>} previous */
async function startSsh(previous) {
  if (previous.loaded) return;
  if (previous.disabled) await run('/bin/launchctl', ['enable', sshService]);
  await run('/bin/launchctl', ['bootstrap', 'system', sshJob]);
  if (!(await sshSnapshot()).loaded) throw Error('boundary-ssh');
}

/** @param {Awaited<ReturnType<typeof sshSnapshot>>} previous */
async function restoreSsh(previous) {
  if (typeof previous?.loaded !== 'boolean' || typeof previous.disabled !== 'boolean')
    throw Error('restore-failed');
  let current = await sshSnapshot();
  if (!previous.loaded && current.loaded) await run('/bin/launchctl', ['bootout', sshService]);
  if (previous.disabled && !current.disabled) await run('/bin/launchctl', ['disable', sshService]);
  current = await sshSnapshot();
  if (current.loaded !== previous.loaded || current.disabled !== previous.disabled)
    throw Error('restore-failed');
}

async function pfSnapshot() {
  const status = await output('/sbin/pfctl', ['-s', 'info']);
  const match = /^Status: (Enabled|Disabled)\b/.exec(status);
  const main = await output('/sbin/pfctl', ['-s', 'rules']);
  if (!match || !/^anchor "com\.apple\/\*" all$/m.test(main)) throw Error('boundary-pf');
  return {
    enabled: match[1] === 'Enabled',
    rules: await output('/sbin/pfctl', ['-a', anchor, '-s', 'rules']),
  };
}

/** @param {string} cidr */
function canonicalCidr(cidr) {
  const parts = cidr.split('/');
  if (parts.length !== 2 || !/^\d+$/.test(parts[1])) return null;
  const family = net.isIP(parts[0]);
  const prefix = Number(parts[1]);
  if (!family || prefix > (family === 4 ? 32 : 128)) return null;
  try {
    const address =
      family === 6 ? new URL(`http://[${parts[0]}]/`).hostname.slice(1, -1) : parts[0];
    return `${address}/${prefix}`;
  } catch {
    return null;
  }
}

/** @param {string} expected */
function pfPolicyFromRules(expected) {
  const lines = expected.trim().split('\n');
  const tables = new Map();
  while (lines[0]?.startsWith('table ')) {
    const match = /^table <([a-zA-Z0-9_]+)> const \{ (.*?) \}$/.exec(lines.shift() ?? '');
    if (!match || tables.has(match[1])) return null;
    const members = match[2].split(/[\s,]+/).map(canonicalCidr);
    if (members.some((item) => item === null) || new Set(members).size !== members.length)
      return null;
    tables.set(match[1], members.sort());
  }
  if (!tables.size || !lines.length) return null;
  return { tables, rules: lines.join('\n') };
}

/** @param {string} expected @param {Record<string, string[]>} tables @param {boolean} [subset] */
function verifyPfTables(expected, tables, subset = false) {
  const policy = pfPolicyFromRules(expected);
  if (!policy || !tables || typeof tables !== 'object' || Array.isArray(tables)) return false;
  const records = Object.entries(tables);
  if (!subset && records.length !== policy.tables.size) return false;
  return records.every(([name, entries]) => {
    const members = policy.tables.get(name);
    if (!members || !Array.isArray(entries) || entries.some((item) => typeof item !== 'string'))
      return false;
    const normal = entries.map(canonicalCidr);
    return normal.every((item) => item !== null) && normal.sort().join(',') === members.join(',');
  });
}

/** @param {unknown} expected @param {any} live */
function verifyPfRules(expected, live) {
  if (
    typeof expected !== 'string' ||
    !live ||
    live.enabled !== true ||
    typeof live.rules !== 'string'
  )
    return false;
  const policy = pfPolicyFromRules(expected);
  return (
    policy !== null && live.rules.trim() === policy.rules && verifyPfTables(expected, live.tables)
  );
}

/** @param {string} listing */
function parsePfTables(listing) {
  const names = [];
  for (const line of listing.replace(/\n$/, '').split('\n')) {
    if (!line && !listing) return [];
    const match = /^c-a-r-\t([a-zA-Z0-9_]+)(?:\tcom\.apple\/foliome)?$/.exec(line);
    if (!match || names.includes(match[1])) throw Error('boundary-pf');
    names.push(match[1]);
  }
  return names;
}

async function livePfPolicy(requireAnchor = true) {
  const snapshot = await pfSnapshot();
  const siblings = await output('/sbin/pfctl', ['-a', 'com.apple', '-s', 'Anchors']);
  if (
    requireAnchor &&
    !siblings.split('\n').some((line) => {
      const name = line.trim();
      return name === 'foliome' || name === anchor;
    })
  )
    throw Error('boundary-pf');
  const children = await output('/sbin/pfctl', ['-a', anchor, '-s', 'Anchors']);
  if (children) throw Error('boundary-pf');
  if (await output('/sbin/pfctl', ['-a', anchor, '-s', 'nat'])) throw Error('boundary-pf');
  const listing = await output('/sbin/pfctl', ['-v', '-a', anchor, '-s', 'Tables']);
  const tables = {};
  for (const name of parsePfTables(listing)) {
    const entries = await output('/sbin/pfctl', ['-a', anchor, '-t', name, '-T', 'show']);
    tables[name] = entries ? entries.split('\n').map((entry) => entry.trim()) : [];
  }
  return { ...snapshot, tables };
}

/** @param {string} file */
async function loadPf(file) {
  await run('/sbin/pfctl', ['-a', anchor, '-f', file]);
}

/** @param {string} file */
async function expectedPfPolicy(file) {
  return output('/sbin/pfctl', ['-n', '-v', '-a', anchor, '-f', file]);
}

/** @param {Awaited<ReturnType<typeof livePfPolicy>>} original */
async function clearOwnedPfTables(original) {
  if (!Object.keys(original.tables).length) return;
  // The caller has already proved the complete set of tables in this anchor.
  await run('/sbin/pfctl', ['-a', anchor, '-F', 'Tables']);
}

/** @param {Awaited<ReturnType<typeof pfSnapshot>>} snapshot */
async function restorePf(snapshot) {
  if (
    typeof snapshot.enabled !== 'boolean' ||
    typeof snapshot.rules !== 'string' ||
    snapshot.rules.length > 65536
  )
    throw Error('restore-failed');
  if ((await pfSnapshot()).enabled !== snapshot.enabled) throw Error('restore-failed');
  if (snapshot.rules) {
    if (!fileMode(await fs.lstat(pfFile), 0, 0o644, 0)) throw Error('restore-failed');
    await run('/sbin/pfctl', ['-a', anchor, '-f', pfFile]);
  } else {
    await run('/sbin/pfctl', ['-a', anchor, '-f', '/dev/null']);
  }
  const current = await pfSnapshot();
  if (current.rules !== snapshot.rules || current.enabled !== snapshot.enabled)
    throw Error('restore-failed');
}

/** @returns {Promise<void>} */
async function canary() {
  const result = await new Promise((resolve) => {
    const server = net.createServer((socket) => socket.destroy());
    /** @type {import('node:net').Socket | undefined} */
    let socket;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket?.destroy();
      server.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish('timeout'), 1000);
    server.on('error', (error) => finish(error.code === 'EADDRINUSE' ? 'busy' : 'unavailable'));
    try {
      server.listen({ host: '127.0.0.1', port: 49151, exclusive: true }, () => {
        if (done || !server.listening) return finish('unavailable');
        try {
          socket = net.createConnection({ host: '127.0.0.1', port: 49151 });
          socket.setTimeout(1000, () => finish('timeout'));
          socket.once('connect', () => finish('connected'));
          socket.once('error', (error) =>
            finish(error.code === 'ECONNREFUSED' && server.listening ? 'refused' : 'unavailable'),
          );
        } catch {
          finish('unavailable');
        }
      });
    } catch {
      finish('unavailable');
    }
  });
  if (result !== 'refused')
    throw Error(
      result === 'busy'
        ? 'boundary-pf-busy'
        : result === 'connected'
          ? 'boundary-refused'
          : 'boundary-pf',
    );
}

/** @param {{uid: number, gid: number}} owner @param {typeof run} [runImpl] */
async function probeAsOwner(owner, runImpl = run) {
  if (
    !Number.isSafeInteger(owner.uid) ||
    owner.uid <= 0 ||
    !Number.isSafeInteger(owner.gid) ||
    owner.gid <= 0
  )
    throw Error('boundary-pf');
  const result = await runImpl(
    path.join(base, 'node'),
    [path.join(base, 'install-platform.js'), 'pf-probe'],
    {
      uid: owner.uid,
      gid: owner.gid,
    },
  );
  if (result?.equals(Buffer.from('refused'))) return 'refused';
  if (result?.equals(Buffer.from('busy'))) return 'busy';
  throw Error('boundary-pf');
}

/** @param {string} listing @param {boolean} allowOffline */
function physicalGateways(listing, allowOffline) {
  const lines = listing.trim().split('\n');
  const header = lines.findIndex((line) =>
    /^Destination\s+Gateway\s+Flags\s+Netif(?:\s+Expire)?\s*$/.test(line),
  );
  if (header < 0 || !lines.slice(0, header).some((line) => line.trim() === 'Internet:'))
    throw Error('boundary-pf-effects');
  if (
    lines
      .slice(0, header)
      .map((line) => line.trim())
      .join('\n') !== 'Routing tables\n\nInternet:'
  )
    throw Error('boundary-pf-effects');
  const gateways = new Set();
  let physicalRoute = false;
  let tunnelDefault = false;
  const ipv4Route = (value) => {
    if (!/^\d{1,3}(?:\.\d{1,3}){0,3}(?:\/\d{1,2})?$/.test(value)) return false;
    const [address, prefix] = value.split('/');
    return (
      address.split('.').every((part) => Number(part) <= 255) &&
      (prefix === undefined || Number(prefix) <= 32)
    );
  };
  for (const line of lines.slice(header + 1)) {
    const fields = line.trim().split(/\s+/);
    if (
      fields.length < 4 ||
      fields.length > 5 ||
      (fields[0] !== 'default' && !ipv4Route(fields[0])) ||
      !/^[A-Za-z0-9]+$/.test(fields[2]) ||
      !/^[A-Za-z][A-Za-z0-9]*$/.test(fields[3]) ||
      (fields.length === 5 && !/^(?:\d+|!)$/.test(fields[4]))
    )
      throw Error('boundary-pf-effects');
    if (!allowOffline && !/^(?:lo0|(?:en|bridge|utun|ipsec|ppp|tun)\d+)$/.test(fields[3]))
      throw Error('boundary-pf-effects');
    if (/^(?:en|bridge)\d+$/.test(fields[3])) physicalRoute = true;
    if (fields[0] !== 'default') continue;
    if (!fields[2].includes('U')) throw Error('boundary-pf-effects');
    if (/^(?:utun|ipsec|ppp|tun)\d+$/.test(fields[3])) {
      tunnelDefault = true;
      if (fields[1] !== fields[3] && net.isIP(fields[1]) !== 4 && !/^link#\d+$/.test(fields[1]))
        throw Error('boundary-pf-effects');
    } else if (/^bridge\d+$/.test(fields[3])) {
      if (
        !/^link#\d+$/.test(fields[1]) ||
        !['U', 'C', 'I'].every((flag) => fields[2].includes(flag)) ||
        fields[2].includes('G')
      )
        throw Error('boundary-pf-effects');
    } else if (/^en\d+$/.test(fields[3])) {
      const address = fields[1];
      const octets = address.split('.').map(Number);
      if (
        (!allowOffline && gateways.size > 0) ||
        !fields[2].includes('G') ||
        net.isIP(address) !== 4 ||
        !(
          octets[0] === 10 ||
          (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
          (octets[0] === 192 && octets[1] === 168) ||
          (octets[0] === 169 && octets[1] === 254)
        )
      )
        throw Error('boundary-pf-effects');
      gateways.add(address);
    } else if (!allowOffline) throw Error('boundary-pf-effects');
  }
  if (!allowOffline && gateways.size === 0 && (physicalRoute || !tunnelDefault))
    throw Error('boundary-pf-effects');
  return gateways;
}

/** @param {string} listing @param {number} uid */
function pfDropPackets(listing, uid) {
  const lines = listing.split('\n');
  const rule = `block drop out quick proto tcp all user = ${uid}`;
  const matches = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.includes(rule)) continue;
    if (line !== rule && !/^@\d+ /.test(line)) throw Error('boundary-pf-effects');
    if (line.replace(/^@\d+ /, '') !== rule) throw Error('boundary-pf-effects');
    const stats =
      /^[ \t]*\[[ \t]+Evaluations:[ \t]+\d+[ \t]+Packets:[ \t]+(\d+)[ \t]+Bytes:[ \t]+\d+[ \t]+States:[ \t]+\d+[ \t]*\][ \t]*$/.exec(
        lines[i + 1] ?? '',
      );
    if (!stats) throw Error('boundary-pf-effects');
    matches.push(BigInt(stats[1]));
  }
  if (matches.length !== 1) throw Error('boundary-pf-effects');
  return matches[0];
}

const executorNetworkTarget = 'https://api.openai.com/v1/models';

/** @param {string} url @param {typeof run} runImpl @param {{uid: number, gid: number}} [person] */
async function networkProbe(url, runImpl, person) {
  const result = await runImpl(
    '/usr/bin/curl',
    [
      '-q',
      '--silent',
      '--output',
      '/dev/null',
      '--proxy',
      '',
      '--noproxy',
      '*',
      '--connect-timeout',
      '5',
      '--max-time',
      '10',
      '--write-out',
      '%{exitcode} %{http_code} %{time_namelookup} %{time_connect}',
      url,
    ],
    { ...person, timeout: 12000, limit: 256, accepted: [7, 28] },
  );
  const match = /^(\d+) (\d{3}) (\d+\.\d+) (\d+\.\d+)$/.exec(result?.toString('utf8') ?? '');
  if (!match) throw Error('boundary-pf-effects');
  return {
    code: Number(match[1]),
    status: Number(match[2]),
    dns: Number(match[3]),
    connect: Number(match[4]),
  };
}

/** @param {() => Promise<void>} checkFence @param {typeof run} [runImpl] @param {typeof delay} [wait] */
async function waitForExecutorNetwork(checkFence, runImpl = run, wait = delay) {
  for (const milliseconds of [0, 1000, 2000, 4000]) {
    if (milliseconds) await wait(milliseconds);
    await checkFence();
    const result = await networkProbe(executorNetworkTarget, runImpl).catch(() => null);
    if (result?.code === 0 && result.status === 401) {
      await checkFence();
      return;
    }
  }
  throw Error('boundary-pf-effects');
}

/** @param {{uid: number, gid: number}} person */
function requireProbeAccount(person) {
  if (
    !person ||
    !Number.isSafeInteger(person.uid) ||
    person.uid <= 0 ||
    !Number.isSafeInteger(person.gid) ||
    person.gid <= 0
  )
    throw Error('boundary-pf-effects');
}

/**
 * @param {string} url
 * @param {'inbound' | 'gateway' | 'dns'} type
 * @param {{uid: number, gid: number}} agent
 * @param {typeof run} runImpl
 */
async function requireDeniedProbe(url, type, agent, runImpl) {
  const result = await networkProbe(url, runImpl, agent);
  if (
    !(type === 'inbound' ? [7, 28].includes(result.code) : result.code === 28) ||
    result.status !== 0 ||
    result.connect !== 0 ||
    (type === 'dns' && result.dns <= 0)
  )
    throw Error('boundary-pf-effects');
}

/** @param {{uid: number, gid: number}} agent @param {typeof run} [runImpl] @param {boolean} [allowOffline] */
async function checkLocalPfEffects(agent, runImpl = run, allowOffline = true) {
  requireProbeAccount(agent);
  try {
    await requireDeniedProbe('telnet://127.0.0.1:22', 'inbound', agent, runImpl);
    const routes = await runImpl('/usr/sbin/netstat', ['-rn', '-f', 'inet'], {
      uid: agent.uid,
      gid: agent.gid,
      timeout: 10000,
      limit: 32 * 1024 * 1024,
    });
    if (!routes) throw Error('boundary-pf-effects');
    const gateways = physicalGateways(routes.toString('utf8'), allowOffline);
    const packets = async () => {
      const result = await runImpl('/sbin/pfctl', ['-a', anchor, '-v', '-s', 'rules']);
      if (!result) throw Error('boundary-pf-effects');
      return pfDropPackets(result.toString('utf8'), agent.uid);
    };
    for (const gateway of gateways) {
      const before = await packets();
      await requireDeniedProbe('telnet://' + gateway + ':443', 'gateway', agent, runImpl);
      if ((await packets()) <= before) throw Error('boundary-pf-effects');
    }
  } catch {
    throw Error('boundary-pf-effects');
  }
}

/** @param {{uid: number, gid: number}} owner @param {{uid: number, gid: number}} agent
 * @param {typeof run} [runImpl] */
async function checkPfEffects(owner, agent, runImpl = run) {
  requireProbeAccount(owner);
  requireProbeAccount(agent);
  if (owner.uid === agent.uid) throw Error('boundary-pf-effects');
  try {
    const positive = await networkProbe('https://iana.org/', runImpl, owner);
    if (positive.code !== 0 || positive.status < 200 || positive.status >= 400)
      throw Error('boundary-pf-effects');
    const openai = await networkProbe(executorNetworkTarget, runImpl, agent);
    if (openai.code !== 0 || openai.status !== 401) throw Error('boundary-pf-effects');
    await requireDeniedProbe('https://iana.org/', 'dns', agent, runImpl);
    await checkLocalPfEffects(agent, runImpl, false);
  } catch {
    throw Error('boundary-pf-effects');
  }
}

/** @param {string} key @param {{name: string, uid: number, gid: number}} agent @param {{uid: number, gid: number}} owner
 * @param {{output: typeof output, livePfPolicy: typeof livePfPolicy, checkPfEffects: typeof checkPfEffects, probeAsOwner: typeof probeAsOwner}} [deps] */
async function checkLiveBoundary(
  key,
  agent,
  owner,
  deps = { output, livePfPolicy, checkPfEffects, probeAsOwner },
) {
  const expected = await deps.output('/sbin/pfctl', ['-n', '-v', '-a', anchor, '-f', pfFile]);
  const live = await deps.livePfPolicy();
  if (!verifyPfRules(expected, live)) throw Error('boundary-pf');
  await deps.checkPfEffects(owner, agent);
  const result = await deps.probeAsOwner(owner);
  if (result === 'busy') throw Error('boundary-pf-busy');
  if (result !== 'refused') throw Error('boundary-pf');
  const effective = await deps.output('/usr/sbin/sshd', ['-T', '-f', sshMain]);
  const lines = effective.split('\n');
  for (const expected of [
    'listenaddress 127.0.0.1:22',
    'authenticationmethods publickey',
    'authorizedkeysfile /etc/ssh/authorized_keys/%u',
    'authorizedkeyscommand none',
    'permitrootlogin no',
    'passwordauthentication no',
    'kbdinteractiveauthentication no',
    'disableforwarding yes',
    'permituserenvironment no',
    'permituserrc no',
    'hostkey /etc/ssh/ssh_host_ed25519_key',
    'hostkeyalgorithms ssh-ed25519',
  ])
    if (!lines.includes(expected)) throw Error('boundary-refused');
  const users = lines.filter((line) => line.startsWith('allowusers ')).join(' ');
  if (
    ![
      `allowusers ${agent.name}@127.0.0.1 allowusers dev@127.0.0.1`,
      `allowusers ${agent.name}@127.0.0.1 dev@127.0.0.1`,
    ].includes(users)
  )
    throw Error('boundary-refused');
  if (
    (await deps.output('/usr/bin/ssh-keyscan', ['-q', '-T', '3', '-t', 'ed25519', '127.0.0.1'])) !==
    '127.0.0.1 ' + key
  )
    throw Error('boundary-refused');
  return live;
}

module.exports = {
  matchesBootEvidence,
  bootEvidence,
  requireBootEvidence,
  clearOwnedPfTables,
  expectedPfPolicy,
  installedCodexDigest,
  requireInstalledWorker,
  installedOwner,
  livePfPolicy,
  output,
  pfHelperFile,
  accountAttributes,
  checkExecutorGroups,
  checkSshContexts,
  swapDirectories,
  acl,
  authorize,
  base,
  canary,
  probeAsOwner,
  parsePfTables,
  checkPfEffects,
  checkLocalPfEffects,
  verifyPfRules,
  verifyPfTables,
  checkLiveBoundary,
  dirMode,
  etcAlias,
  executorInstaller,
  fileMode,
  guidPattern,
  hasCleanInstallerEnvironment,
  hostFile,
  lintProfiles,
  loadPf,
  localExecutor,
  localOwner,
  openProtectedFile,
  protectedDigest,
  pfFile,
  pfSnapshot,
  plist,
  readOwnerStage,
  requireAcl,
  restorePf,
  restoreSsh,
  root,
  rootFence,
  rootParents,
  run,
  setAcl,
  shaPattern,
  sshSnapshot,
  startSsh,
  sshMain,
  sshProfile,
  stat,
  verifyHostKey,
  waitForExecutorNetwork,
};

if (require.main === module) {
  const [, , mode, sha] = process.argv;
  if (process.argv.length === 3 && mode === 'check-boundary')
    checkOwnedBoundary().then(
      () => process.stdout.write('refused'),
      (error) => {
        if (error.message === 'boundary-pf-busy') {
          process.stdout.write('busy');
          process.exitCode = 75;
        } else process.exitCode = 1;
      },
    );
  else if (
    process.argv.length === 4 &&
    ['executor-entry', 'executor-sign-in', 'executor-worker', 'executor-channel'].includes(mode)
  )
    requireExecutorEntry(sha, mode).catch((error) => {
      const code = error.message === 'boundary-pf-effects' ? error.message : 'boundary-entry';
      process.stderr.write(code + '\n');
      process.exitCode = 1;
    });
  else if (
    process.argv.length !== 3 ||
    process.argv[2] !== 'pf-probe' ||
    process.getuid() === 0 ||
    process.geteuid() !== process.getuid() ||
    process.getgid() === 0 ||
    process.getegid() !== process.getgid()
  )
    process.exitCode = 1;
  else
    canary().then(
      () => process.stdout.write('refused'),
      (error) => {
        if (error.message === 'boundary-pf-busy') process.stdout.write('busy');
        else process.exitCode = 1;
      },
    );
}
