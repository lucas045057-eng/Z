// Node 24, from the repository root: node packages/server/test/verifyMigration.mjs [database]
// Only ordinary file reads touch the source. Even a read-only SQLite connection can modify SHM.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { runMigrations } from '../src/db/migrations.ts';
import { configuredDataDir, databasePath } from '../src/db/path.ts';

const source = resolve(process.argv[2] ?? databasePath(configuredDataDir ?? 'data'));
const suffixes = { database: '', wal: '-wal', shm: '-shm' };
const read = path => existsSync(path) ? readFileSync(path) : null;
const sha256 = bytes => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');

function fileHashes(path) {
  return Object.fromEntries(Object.entries(suffixes).map(([name, suffix]) => [name, sha256(read(path + suffix))]));
}

function verify(db) {
  const version = () => db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version;
  const history = () => db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
  const tables = db.prepare(`SELECT name FROM pragma_table_list
    WHERE schema='main' AND type IN ('table','virtual') AND name NOT LIKE 'sqlite_%'
    AND name NOT IN ('schema_migrations', 'inbox_events') ORDER BY name`).all().map(row => row.name);
  const rows = () => Object.fromEntries(tables.map(table => [
    table, db.prepare('SELECT rowid, * FROM "' + table.replaceAll('"', '""') + '" ORDER BY rowid').all(),
  ]));
  const counts = snapshot => ({
    ...Object.fromEntries(tables.map(table => [table, snapshot[table].length])),
    codex_cli: snapshot.agents.filter(agent => agent.adapter_type === 'codex_cli').length,
  });

  const from = version();
  const originalHistory = history();
  const before = rows();
  for (const agent of before.agents) {
    delete agent.external_token_hash;
    delete agent.external_token_prefix;
  }
  runMigrations(db);
  assert.equal(version(), 14);
  const permission = db.prepare("SELECT dflt_value FROM pragma_table_info('agents') WHERE name='permission_mode'").get();
  assert.equal(permission.dflt_value, "'full_access'");
  if (from < 8) assert.equal(db.prepare('SELECT count(*) AS total FROM unread_chat_replies').get().total, 0);
  if (from < 9) assert.equal(db.prepare('SELECT count(*) AS total FROM agent_handle_aliases').get().total, 0);
  if (from < 10) assert.equal(db.prepare('SELECT count(*) AS total FROM seen_approvals').get().total, 0);
  if (from < 11) assert.equal(db.prepare('SELECT count(*) AS total FROM todos').get().total, 0);
  if (from < 12) {
    assert.equal(db.prepare('SELECT count(*) AS total FROM skills').get().total, 0);
    assert.equal(db.prepare('SELECT count(*) AS total FROM agent_skills').get().total, 0);
  }
  if (from < 13) {
    for (const table of ['agent_autonomous_configs', 'autonomous_runs', 'autonomous_memory']) {
      assert.equal(db.prepare('SELECT count(*) AS total FROM ' + table).get().total, 0);
    }
  }
  const applied = history();
  assert.deepEqual(applied.slice(0, originalHistory.length), originalHistory);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('inbox_events','agents_by_token')").all(), []);
  assert.deepEqual(db.prepare("SELECT name FROM pragma_table_info('agents') WHERE name LIKE 'external_token_%'").all(), []);
  const after = rows();
  assert.deepEqual(counts(after), counts(before));
  for (const table of tables) {
    // Keep private content out of assertion diagnostics.
    assert(isDeepStrictEqual(after[table], before[table]), table + ' values or rowids changed');
  }
  runMigrations(db);
  assert.deepEqual(history(), applied);
  assert(isDeepStrictEqual(rows(), after), 'Rerunning migrations changed data');
  return { from, to: version(), before: counts(before), after: counts(after),
    integrity: 'ok', foreignKeyViolations: 0, rerun: 'unchanged' };
}

const before = fileHashes(source);
assert(before.database, 'Source database is missing');
const temp = mkdtempSync(join(tmpdir(), 'z-migration-'));
let result;
let after;
try {
  const copy = join(temp, 'snapshot.sqlite');
  for (const [name, suffix] of Object.entries(suffixes)) {
    if (before[name] !== null) writeFileSync(copy + suffix, readFileSync(source + suffix));
  }
  assert.deepEqual(fileHashes(copy), before, 'Database or sidecars changed during the copy');
  const db = new DatabaseSync(copy);
  try { result = verify(db); } finally { db.close(); }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  after = fileHashes(source);
  assert.deepEqual(after, before, 'Source database, WAL or SHM changed during verification');
}
console.log(JSON.stringify({ ...result, sourceSha256: { before, after } }, null, 2));
