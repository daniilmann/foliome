'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const path = require('node:path');
const { stat, syncDirectory } = require('./install-transaction.js');

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const operationName = /^f[0-9a-f]{14}$/;
const digest = /^[0-9a-f]{64}$/;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function requireReference(condition) {
  if (!condition) throw Error('restore-failed');
}

async function native(binary, args, { witness, grant, timeoutMs = 15000 } = {}) {
  const child = spawn(binary, args, {
    cwd: '/',
    env: {},
    stdio: [grant ? 'pipe' : 'ignore', 'pipe', 'ignore', witness ?? 'ignore'],
  });
  let stdout = '';
  let malformed = false;
  let answer;
  let ready;
  const first = new Promise((resolve) => {
    ready = resolve;
  });
  const finished = new Promise((resolve) => {
    child.on('error', () => {
      malformed = true;
      ready(null);
    });
    child.once('close', (code) => {
      ready(null);
      resolve(code);
    });
    child.stdin?.on('error', () => {
      malformed = true;
      ready(null);
    });
    child.stdout.on('data', (chunk) => {
      if (stdout.length + chunk.length > 96 || answer) {
        malformed = true;
        child.stdin?.destroy();
        ready(null);
        return;
      }
      stdout += chunk.toString('latin1');
      if (grant && stdout.includes('\n')) {
        if (stdout.indexOf('\n') !== stdout.length - 1) malformed = true;
        answer = stdout;
        ready(malformed ? null : answer);
      }
    });
  });
  const timeout = setTimeout(() => {
    malformed = true;
    ready(null);
    child.kill('SIGKILL');
    child.stdin?.destroy();
    child.stdout.destroy();
  }, timeoutMs);
  try {
    if (grant) {
      const line = await first;
      requireReference(line && child.pid);
      const input = await grant(line, child.pid);
      requireReference(!malformed && child.exitCode === null && child.signalCode === null);
      child.stdin.end(input);
    }
    const code = await finished;
    requireReference(!malformed && code !== null);
    return { code, stdout };
  } finally {
    child.stdin?.destroy();
    await finished;
    clearTimeout(timeout);
  }
}

function identity(value) {
  return (
    value &&
    Number.isInteger(value.pid) &&
    value.pid > 0 &&
    value.pid <= 0x7fffffff &&
    typeof value.seconds === 'string' &&
    /^[1-9][0-9]{0,19}$/.test(value.seconds) &&
    Number.isInteger(value.micros) &&
    value.micros >= 0 &&
    value.micros < 1000000
  );
}

function acceptIdentity(line, pid, boot, operation) {
  const parts =
    /^([a-z0-9]{15}) ([1-9]\d{0,9}) ([1-9]\d{0,19}) (0|[1-9]\d{0,5}) ([0-9a-f-]{36})\n$/i.exec(
      line,
    );
  requireReference(
    parts && parts[1] === operation && Number(parts[2]) === pid && parts[5].toLowerCase() === boot,
  );
  const value = { pid, seconds: parts[3], micros: Number(parts[4]) };
  requireReference(identity(value));
  return value;
}

function readToken(bytes) {
  const text = bytes.toString('latin1');
  requireReference(
    bytes.length === 17 && /^[0-9a-f]{16}\n$/.test(text) && text !== '0000000000000000\n',
  );
  return text;
}

// Called under the same trusted installation lease at load, rollback and boot.
async function tokenFromWitness(handle) {
  requireReference((await handle.stat()).size === 17);
  const bytes = Buffer.alloc(17);
  for (let offset = 0; offset < bytes.length;) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
    requireReference(bytesRead > 0);
    offset += bytesRead;
  }
  return readToken(bytes);
}

function pfReference({ directory, boot, sha, helperSha, call = native }) {
  requireReference(uuid.test(boot) && /^[0-9a-f]{40}$/.test(sha) && digest.test(helperSha));
  const recordFile = path.join(directory, 'record.json');
  const owner = process.getuid();
  function owned(entry, mode, directory = false) {
    return (
      entry &&
      entry.uid === owner &&
      (entry.mode & 0o7777) === mode &&
      (directory ? entry.isDirectory() : entry.isFile() && entry.nlink === 1)
    );
  }
  async function state() {
    requireReference(owned(await stat(directory), 0o700, true));
    const entry = await stat(recordFile);
    if (!entry) return null;
    requireReference(owned(entry, 0o600) && entry.size <= 2048);
    const value = JSON.parse(await fs.readFile(recordFile, 'utf8'));
    requireReference(
      uuid.test(value.boot) &&
        /^[0-9a-f]{40}$/.test(value.sha) &&
        operationName.test(value.operation) &&
        digest.test(value.helperSha),
    );
    requireReference(
      ['reserved', 'empty'].includes(value.phase) ||
        (['acquire', 'active', 'release'].includes(value.phase) &&
          identity(value.acquirer) &&
          (value.phase === 'acquire' || digest.test(value.tokenSha)) &&
          (value.phase !== 'release' || identity(value.releaser))),
    );
    return value;
  }
  async function save(value) {
    const next = path.join(directory, 'record.next');
    const stale = await stat(next);
    if (stale) {
      requireReference(owned(stale, 0o600));
      await fs.unlink(next);
    }
    const file = await fs.open(next, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(next, recordFile);
    await syncDirectory(directory);
  }
  const binary = (value) => path.join(directory, value.operation);
  const fixture = (value, suffix) => path.join(directory, value.operation + suffix);
  async function remove(file, mode) {
    const entry = await stat(file);
    if (!entry) return;
    requireReference(owned(entry, mode));
    await fs.unlink(file);
  }
  async function cleanup(value) {
    await remove(fixture(value, '.acquire'), 0o600);
    await remove(fixture(value, '.find'), 0o600);
    await remove(binary(value), 0o500);
    await syncDirectory(directory);
    await fs.unlink(recordFile);
    await syncDirectory(directory);
  }
  async function verifyBinary(value) {
    const file = binary(value);
    const actual = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const entry = await actual.stat();
      requireReference(owned(entry, 0o500) && entry.size > 0 && entry.size <= 1024 * 1024);
      requireReference(
        hash(await actual.readFile()) === value.helperSha && value.helperSha === helperSha,
      );
    } finally {
      await actual.close();
    }
    return file;
  }
  async function gone(file, person) {
    const result = await call(file, [
      'process-gone',
      String(person.pid),
      person.seconds,
      String(person.micros),
    ]);
    requireReference(result.code === 0 && result.stdout === '');
  }
  async function lookup(value, file) {
    await gone(file, value.acquirer);
    if (value.phase === 'release') await gone(file, value.releaser);
    const target = fixture(value, '.find');
    await remove(target, 0o600);
    const receipt = await fs.open(target, 'wx+', 0o600);
    try {
      const result = await call(
        file,
        ['find-reference', value.operation, String(value.acquirer.pid), value.acquirer.seconds],
        { witness: receipt.fd },
      );
      const info = await receipt.stat();
      if (result.code === 66 && info.size === 0 && result.stdout === '') return null;
      requireReference(result.code === 0 && info.size === 17 && result.stdout === '');
      const token = await tokenFromWitness(receipt);
      requireReference(!value.tokenSha || value.tokenSha === hash(token));
      return token;
    } finally {
      await receipt.close();
      await remove(target, 0o600);
    }
  }
  async function observe() {
    const value = await state();
    if (!value || value.boot !== boot || value.phase !== 'active') return false;
    const token = await lookup(value, await verifyBinary(value));
    return token !== null;
  }
  async function ensure(bytes) {
    requireReference(hash(bytes) === helperSha);
    const existing = await state();
    if (existing) {
      if (existing.boot === boot && existing.phase === 'active' && (await observe())) return;
      if (existing.boot === boot && !['reserved', 'empty', 'active'].includes(existing.phase))
        throw Error('restore-failed');
      await save({ ...existing, phase: 'empty' });
      await cleanup(existing);
    }
    const value = {
      boot,
      sha,
      helperSha,
      operation: 'f' + randomBytes(7).toString('hex'),
      phase: 'reserved',
    };
    await save(value);
    const executable = await fs.open(binary(value), 'wx', 0o500);
    try {
      await executable.writeFile(bytes);
      await executable.sync();
    } finally {
      await executable.close();
    }
    const file = await verifyBinary(value);
    const witness = await fs.open(fixture(value, '.acquire'), 'wx+', 0o600);
    try {
      await syncDirectory(directory);
      const result = await call(file, ['acquire', value.operation], {
        witness: witness.fd,
        grant: async (line, pid) => {
          value.acquirer = acceptIdentity(line, pid, boot, value.operation);
          value.phase = 'acquire';
          await save(value);
          return 'G';
        },
      });
      requireReference(
        result.code === 0 && value.phase === 'acquire' && (await witness.stat()).size === 17,
      );
      const token = await tokenFromWitness(witness);
      value.phase = 'active';
      value.tokenSha = hash(token);
      await save(value);
    } finally {
      await witness.close();
    }
  }
  async function release() {
    const value = await state();
    if (!value) return;
    if (value.boot !== boot || ['reserved', 'empty'].includes(value.phase)) {
      await cleanup(value);
      return;
    }
    const file = await verifyBinary(value);
    const token = await lookup(value, file);
    if (token) {
      const result = await call(file, ['release', value.operation], {
        grant: async (line, pid) => {
          value.releaser = acceptIdentity(line, pid, boot, value.operation);
          value.tokenSha = hash(token);
          value.phase = 'release';
          await save(value);
          return token;
        },
      });
      requireReference(result.code === 0 && value.phase === 'release');
      requireReference((await lookup(value, file)) === null);
    }
    await save({ ...value, phase: 'empty' });
    await cleanup(value);
  }
  return { ensure, observe, release };
}

module.exports = { pfReference, native };
