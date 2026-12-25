import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from './migrations.js';

export function openDatabase(path: string): DatabaseSync {
  const fileBacked = path !== ':memory:';
  if (fileBacked) mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    // REPLACE only runs the old row's search-index delete trigger with this enabled.
    db.exec('PRAGMA recursive_triggers = ON');
    if (fileBacked) db.exec('PRAGMA journal_mode = WAL');
    runMigrations(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Keep all work synchronous so no other request can join this transaction. */
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT z_work' : 'BEGIN IMMEDIATE');
  try {
    const value = work();
    if (value instanceof Promise) throw new TypeError('SQLite transactions must be synchronous');
    db.exec(nested ? 'RELEASE z_work' : 'COMMIT');
    return value;
  } catch (error) {
    if (db.isTransaction) {
      db.exec(nested ? 'ROLLBACK TO z_work; RELEASE z_work' : 'ROLLBACK');
    }
    throw error;
  }
}
