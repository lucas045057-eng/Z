import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, transaction } from '../src/db/database.js';
import { AgentService } from '../src/services/agentService.js';
import { SseHub } from '../src/services/sseHub.js';
import {
  backfillPostTags, migrateAgentsV3, migrateAgentsV6, migrateDirectMessagesV4, migrateFeedV5, runMigrations, schemaV1,
} from '../src/db/migrations.js';

function addAgent(db: DatabaseSync, id: string, handle: string) {
  db.prepare(`INSERT INTO agents
    (id, handle, display_name, avatar, category, adapter_type, workspace_path, created_at, updated_at)
    VALUES (?, ?, '工作助手', '🌱', 'work', 'codex_cli', '/repo', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`)
    .run(id, handle);
}

// Only the two obsolete credential fields and inbox_events are intentionally retired in v7.
function retainedRows(db: DatabaseSync, tables: string[]) {
  return tables.map(table => {
    const rows = db.prepare('SELECT rowid, * FROM ' + table + ' ORDER BY rowid').all();
    if (table === 'agents') {
      for (const row of rows) {
        delete row.external_token_hash;
        delete row.external_token_prefix;
      }
    }
    return rows;
  });
}

it.each([1, 2])('upgrades an existing pre-Worktree v%i database without losing agent data', version => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schemaV1);
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES (1, '2026-01-01');`);
    if (version === 2) db.exec(`INSERT INTO schema_migrations VALUES (2, '2026-01-02');
      CREATE INDEX queued_runs ON agent_runs(agent_id, created_at) WHERE status='queued';`);
    addAgent(db, 'legacy', '工作助手');
    runMigrations(db);
    expect(db.prepare('SELECT id, handle, worktree_enabled, worktree_path, worktree_branch, worktree_base_ref FROM agents').get())
      .toEqual({ id: 'legacy', handle: '工作助手', worktree_enabled: 0,
        worktree_path: null, worktree_branch: null, worktree_base_ref: null });
    expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all())
      .toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map(version => ({ version })));
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='queued_runs'").get()).toBeDefined();
    expect(() => db.exec('UPDATE agents SET worktree_enabled=2')).toThrow(/CHECK/);
    db.exec("UPDATE agents SET worktree_enabled=1, worktree_branch='preserved'");
    runMigrations(db);
    expect(db.prepare('SELECT worktree_branch FROM agents').get()).toEqual({ worktree_branch: 'preserved' });
  } finally {
    db.close();
  }
});

function populateV2(db: DatabaseSync) {
  db.exec(schemaV1);
  db.exec(`
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES (1, '2026-01-01'), (2, '2026-01-02');
    ALTER TABLE agents ADD COLUMN worktree_enabled INTEGER NOT NULL DEFAULT 0 CHECK (worktree_enabled IN (0, 1));
    ALTER TABLE agents ADD COLUMN worktree_path TEXT;
    ALTER TABLE agents ADD COLUMN worktree_branch TEXT;
    ALTER TABLE agents ADD COLUMN worktree_base_ref TEXT;
    CREATE INDEX agents_by_token ON agents(external_token_hash) WHERE external_token_hash IS NOT NULL;

    INSERT INTO agents (id,handle,display_name,avatar,category,adapter_type,workspace_path,session_ref,
      worktree_enabled,worktree_path,worktree_branch,worktree_base_ref,created_at,updated_at)
      VALUES ('a','dev','开发','🌱','work','codex_cli','/repo','session',1,'/tree','feature','abc','t1','t2');
    INSERT INTO posts (id,author_type,author_agent_id,category,source,body,created_at,updated_at)
      VALUES ('p','agent','a','work','cron','status','t1','t2');
    INSERT INTO comments (id,post_id,author_type,author_agent_id,body,run_id,created_at)
      VALUES ('c','p','agent','a','reply','r','t2');
    INSERT INTO agent_runs (id,agent_id,trigger_type,post_id,trigger_comment_id,prompt_text,status,created_at)
      VALUES ('r','a','comment','p','c','update','awaiting_approval','t1');
    INSERT INTO approval_requests (id,agent_id,post_id,comment_id,run_id,title,plan_summary,created_at)
      VALUES ('q','a','p','c','r','edit','update file','t2');
    INSERT INTO conversation_turns (id,agent_id,segment_index,role,content,run_id,created_at)
      VALUES ('t','a',1,'assistant','summary','r','t2');
    INSERT INTO inbox_events (id,agent_id,event_type,post_id,comment_id,payload_json,created_at)
      VALUES ('e','a','comment_reply','p','c','{}','t2');
    INSERT INTO cron_dispatches (id,agent_id,scheduled_slot,run_id,created_at)
      VALUES ('d','a','t1','r','t1');
  `);
  addAgent(db, 'b', 'remote');
  db.exec("UPDATE agents SET external_token_hash='secret', external_token_prefix='prefix' WHERE id='b'");
}

it('upgrades populated v2 agents without detaching children, losing worktrees or breaking search', () => {
  const db = new DatabaseSync(':memory:');
  try {
    populateV2(db);
    const tables = ['agents', 'posts', 'comments', 'agent_runs', 'approval_requests', 'conversation_turns',
      'cron_dispatches', 'search_index'];
    const snapshot = () => retainedRows(db, tables);
    const before = snapshot();
    runMigrations(db);
    expect(snapshot()).toMatchObject(before);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 14 });
    db.exec("UPDATE agents SET display_name='renamed' WHERE id='a'; UPDATE comments SET body='edited'");
    expect(db.prepare('SELECT agent_name, body FROM search_index ORDER BY entity_type').all()).toEqual([
      { agent_name: 'renamed @dev', body: 'edited' }, { agent_name: 'renamed @dev', body: 'status' },
    ]);
  } finally {
    db.close();
  }
});

it('rolls back the v3 swap and restores enforcement if foreign_key_check finds an orphan', () => {
  const db = new DatabaseSync(':memory:');
  try {
    populateV2(db);
    db.exec("PRAGMA foreign_keys=OFF; UPDATE cron_dispatches SET agent_id='missing'; PRAGMA foreign_keys=ON");
    expect(() => runMigrations(db)).toThrow(/foreign key/i);
    expect(db.isTransaction).toBe(false);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 2 });
    expect(db.prepare('SELECT author_agent_id FROM posts').get()).toEqual({ author_agent_id: 'a' });
    expect(() => db.exec("UPDATE agents SET adapter_type='acp' WHERE id='a'")).toThrow(/CHECK/);
  } finally {
    db.close();
  }
});

function populateV3(db: DatabaseSync) {
  populateV2(db);
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(migrateAgentsV3);
  db.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO schema_migrations VALUES (3, '2026-01-03');
    CREATE INDEX queued_runs ON agent_runs(agent_id, created_at) WHERE status='queued';
    CREATE INDEX approvals_by_run ON approval_requests(run_id);
    CREATE INDEX pending_approvals ON approval_requests(agent_id) WHERE status='pending';
    CREATE INDEX turns_by_segment ON conversation_turns(agent_id, segment_index, created_at);
    INSERT INTO attachments (rowid,id,owner_type,owner_id,original_name,stored_rel_path,mime_type,size_bytes,created_at)
      VALUES (17,'file','comment','c','草稿.txt','draft.txt','text/plain',42,'t2');
    UPDATE agent_runs SET rowid=39, log_tail='log', current_step='plan', started_at='t1';
    UPDATE approval_requests SET rowid=26, proposed_actions_json='["edit"]';
    UPDATE inbox_events SET rowid=91, webhook_status='delivered', acked_at='t3';
  `);
}

function populateV5(db: DatabaseSync) {
  populateV3(db);
  db.exec(migrateDirectMessagesV4);
  db.exec(migrateFeedV5);
  db.exec(`INSERT INTO schema_migrations VALUES (4, 't4'), (5, 't5');
    UPDATE agents SET rowid=57, adapter_config_json='{"model":"demo"}', cron_enabled=1 WHERE id='a';
    INSERT INTO agent_lists (id,name,created_at,updated_at) VALUES ('l','列表','t1','t2');
    INSERT INTO agent_list_members VALUES ('l','a','t3');
    INSERT INTO bookmarks VALUES ('b','post','p','t3');
    INSERT INTO notification_dismissals VALUES ('run_failed','r','t3');
    UPDATE posts SET body='#garden';`);
  backfillPostTags(db);
}

function populateV6(db: DatabaseSync) {
  populateV5(db);
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(migrateAgentsV6);
  db.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO schema_migrations VALUES (6, 't6');
    UPDATE agents SET lifecycle_status='muted', runtime_status='error', bio='bio', segment_index=3,
      permission_mode='trust_workspace', rollover_summary='summary', system_prompt='prompt',
      cron_expr='0 0 * * *', cron_prompt='report', cron_catch_up_enabled=0, last_scheduled_slot='t3' WHERE id='a';
    UPDATE agents SET adapter_type='pi_rpc', session_ref='session' WHERE id='b';
    UPDATE posts SET source='external';
    UPDATE agent_runs SET error_message='detail', permission_override='override', finished_at='t3';
    INSERT INTO agent_runs (rowid,id,agent_id,trigger_type,prompt_text,status,created_at)
      VALUES (109,'dm','b','direct_message','private','queued','t1');
    INSERT INTO app_settings VALUES ('test', '{"enabled":true}', 't1');
  `);
}

const retainedTables = ['agents', 'posts', 'comments', 'agent_runs', 'attachments', 'approval_requests',
  'conversation_turns', 'cron_dispatches', 'app_settings', 'search_index', 'agent_lists', 'agent_list_members',
  'post_tags', 'bookmarks', 'notification_dismissals'];

describe('database migrations', () => {
  let db: DatabaseSync;
  beforeEach(() => { db = new DatabaseSync(':memory:'); });
  afterEach(() => db.close());
  const version = () => db.prepare('SELECT max(version) AS version FROM schema_migrations').get()?.version;

  it('creates a fresh v14 database with foreign keys enabled and valid', () => {
    runMigrations(db);
    expect(version()).toBe(14);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('inbox_events','agents_by_token')").all())
      .toEqual([]);
  });

  it('upgrades v13 without changing saved permissions, rowids, references, indexes or triggers', () => {
    populateV6(db);
    runMigrations(db, 13);
    expect(version()).toBe(13);
    db.exec(`INSERT INTO agent_handle_aliases VALUES ('former', 'b');
      INSERT INTO agent_autonomous_configs(agent_id,config_json,updated_at) VALUES ('a','{}','t3');
      CREATE INDEX agents_by_permission ON agents(permission_mode);
      CREATE TRIGGER agent_permission_changed AFTER UPDATE OF permission_mode ON agents BEGIN
        UPDATE agents SET updated_at='changed' WHERE id=NEW.id;
      END;`);
    const snapshot = () => ({
      rows: retainedRows(db, [...retainedTables, 'agent_handle_aliases', 'agent_autonomous_configs']),
      indexesAndTriggers: db.prepare(`SELECT name,sql FROM sqlite_schema WHERE type='trigger'
        OR (type='index' AND tbl_name='agents') ORDER BY name`).all(),
    });
    const before = snapshot();
    const permissions = () => db.prepare('SELECT id,permission_mode FROM agents ORDER BY id').all();
    expect(permissions()).toEqual([
      { id: 'a', permission_mode: 'trust_workspace' }, { id: 'b', permission_mode: 'safe_approval' },
    ]);
    const insert = (mode: string | null) => db.prepare(`INSERT INTO agents
      (id,handle,display_name,avatar,category,adapter_type,workspace_path,permission_mode,created_at,updated_at)
      VALUES ('d','explicit','助手','🌱','work','codex_cli','/repo',?,'t1','t2')`).run(mode);
    expect(() => insert('full_access')).toThrow(/CHECK/);

    runMigrations(db);
    expect(version()).toBe(14);
    expect(snapshot()).toEqual(before);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(() => insert('unknown')).toThrow(/CHECK/);
    expect(() => insert(null)).toThrow(/NOT NULL/);
    addAgent(db, 'c', 'default');
    insert('full_access');
    expect(permissions().slice(2)).toEqual([
      { id: 'c', permission_mode: 'full_access' }, { id: 'd', permission_mode: 'full_access' },
    ]);
    db.exec("UPDATE agents SET permission_mode='safe_approval' WHERE id='d'");
    expect(db.prepare("SELECT updated_at FROM agents WHERE id='d'").get()).toEqual({ updated_at: 'changed' });
    const after = snapshot();
    runMigrations(db);
    expect(snapshot()).toEqual(after);
  });

  it.each([0, 1])('keeps cross-table triggers and views usable across v14 with legacy_alter_table=%i', legacy => {
    runMigrations(db, 13);
    addAgent(db, 'a', 'current');
    db.exec(`PRAGMA legacy_alter_table=${legacy};
      CREATE TRIGGER track_alias AFTER INSERT ON agent_handle_aliases BEGIN
        UPDATE agents SET bio=NEW.handle WHERE id=NEW.agent_id;
      END;
      CREATE VIEW agent_bios AS SELECT id, bio FROM agents;`);

    runMigrations(db);
    expect(db.prepare('PRAGMA legacy_alter_table').get()).toEqual({ legacy_alter_table: legacy });
    db.exec("INSERT INTO agent_handle_aliases VALUES ('former', 'a')");
    expect(db.prepare('SELECT * FROM agent_bios').all()).toEqual([{ id: 'a', bio: 'former' }]);
  });

  it('restores legacy_alter_table when the v14 table swap fails', () => {
    runMigrations(db, 13);
    db.exec('PRAGMA legacy_alter_table=OFF; CREATE TABLE agents_new (id TEXT)');
    expect(() => runMigrations(db)).toThrow(/agents_new already exists/i);
    expect(version()).toBe(13);
    expect(db.prepare('PRAGMA legacy_alter_table').get()).toEqual({ legacy_alter_table: 0 });
  });

  it('rolls back v14 when an existing agent reference is broken', () => {
    runMigrations(db, 13);
    db.exec(`PRAGMA foreign_keys=OFF;
      INSERT INTO agent_handle_aliases VALUES ('former', 'missing');
      PRAGMA foreign_keys=ON`);
    expect(() => runMigrations(db)).toThrow(/foreign key.*v14/i);
    expect(version()).toBe(13);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    addAgent(db, 'missing', 'restored');
    expect(db.prepare('SELECT permission_mode FROM agents').get()).toEqual({ permission_mode: 'safe_approval' });
  });

  it('upgrades v12 with autonomous mode disabled and preserves existing feed data and search', () => {
    populateV6(db);
    runMigrations(db, 12);
    expect(version()).toBe(12);
    db.exec(`UPDATE posts SET rowid=73, needs_attention=1, mentioned_agent_ids_json='["b"]' WHERE id='p';
      INSERT INTO unread_activity VALUES ('comment:c','p','c')`);
    const insert = (source: string) => db.prepare(`INSERT INTO posts
      (id,author_type,author_agent_id,category,source,body,created_at,updated_at)
      VALUES ('new','agent','a','work',?,'discovery','t3','t3')`).run(source);
    expect(() => insert('autonomous')).toThrow(/CHECK/);
    const snapshot = () => ({
      rows: retainedRows(db, [...retainedTables, 'unread_activity']),
      indexesAndTriggers: db.prepare(`SELECT name,sql FROM sqlite_schema WHERE type='trigger'
        OR (type='index' AND tbl_name='posts') ORDER BY name`).all(),
    });
    const before = snapshot();
    runMigrations(db);
    expect(version()).toBe(14);
    expect(snapshot()).toEqual(before);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(new AgentService(db, new SseHub()).get('b').autonomous.enabled).toBe(false);
    expect(db.prepare('SELECT * FROM agent_autonomous_configs').all()).toEqual([]);
    expect(() => insert('unknown')).toThrow(/CHECK/);
    insert('autonomous');
    const search = (text: string) => db.prepare('SELECT entity_id FROM search_index WHERE search_index MATCH ?').all(text);
    expect(search('garden')).toEqual([{ entity_id: 'p' }]);
    expect(search('reply')).toEqual([{ entity_id: 'c' }]);
    expect(search('discovery')).toEqual([{ entity_id: 'new' }]);
    db.exec("UPDATE posts SET body='revised' WHERE id='new'");
    expect(search('discovery')).toEqual([]);
    expect(search('revised')).toEqual([{ entity_id: 'new' }]);
    db.exec("DELETE FROM posts WHERE id='new'");
    expect(search('revised')).toEqual([]);
    runMigrations(db);
    expect(snapshot()).toEqual(before);
  });

  it('keeps autonomous history on post deletion and clears it when its agent is deleted', () => {
    runMigrations(db);
    addAgent(db, 'a', 'dev');
    db.exec(`INSERT INTO agent_autonomous_configs(agent_id,config_json,updated_at) VALUES ('a','{}','t1');
      INSERT INTO posts(id,author_type,author_agent_id,category,source,body,created_at,updated_at)
        VALUES ('p','agent','a','work','autonomous','update','t1','t1');
      INSERT INTO autonomous_runs(id,agent_id,trigger,local_day,mode,status,post_id,started_at)
        VALUES ('r','a','manual','2026-01-01','thought','published','p','t1');
      INSERT INTO autonomous_memory(id,agent_id,run_id,post_id,kind,topic,summary,created_at)
        VALUES ('m','a','r','p','thought','work','update','t1')`);
    expect(() => db.exec('UPDATE autonomous_runs SET model_calls=-1')).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE autonomous_memory SET kind='silent'")).toThrow(/CHECK/);
    db.exec("DELETE FROM posts WHERE id='p'");
    expect(db.prepare('SELECT post_id FROM autonomous_runs').get()).toEqual({ post_id: null });
    expect(db.prepare('SELECT post_id FROM autonomous_memory').get()).toEqual({ post_id: null });
    db.exec("DELETE FROM agents WHERE id='a'");
    for (const table of ['agent_autonomous_configs', 'autonomous_runs', 'autonomous_memory']) {
      expect(db.prepare('SELECT * FROM ' + table).all()).toEqual([]);
    }
  });

  it('adds empty skill tables to v11 and preserves subsequent bindings across reruns', () => {
    runMigrations(db, 11);
    addAgent(db, 'a', 'dev');
    db.exec("INSERT INTO todos(id,text) VALUES ('t','备份')");
    expect(version()).toBe(11);
    runMigrations(db);
    expect(version()).toBe(14);
    expect(db.prepare('SELECT * FROM todos').all()).toEqual([{ id: 't', text: '备份', done: 0 }]);
    expect(db.prepare('SELECT * FROM skills').all()).toEqual([]);
    const bindings = () => db.prepare('SELECT * FROM agent_skills').all();
    expect(bindings()).toEqual([]);
    db.exec(`INSERT INTO skills(id,slug,name,source_mode,content,created_at,updated_at)
      VALUES ('s','review','审查','inline','检查差异','t1','t1');
      INSERT INTO agent_skills VALUES ('a','s','t2')`);
    runMigrations(db);
    expect(bindings()).toEqual([{ agent_id: 'a', skill_id: 's', added_at: 't2' }]);
    db.exec("DELETE FROM agents WHERE id='a'");
    expect(bindings()).toEqual([]);
    expect(db.prepare('SELECT slug FROM skills').all()).toEqual([{ slug: 'review' }]);
  });

  it('migrates only the newest activity of previously flagged threads and never replays seen items', () => {
    populateV6(db);
    db.exec(`UPDATE posts SET needs_attention=1 WHERE id='p';
      INSERT INTO comments (id,post_id,author_type,author_agent_id,body,created_at)
        VALUES ('latest','p','agent','a','latest','t2');
      INSERT INTO posts (id,author_type,author_agent_id,category,source,body,needs_attention,is_archived,created_at,updated_at)
        VALUES ('seen','agent','a','work','cron','seen',0,0,'t1','t1'),
               ('hidden','agent','a','work','cron','archived',1,1,'t1','t1'),
               ('new','agent','a','work','system','new',1,0,'t1','t1')`);
    runMigrations(db);
    const unread = () => db.prepare('SELECT * FROM unread_activity ORDER BY notification_id').all();
    expect(unread()).toEqual([
      { notification_id: 'comment:latest', post_id: 'p', comment_id: 'latest' },
      { notification_id: 'post:new:system', post_id: 'new', comment_id: null },
    ]);
    db.exec("DELETE FROM unread_activity WHERE post_id='p'; INSERT INTO seen_approvals VALUES ('q')");
    runMigrations(db);
    expect(unread()).toHaveLength(1);
    expect(db.prepare('SELECT * FROM seen_approvals').all()).toEqual([{ approval_id: 'q' }]);
    db.exec("DELETE FROM posts WHERE id='new'; DELETE FROM approval_requests WHERE id='q'");
    expect(unread()).toEqual([]);
    expect(db.prepare('SELECT * FROM seen_approvals').all()).toEqual([]);
  });

  it('leaves historical DMs read and keeps one unread reply per agent until its run is removed', () => {
    populateV6(db);
    db.exec("UPDATE agent_runs SET status='succeeded', finished_at='t2' WHERE id='dm'");
    runMigrations(db);
    const unread = () => db.prepare('SELECT * FROM unread_chat_replies').all();
    expect(unread()).toEqual([]);
    db.exec("INSERT INTO unread_chat_replies VALUES ('b','dm')");
    expect(() => db.exec("INSERT INTO unread_chat_replies VALUES ('b','dm')")).toThrow(/UNIQUE/);
    runMigrations(db);
    expect(unread()).toEqual([{ agent_id: 'b', run_id: 'dm' }]);
    db.exec("DELETE FROM agent_runs WHERE id='dm'");
    expect(unread()).toEqual([]);
  });

  it('preserves imported handles and retains aliases across migrations until their owner is deleted', () => {
    populateV6(db);
    runMigrations(db);
    const aliases = () => db.prepare('SELECT * FROM agent_handle_aliases').all();
    expect(aliases()).toEqual([]);
    expect(db.prepare("SELECT handle FROM agents WHERE id='a'").get()).toEqual({ handle: 'dev' });
    addAgent(db, 'c', 'current');
    db.exec("INSERT INTO agent_handle_aliases VALUES ('former','c')");
    expect(() => db.exec("INSERT INTO agent_handle_aliases VALUES ('former','a')")).toThrow(/UNIQUE/);
    runMigrations(db);
    expect(aliases()).toEqual([{ handle: 'former', agent_id: 'c' }]);
    db.exec("DELETE FROM agents WHERE id='c'");
    expect(aliases()).toEqual([]);
  });

  it('requires a workspace and unique non-null sessions within each of the four adapters', () => {
    runMigrations(db);
    expect(db.prepare(`SELECT "unique", partial FROM pragma_index_list('agents')
      WHERE name='agents_cli_session'`).get()).toEqual({ unique: 1, partial: 1 });
    const insert = db.prepare(`INSERT INTO agents
      (id,handle,display_name,avatar,category,adapter_type,workspace_path,session_ref,created_at,updated_at)
      VALUES (?1,?1,'助手','🌱','work',?2,?3,?4,'t1','t2')`);
    for (const adapter of ['claude_code', 'codex_cli', 'acp', 'pi_rpc']) {
      for (const workspace of [null, '', '   ']) {
        expect(() => insert.run({ 1: adapter, 2: adapter, 3: workspace, 4: null })).toThrow(/CHECK|NOT NULL/);
      }
      insert.run({ 1: adapter, 2: adapter, 3: '/repo', 4: 'shared' });
      expect(() => insert.run({ 1: 'duplicate', 2: adapter, 3: '/repo', 4: 'shared' })).toThrow(/UNIQUE/);
      for (const n of [1, 2]) insert.run({ 1: adapter + n, 2: adapter, 3: '/repo', 4: null });
    }
    for (const adapter of ['openai_compat', 'external', 'pty', 'unknown']) {
      expect(() => insert.run({ 1: adapter, 2: adapter, 3: '/repo', 4: null })).toThrow(/CHECK/);
    }
  });

  it('upgrades v6 even if the inbox table is already absent', () => {
    populateV6(db);
    db.exec('DROP TABLE inbox_events');
    runMigrations(db);
    expect(version()).toBe(14);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('retains v6 data, rowids, indexes and search triggers while removing inbox and token storage', () => {
    populateV6(db);
    const rows = () => retainedRows(db, retainedTables);
    const before = rows();
    const indexes = () => db.prepare(`SELECT name, sql FROM sqlite_schema
      WHERE type='index' AND tbl_name='agent_runs' ORDER BY name`).all();
    const triggers = () => db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' ORDER BY name").all();
    const originalIndexes = indexes();
    const originalTriggers = triggers();
    runMigrations(db);
    expect(version()).toBe(14);
    expect(rows()).toEqual(before);
    expect(indexes()).toEqual(originalIndexes);
    expect(triggers()).toEqual(originalTriggers);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('agents_by_token','inbox_events','inbox_by_agent')")
      .all()).toEqual([]);
    expect(db.prepare("SELECT name FROM pragma_table_info('agents') WHERE name LIKE 'external_token_%'").all())
      .toEqual([]);
    expect(() => db.exec("UPDATE agent_runs SET trigger_type='external_inbox'")).toThrow(/CHECK/);
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    runMigrations(db);
    expect(rows()).toEqual(before);
    db.exec("UPDATE agents SET display_name='助手' WHERE id='a'; UPDATE comments SET body='edited'");
    expect(db.prepare('SELECT agent_name, body FROM search_index ORDER BY entity_type').all()).toEqual([
      { agent_name: '助手 @dev', body: 'edited' }, { agent_name: '助手 @dev', body: '#garden' },
    ]);
  });

  it.each(['openai_compat', 'external', 'pty'])('reports unsupported %s agents and leaves v6 intact', adapter => {
    populateV6(db);
    db.prepare("UPDATE agents SET adapter_type=? WHERE id='b'").run(adapter);
    expect(() => runMigrations(db)).toThrow(new RegExp('unsupported.*' + adapter, 'i'));
    expect(version()).toBe(6);
    expect(db.isTransaction).toBe(false);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare("SELECT adapter_type, external_token_hash FROM agents WHERE id='b'").get())
      .toEqual({ adapter_type: adapter, external_token_hash: 'secret' });
    expect(db.prepare('SELECT rowid FROM inbox_events').get()).toEqual({ rowid: 91 });
  });

  it('refuses to silently discard or reinterpret a legacy inbox run', () => {
    populateV6(db);
    db.exec("UPDATE agent_runs SET trigger_type='external_inbox' WHERE id='r'");
    expect(() => runMigrations(db)).toThrow(/external_inbox/);
    expect(version()).toBe(6);
    expect(db.prepare("SELECT trigger_type FROM agent_runs WHERE id='r'").get()).toEqual({ trigger_type: 'external_inbox' });
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  });

  it('rolls back both v7 table swaps and the inbox drop if an existing child is orphaned', () => {
    populateV6(db);
    db.exec("PRAGMA foreign_keys=OFF; UPDATE agent_list_members SET agent_id='missing'; PRAGMA foreign_keys=ON");
    const schema = () => db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
    const before = schema();
    expect(() => runMigrations(db)).toThrow(/foreign key.*v7/i);
    expect(version()).toBe(6);
    expect(db.isTransaction).toBe(false);
    expect(schema()).toEqual(before);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('SELECT rowid FROM inbox_events').get()).toEqual({ rowid: 91 });
    expect(db.prepare("SELECT external_token_prefix FROM agents WHERE id='b'").get()).toEqual({ external_token_prefix: 'prefix' });
  });

  it('preserves all populated v5 rows and rowids, enforces Pi sessions and restores the feed triggers', () => {
    populateV5(db);
    const rows = () => retainedRows(db, retainedTables);
    const before = rows();
    const insert = db.prepare(`INSERT INTO agents (id,handle,display_name,avatar,category,adapter_type,
      workspace_path,session_ref,created_at,updated_at) VALUES (?1,?1,'Pi','π','work','pi_rpc',?2,'file','t','t')`);
    expect(() => insert.run({ 1: 'pi', 2: '/repo' })).toThrow(/CHECK/);
    runMigrations(db);
    expect(version()).toBe(14);
    expect(rows()).toEqual(before);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    for (const workspace of [null, ' ']) expect(() => insert.run({ 1: 'pi', 2: workspace })).toThrow(/CHECK|NOT NULL/);
    insert.run({ 1: 'pi', 2: '/repo' });
    expect(() => insert.run({ 1: 'pi2', 2: '/repo' })).toThrow(/UNIQUE/);
    db.exec("UPDATE agents SET display_name='助手' WHERE id='a'; UPDATE posts SET body='edited'");
    expect(db.prepare("SELECT agent_name, body FROM search_index WHERE entity_type='post'").get())
      .toEqual({ agent_name: '助手 @dev', body: 'edited' });
    const after = rows();
    runMigrations(db);
    expect(rows()).toEqual(after);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  });

  it('rolls the v6 agent swap back and restores FK enforcement if a v5 list membership is orphaned', () => {
    populateV5(db);
    db.exec("PRAGMA foreign_keys=OFF; UPDATE agent_list_members SET agent_id='missing'; PRAGMA foreign_keys=ON");
    expect(() => runMigrations(db)).toThrow(/foreign key.*v6/i);
    expect(version()).toBe(5);
    expect(db.isTransaction).toBe(false);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(() => db.exec("UPDATE agents SET adapter_type='pi_rpc' WHERE id='a'")).toThrow(/CHECK/);
  });

  it('upgrades populated v4 without loss and indexes existing tags exactly once', () => {
    populateV3(db);
    db.exec(migrateDirectMessagesV4);
    db.exec(`INSERT INTO schema_migrations VALUES (4, 't4');
      UPDATE posts SET body='#Web #web'; UPDATE comments SET body='回复#宣传片'`);
    const tables = ['agents', 'posts', 'comments', 'agent_runs', 'approval_requests', 'conversation_turns',
      'attachments', 'cron_dispatches', 'app_settings', 'search_index'];
    const snapshot = () => retainedRows(db, tables);
    const before = snapshot();
    runMigrations(db);
    expect(version()).toBe(14);
    expect(snapshot()).toMatchObject(before);
    expect(db.prepare('SELECT is_hidden FROM comments').get()).toEqual({ is_hidden: 0 });
    const tags = () => db.prepare('SELECT tag, source_type FROM post_tags ORDER BY tag').all();
    expect(tags()).toEqual([{ tag: 'web', source_type: 'post' }, { tag: '宣传片', source_type: 'comment' }]);
    const after = snapshot();
    db.exec('DELETE FROM post_tags');
    runMigrations(db);
    expect(tags()).toHaveLength(2);
    backfillPostTags(db);
    expect(tags()).toHaveLength(2);
    expect(snapshot()).toEqual(after);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('preserves v3 rows, rowids, indexes and foreign keys, accepts DMs and reruns unchanged', () => {
    populateV3(db);
    const tables = ['agents', 'posts', 'comments', 'agent_runs', 'attachments', 'approval_requests',
      'conversation_turns', 'cron_dispatches', 'search_index'];
    const rows = () => retainedRows(db, tables);
    const keys = () => tables.map(table => db.prepare('PRAGMA foreign_key_list(' + table + ')').all());
    const indexes = () => db.prepare(`SELECT name, sql FROM sqlite_schema WHERE type='index'
      AND tbl_name <> 'inbox_events' AND name NOT IN ('agents_by_token','agents_cli_session') ORDER BY name`).all();
    const before = { rows: rows(), keys: keys(), indexes: indexes() };
    expect(version()).toBe(3);
    expect(() => db.exec("UPDATE agent_runs SET trigger_type='direct_message'")).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE attachments SET owner_type='turn'")).toThrow(/CHECK/);
    expect(() => db.exec('UPDATE approval_requests SET post_id=NULL')).toThrow(/NOT NULL/);
    runMigrations(db);
    expect(version()).toBe(14);
    expect(rows()).toMatchObject(before.rows);
    expect(keys()).toEqual(before.keys);
    expect(indexes()).toEqual(expect.arrayContaining(before.indexes));
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    db.exec(`
      INSERT INTO agent_runs (id,agent_id,trigger_type,prompt_text,status,created_at)
        VALUES ('dm','a','direct_message','私聊','queued','t3');
      INSERT INTO attachments (id,owner_type,owner_id,original_name,stored_rel_path,mime_type,size_bytes,created_at)
        VALUES ('img','turn','t','图.png','file.png','image/png',23,'t3');
      INSERT INTO approval_requests (id,agent_id,post_id,run_id,title,plan_summary,created_at)
        VALUES ('dmq','a',NULL,'dm','edit','private','t3');
    `);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const after = rows();
    const history = () => db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    const applied = history();
    runMigrations(db);
    expect(rows()).toEqual(after);
    expect(history()).toEqual(applied);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('rolls back the entire v4 swap and restores enforcement on a foreign key violation', () => {
    populateV3(db);
    db.exec("PRAGMA foreign_keys=OFF; UPDATE approval_requests SET post_id='missing'; PRAGMA foreign_keys=ON");
    expect(() => runMigrations(db)).toThrow(/foreign key/i);
    expect(db.isTransaction).toBe(false);
    expect(version()).toBe(3);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(() => db.exec("UPDATE attachments SET owner_type='turn'")).toThrow(/CHECK/);
    expect(() => db.exec('UPDATE approval_requests SET post_id=NULL')).toThrow(/NOT NULL/);
  });
});

it.each([[6, 'WAL'], [6, 'DELETE'], [13, 'WAL'], [13, 'DELETE']] as const)(
  'verifies a v%i %s snapshot without changing source files or sidecars', (from, mode) => {
    const dir = mkdtempSync(join(tmpdir(), 'z-test-snapshot-'));
    const path = join(dir, 'fixture.sqlite');
    const db = new DatabaseSync(path);
    try {
      db.exec(`PRAGMA journal_mode=${mode}; PRAGMA wal_autocheckpoint=0`);
      populateV6(db);
      if (from === 13) runMigrations(db, 13);
      const files = () => ['', '-wal', '-shm'].map(suffix => existsSync(path + suffix) ? readFileSync(path + suffix) : null);
      const before = files();
      expect(before.filter(Boolean)).toHaveLength(mode === 'WAL' ? 3 : 1);
      const output = execFileSync(process.execPath, [join(import.meta.dirname, 'verifyMigration.mjs'), path],
        { encoding: 'utf8' });
      expect(isDeepStrictEqual(files(), before)).toBe(true);
      const result = JSON.parse(output);
      expect(result).toMatchObject({ from, to: 14, integrity: 'ok', foreignKeyViolations: 0, rerun: 'unchanged',
        before: { codex_cli: 1, agents: 2, agent_runs: 2 }, after: { codex_cli: 1, agents: 2, agent_runs: 2 } });
      expect(result.sourceSha256.before).toEqual(result.sourceSha256.after);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  },
);

it('reopens a WAL database with existing data and applies each migration only once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'z-test-database-'));
  const path = join(dir, 'data', 'z.sqlite');
  let db: DatabaseSync | undefined;
  try {
    db = openDatabase(path);
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    addAgent(db, 'a', '工作助手');
    db.exec("INSERT INTO todos(id,text,done) VALUES ('first','保存资料',1), ('second','明天跟进',0)");
    const versions = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    expect(versions.length).toBeGreaterThan(0);
    db.close();

    db = openDatabase(path);
    runMigrations(db);
    expect(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()).toEqual(versions);
    expect(db.prepare('SELECT handle FROM agents').all()).toEqual([{ handle: '工作助手' }]);
    expect(db.prepare('SELECT * FROM todos ORDER BY rowid DESC').all()).toEqual([
      { id: 'second', text: '明天跟进', done: 0 },
      { id: 'first', text: '保存资料', done: 1 },
    ]);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  } finally {
    if (db?.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite invariants', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = openDatabase(':memory:');
    addAgent(db, 'a', 'agent_a');
  });
  afterEach(() => db.close());

  it('sets up all current tables on a fresh database', () => {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    expect(tables.map(row => row.name)).toEqual(expect.arrayContaining([
      'agent_lists', 'agent_list_members', 'post_tags', 'bookmarks', 'notification_dismissals', 'unread_chat_replies',
      'agent_handle_aliases', 'unread_activity', 'seen_approvals', 'todos', 'skills', 'agent_skills',
      'agent_autonomous_configs', 'autonomous_runs', 'autonomous_memory',
      'schema_migrations', 'agents', 'posts', 'comments', 'attachments', 'approval_requests',
      'agent_runs', 'conversation_turns', 'cron_dispatches', 'app_settings', 'search_index',
    ]));
  });

  it('starts todos unchecked and enforces their storage constraints', () => {
    db.exec("INSERT INTO todos(id,text) VALUES ('one','备份')");
    expect(db.prepare('SELECT done FROM todos').get()).toEqual({ done: 0 });
    const insert = db.prepare('INSERT INTO todos(id,text,done) VALUES (?,?,?)');
    expect(() => insert.run('two', '   ', 0)).toThrow(/CHECK/);
    expect(() => insert.run('three', '长'.repeat(201), 0)).toThrow(/CHECK/);
    expect(() => insert.run('four', '开会', 2)).toThrow(/CHECK/);
  });

  it('rejects duplicate handles and invalid lifecycle states', () => {
    expect(() => addAgent(db, 'b', 'agent_a')).toThrow(/UNIQUE/);
    expect(() => db.exec("UPDATE agents SET lifecycle_status = 'deleted'")).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE agents SET workspace_path = ''")).toThrow(/CHECK/);
  });

  it('requires a known agent and deduplicates scheduled slots per agent', () => {
    const insert = db.prepare(`INSERT INTO cron_dispatches (id, agent_id, scheduled_slot, created_at)
      VALUES (?, ?, '2026-01-01T00:00:00Z', '2026-01-01')`);
    expect(() => insert.run('one', 'missing')).toThrow(/FOREIGN KEY/);
    insert.run('one', 'a');
    expect(() => insert.run('two', 'a')).toThrow(/UNIQUE/);
    addAgent(db, 'b', 'agent_b');
    expect(insert.run('two', 'b').changes).toBe(1);
  });

  it('rolls back the whole unit of work and releases the transaction after an error', () => {
    expect(() => transaction(db, () => {
      addAgent(db, 'b', 'agent_b');
      addAgent(db, 'c', 'agent_a');
    })).toThrow(/UNIQUE/);
    expect(db.prepare('SELECT id FROM agents').all()).toEqual([{ id: 'a' }]);
    expect(transaction(db, () => {
      addAgent(db, 'b', 'agent_b');
      return 'saved';
    })).toBe('saved');
    expect(db.isTransaction).toBe(false);
    expect(db.prepare("SELECT handle FROM agents WHERE id = 'b'").get()).toEqual({ handle: 'agent_b' });
  });

  it('allows an outer transaction to recover from a failed nested unit of work', () => {
    transaction(db, () => {
      addAgent(db, 'b', 'agent_b');
      expect(() => transaction(db, () => {
        addAgent(db, 'c', 'agent_c');
        throw new Error('cancel');
      })).toThrow('cancel');
      expect(db.isTransaction).toBe(true);
    });
    expect(db.prepare('SELECT id FROM agents ORDER BY id').all()).toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  it('rejects async callbacks instead of committing an unfinished operation', () => {
    expect(() => transaction(db, async () => {
      addAgent(db, 'b', 'agent_b');
    })).toThrow(/synchronous/);
    expect(db.prepare('SELECT id FROM agents').all()).toEqual([{ id: 'a' }]);
  });
});
