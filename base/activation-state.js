'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const locks = new Map();
const shaPattern = /^[a-f0-9]{40}$/;

async function exclusive(file, work, retryBusy = false) {
  const key = path.resolve(file);
  let db;
  async function acquire() {
    if (locks.has(key)) throw new Error('busy');
    locks.set(key, false);
    try {
      const lockPath = `${key}.lease.sqlite`;
      try {
        const handle = await fs.open(lockPath, 'wx', 0o600);
        await handle.close();
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      const stat = await fs.lstat(lockPath);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0
      )
        throw new Error('lease');
      db = new DatabaseSync(lockPath);
      db.exec('BEGIN EXCLUSIVE');
      locks.set(key, true);
    } catch (error) {
      release();
      throw error;
    }
  }
  function release() {
    try {
      db?.close();
    } finally {
      db = undefined;
      locks.delete(key);
    }
  }
  async function takeLease() {
    for (const wait of retryBusy ? [50, 100, 200, 400, 800, 1600, 3200] : []) {
      try {
        await acquire();
        return;
      } catch (error) {
        if (error.message !== 'busy' && error.errcode !== 5) throw error;
      }
      await delay(wait);
    }
    await acquire();
  }
  await takeLease();
  try {
    return await work(async (outside) => {
      if (!db) throw Error('lease');
      release();
      try {
        return await outside();
      } finally {
        await takeLease();
      }
    });
  } finally {
    if (db) release();
  }
}

function holdsExclusive(file) {
  return locks.get(path.resolve(file)) === true;
}

function marker(db) {
  const exists = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'activation_state'")
    .get();
  if (!exists) return null;
  const table = db
    .prepare(
      "SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = 'activation_state' AND type = 'table'",
    )
    .get();
  if (!table || table.strict !== 1) throw new Error('state');
  const rows = db.prepare('SELECT id, current_sha, previous_sha FROM activation_state').all();
  const row = rows[0];
  if (
    rows.length !== 1 ||
    row.id !== 1 ||
    typeof row.current_sha !== 'string' ||
    !shaPattern.test(row.current_sha) ||
    !(
      row.previous_sha === null ||
      (typeof row.previous_sha === 'string' && shaPattern.test(row.previous_sha))
    ) ||
    row.current_sha === row.previous_sha
  )
    throw new Error('state');
  return { current: row.current_sha, previous: row.previous_sha };
}

function readMarker(file, recover = false) {
  const db = new DatabaseSync(file, { readOnly: !recover, defensive: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    return marker(db);
  } finally {
    db.close();
  }
}
function initialDatabasePaths(data, sha) {
  return { live: path.join(data, 'core.db'), staging: path.join(data, '.initial-' + sha + '.db') };
}

module.exports = { exclusive, holdsExclusive, initialDatabasePaths, marker, readMarker };

function sameSelection(left, right) {
  return left?.current === right.current && left?.previous === right.previous;
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{kind: 'update' | 'previous', current: string, previous: string | null}} selected
 * @param {string} target
 */
function commitActivation(db, selected, target) {
  if (
    !shaPattern.test(target) ||
    target === selected.current ||
    (selected.kind !== 'update' && (selected.kind !== 'previous' || target !== selected.previous))
  )
    throw Error('state');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!sameSelection(marker(db), selected)) throw Error('state');
    const previous = selected.kind === 'update' ? selected.current : null;
    if (
      db
        .prepare('UPDATE activation_state SET current_sha = ?, previous_sha = ? WHERE id = 1')
        .run(target, previous).changes !== 1
    )
      throw Error('state');
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function activationCommitted(state, selection) {
  return (
    state?.current === selection.sha &&
    state.previous === (selection.kind === 'update' ? selection.current : null)
  );
}

/**
 * The port supplies the migration and its marker in the same SQLite database.
 * The active selection is already durable when this transaction starts.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{kind: 'update' | 'previous', current: string, previous: string | null, sha: string}} selection
 * @param {{
 *   applied(db: import('node:sqlite').DatabaseSync, selection: object): boolean,
 *   apply(db: import('node:sqlite').DatabaseSync, selection: object): void,
 *   mark(db: import('node:sqlite').DatabaseSync, selection: object): void
 * } | undefined} migration
 */
function finishActivationMigration(db, selection, migration) {
  if (selection.kind !== 'update' || !migration) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!activationCommitted(marker(db), selection)) throw Error('state');
    if (!migration.applied(db, selection)) {
      migration.apply(db, selection);
      migration.mark(db, selection);
      if (!migration.applied(db, selection)) throw Error('state');
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

module.exports.activationCommitted = activationCommitted;
module.exports.sameSelection = sameSelection;
module.exports.commitActivation = commitActivation;
module.exports.finishActivationMigration = finishActivationMigration;
