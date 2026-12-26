import type { DatabaseSync } from 'node:sqlite';
import { extractHashtags } from '@z/shared';

const schema = `
  CREATE TABLE agents (
    id TEXT PRIMARY KEY NOT NULL,
    handle TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    avatar TEXT NOT NULL,
    bio TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL CHECK (category IN ('work', 'info', 'general')),
    adapter_type TEXT NOT NULL CHECK (adapter_type IN ('claude_code', 'codex_cli', 'openai_compat', 'external')),
    lifecycle_status TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle_status IN ('active', 'muted', 'archived')),
    runtime_status TEXT NOT NULL DEFAULT 'idle' CHECK (runtime_status IN ('idle', 'running', 'awaiting_approval', 'error')),
    workspace_path TEXT,
    permission_mode TEXT NOT NULL DEFAULT 'safe_approval' CHECK (permission_mode IN ('safe_approval', 'trust_workspace')),
    session_ref TEXT,
    segment_index INTEGER NOT NULL DEFAULT 1,
    rollover_summary TEXT NOT NULL DEFAULT '',
    system_prompt TEXT NOT NULL DEFAULT '',
    adapter_config_json TEXT NOT NULL DEFAULT '{}',
    external_token_hash TEXT,
    external_token_prefix TEXT,
    cron_expr TEXT,
    cron_prompt TEXT,
    cron_enabled INTEGER NOT NULL DEFAULT 0 CHECK (cron_enabled IN (0, 1)),
    cron_catch_up_enabled INTEGER NOT NULL DEFAULT 1 CHECK (cron_catch_up_enabled IN (0, 1)),
    last_scheduled_slot TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (adapter_type NOT IN ('claude_code', 'codex_cli') OR length(trim(coalesce(workspace_path, ''))) > 0)
  );

  CREATE UNIQUE INDEX agents_cli_session ON agents(adapter_type, session_ref)
    WHERE adapter_type IN ('claude_code', 'codex_cli') AND session_ref IS NOT NULL;

  CREATE TABLE posts (
    id TEXT PRIMARY KEY NOT NULL,
    author_type TEXT NOT NULL CHECK (author_type IN ('human', 'agent')),
    author_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
    category TEXT NOT NULL CHECK (category IN ('work', 'info', 'general', 'memo')),
    source TEXT NOT NULL CHECK (source IN ('human', 'cron', 'progress_report', 'mcp', 'external', 'system')),
    body TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '{}',
    needs_attention INTEGER NOT NULL DEFAULT 0 CHECK (needs_attention IN (0, 1)),
    is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    mentioned_agent_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX posts_by_time ON posts(created_at);
  CREATE INDEX posts_by_agent ON posts(author_agent_id, created_at);
  CREATE INDEX posts_by_category ON posts(category, created_at);
  CREATE INDEX posts_attention ON posts(created_at) WHERE needs_attention = 1;

  CREATE TABLE comments (
    id TEXT PRIMARY KEY NOT NULL,
    post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    parent_comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
    author_type TEXT NOT NULL CHECK (author_type IN ('human', 'agent')),
    author_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '{}',
    run_id TEXT,
    mentioned_agent_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE INDEX comments_by_post ON comments(post_id, created_at);
  CREATE INDEX comments_by_parent ON comments(parent_comment_id);
  CREATE INDEX comments_by_author ON comments(author_agent_id);

  CREATE TABLE attachments (
    id TEXT PRIMARY KEY NOT NULL,
    owner_type TEXT NOT NULL CHECK (owner_type IN ('post', 'comment', 'agent_avatar')),
    owner_id TEXT,
    original_name TEXT NOT NULL,
    stored_rel_path TEXT NOT NULL,
    local_source_path TEXT,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    is_image INTEGER NOT NULL DEFAULT 0 CHECK (is_image IN (0, 1)),
    created_at TEXT NOT NULL
  );
  CREATE INDEX attachments_by_owner ON attachments(owner_type, owner_id);

  CREATE TABLE approval_requests (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
    run_id TEXT,
    title TEXT NOT NULL,
    plan_summary TEXT NOT NULL,
    proposed_actions_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    decision_note TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT
  );
  CREATE INDEX approvals_by_post ON approval_requests(post_id, comment_id);

  CREATE TABLE agent_runs (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    trigger_type TEXT NOT NULL CHECK (trigger_type IN (
      'comment', 'human_post_mention', 'cron', 'cron_catch_up', 'progress_report', 'approval_followup', 'external_inbox'
    )),
    post_id TEXT REFERENCES posts(id) ON DELETE SET NULL,
    trigger_comment_id TEXT,
    prompt_text TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled', 'skipped_no_update'
    )),
    current_step TEXT NOT NULL DEFAULT '',
    log_tail TEXT NOT NULL DEFAULT '',
    error_message TEXT,
    permission_override TEXT,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX runs_by_agent ON agent_runs(agent_id, created_at);
  CREATE INDEX runs_by_post ON agent_runs(post_id, status);

  CREATE TABLE conversation_turns (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    segment_index INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
    content TEXT NOT NULL,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    meta_json TEXT NOT NULL DEFAULT '{}',
    run_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX turns_by_agent ON conversation_turns(agent_id, created_at);

  CREATE TABLE inbox_events (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    event_type TEXT NOT NULL CHECK (event_type IN (
      'post_mention', 'comment_reply', 'comment_mention', 'cron_trigger', 'approval_decision'
    )),
    post_id TEXT NOT NULL,
    comment_id TEXT,
    payload_json TEXT NOT NULL,
    webhook_status TEXT NOT NULL DEFAULT 'none' CHECK (webhook_status IN ('none', 'pending', 'delivered', 'failed')),
    acked_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX inbox_by_agent ON inbox_events(agent_id, acked_at, created_at);

  CREATE TABLE cron_dispatches (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    scheduled_slot TEXT NOT NULL,
    is_catch_up INTEGER NOT NULL DEFAULT 0 CHECK (is_catch_up IN (0, 1)),
    run_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (agent_id, scheduled_slot)
  );

  CREATE TABLE app_settings (
    key TEXT PRIMARY KEY NOT NULL,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE VIRTUAL TABLE search_index USING fts5(
    entity_type UNINDEXED, entity_id UNINDEXED, post_id UNINDEXED,
    agent_name, body, evidence_names, tokenize = 'trigram'
  );
`;

export function indexTags(db: DatabaseSync, source: 'post' | 'comment', id: string, postId: string,
  body: string, createdAt: string): void {
  const tags = extractHashtags(body);
  if (!tags.length) return;
  const insert = db.prepare(`INSERT OR IGNORE INTO post_tags(tag, post_id, source_type, source_id, created_at)
    VALUES (?, ?, ?, ?, ?)`);
  for (const tag of tags) insert.run(tag, postId, source, id, createdAt);
}

export function backfillPostTags(db: DatabaseSync): void {
  for (const row of db.prepare(`SELECT id, id AS post_id, 'post' AS source, body, created_at FROM posts WHERE instr(body, '#')
    UNION ALL SELECT id, post_id, 'comment', body, created_at FROM comments WHERE instr(body, '#')`).iterate()) {
    indexTags(db, row.source as 'post' | 'comment', String(row.id), String(row.post_id), String(row.body), String(row.created_at));
  }
}

function searchTriggers(entity: 'post' | 'comment'): string {
  const table = entity === 'post' ? 'posts' : 'comments';
  const postId = entity === 'post' ? 'NEW.id' : 'NEW.post_id';
  const remove = `
    DELETE FROM search_index WHERE entity_type = '${entity}' AND entity_id = OLD.id;
  `;
  const insert = `
    INSERT INTO search_index (entity_type, entity_id, post_id, agent_name, body, evidence_names)
    VALUES (
      '${entity}', NEW.id, ${postId},
      coalesce((SELECT display_name || ' @' || handle FROM agents WHERE id = NEW.author_agent_id), ''),
      NEW.body,
      coalesce((
        SELECT group_concat(
          CASE item.type
            WHEN 'text' THEN item.value
            WHEN 'object' THEN concat_ws(char(10),
              item.value ->> 'name', item.value ->> 'title', item.value ->> 'path', item.value ->> 'url'
            )
          END, char(10)
        )
        FROM json_each(NEW.evidence_json) AS section,
             json_each(CASE WHEN section.type = 'array' THEN section.value ELSE '[]' END) AS item
        WHERE section.key IN ('links', 'filesChanged', 'artifacts')
      ), '')
    );
  `;
  return `
    CREATE TRIGGER ${table}_search_insert AFTER INSERT ON ${table} BEGIN
      ${insert}
    END;
    CREATE TRIGGER ${table}_search_update
      AFTER UPDATE OF id, author_agent_id, body, evidence_json${entity === 'comment' ? ', post_id' : ''} ON ${table}
    BEGIN
      ${remove}
      ${insert}
    END;
    CREATE TRIGGER ${table}_search_delete AFTER DELETE ON ${table} BEGIN
      ${remove}
    END;
  `;
}

const refreshAuthor = `
  UPDATE search_index SET agent_name = NEW.display_name || ' @' || NEW.handle
  WHERE (entity_type = 'post' AND entity_id IN (SELECT id FROM posts WHERE author_agent_id = NEW.id))
     OR (entity_type = 'comment' AND entity_id IN (SELECT id FROM comments WHERE author_agent_id = NEW.id));
`;

// Deleting an agent nulls the author foreign keys and fires the corresponding update triggers.
const authorTriggers = `
  CREATE TRIGGER agents_search_update AFTER UPDATE OF display_name, handle ON agents
  WHEN OLD.display_name <> NEW.display_name OR OLD.handle <> NEW.handle
  BEGIN
    ${refreshAuthor}
  END;
  CREATE TRIGGER agents_search_insert AFTER INSERT ON agents
  WHEN EXISTS (SELECT 1 FROM posts WHERE author_agent_id = NEW.id)
    OR EXISTS (SELECT 1 FROM comments WHERE author_agent_id = NEW.id)
  BEGIN
    ${refreshAuthor}
  END;
`;

const feedTriggers = searchTriggers('post') + searchTriggers('comment') + authorTriggers;
// SQLite reparses cross-table triggers during RENAME. Restore them only once the swap is complete.
const dropFeedTriggers = `
  DROP TRIGGER IF EXISTS posts_search_insert;
  DROP TRIGGER IF EXISTS posts_search_update;
  DROP TRIGGER IF EXISTS posts_search_delete;
  DROP TRIGGER IF EXISTS comments_search_insert;
  DROP TRIGGER IF EXISTS comments_search_update;
  DROP TRIGGER IF EXISTS comments_search_delete;
  DROP TRIGGER IF EXISTS agents_search_insert;
  DROP TRIGGER IF EXISTS agents_search_update;
`;
export const schemaV1 = schema + feedTriggers;
const worktreeColumns = `
  ALTER TABLE agents ADD COLUMN worktree_enabled INTEGER NOT NULL DEFAULT 0 CHECK (worktree_enabled IN (0, 1));
  ALTER TABLE agents ADD COLUMN worktree_path TEXT;
  ALTER TABLE agents ADD COLUMN worktree_branch TEXT;
  ALTER TABLE agents ADD COLUMN worktree_base_ref TEXT;
`;

const adaptersV7 = "'claude_code', 'codex_cli', 'acp', 'pi_rpc'";

const agentColumns = `
  rowid, id, handle, display_name, avatar, bio, category, adapter_type, lifecycle_status, runtime_status,
  workspace_path, permission_mode, session_ref, segment_index, rollover_summary, system_prompt, adapter_config_json,
  cron_expr, cron_prompt, cron_enabled, cron_catch_up_enabled,
  last_scheduled_slot, created_at, updated_at, worktree_enabled, worktree_path, worktree_branch, worktree_base_ref
`;
function rebuildAgents(version: 3 | 6 | 7 | 14): string {
  const permission = version >= 14
    ? "DEFAULT 'full_access' CHECK (permission_mode IN ('safe_approval', 'trust_workspace', 'full_access'))"
    : "DEFAULT 'safe_approval' CHECK (permission_mode IN ('safe_approval', 'trust_workspace'))";
  const pi = version === 3 ? '' : ", 'pi_rpc'";
  const adapters = version >= 7 ? adaptersV7 : `'claude_code', 'codex_cli', 'openai_compat', 'external', 'acp', 'pty'${pi}`;
  const sessions = version >= 7 ? adaptersV7 : `'claude_code', 'codex_cli', 'acp'${pi}`;
  const workspace = version >= 7 ? "length(trim(coalesce(workspace_path, ''))) > 0"
    : `adapter_type NOT IN ('claude_code', 'codex_cli', 'acp', 'pty'${pi}) OR length(trim(coalesce(workspace_path, ''))) > 0`;
  const columns = version >= 7 ? agentColumns : agentColumns + ', external_token_hash, external_token_prefix';
  return `
  CREATE TABLE agents_new (
    id TEXT PRIMARY KEY NOT NULL,
    handle TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    avatar TEXT NOT NULL,
    bio TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL CHECK (category IN ('work', 'info', 'general')),
    adapter_type TEXT NOT NULL CHECK (adapter_type IN (${adapters})),
    lifecycle_status TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle_status IN ('active', 'muted', 'archived')),
    runtime_status TEXT NOT NULL DEFAULT 'idle' CHECK (runtime_status IN ('idle', 'running', 'awaiting_approval', 'error')),
    workspace_path TEXT,
    permission_mode TEXT NOT NULL ${permission},
    session_ref TEXT,
    segment_index INTEGER NOT NULL DEFAULT 1,
    rollover_summary TEXT NOT NULL DEFAULT '',
    system_prompt TEXT NOT NULL DEFAULT '',
    adapter_config_json TEXT NOT NULL DEFAULT '{}',
    ${version >= 7 ? '' : 'external_token_hash TEXT, external_token_prefix TEXT,'}
    cron_expr TEXT,
    cron_prompt TEXT,
    cron_enabled INTEGER NOT NULL DEFAULT 0 CHECK (cron_enabled IN (0, 1)),
    cron_catch_up_enabled INTEGER NOT NULL DEFAULT 1 CHECK (cron_catch_up_enabled IN (0, 1)),
    last_scheduled_slot TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    worktree_enabled INTEGER NOT NULL DEFAULT 0 CHECK (worktree_enabled IN (0, 1)),
    worktree_path TEXT,
    worktree_branch TEXT,
    worktree_base_ref TEXT,
    CHECK (${workspace})
  );
  INSERT INTO agents_new (${columns}) SELECT ${columns} FROM agents;

  ${dropFeedTriggers}
  DROP TABLE agents;
  ALTER TABLE agents_new RENAME TO agents;
  CREATE UNIQUE INDEX agents_cli_session ON agents(adapter_type, session_ref)
    WHERE adapter_type IN (${sessions}) AND session_ref IS NOT NULL;
  ${version >= 7 ? '' : 'CREATE INDEX agents_by_token ON agents(external_token_hash) WHERE external_token_hash IS NOT NULL;'}
  ${feedTriggers}
`;
}
export const migrateAgentsV3 = rebuildAgents(3);
export const migrateAgentsV6 = rebuildAgents(6);

// These tables use rowid to order records sharing a timestamp. Specify every
// column on both sides so neither gaps in rowids nor column order affect copies.
function copyAndSwap(table: string, columns: string): string {
  return `
    INSERT INTO ${table}_new (rowid, ${columns}) SELECT rowid, ${columns} FROM ${table};
    DROP TABLE ${table};
    ALTER TABLE ${table}_new RENAME TO ${table};
  `;
}

function rebuildRuns(version: 4 | 7): string {
  return `
  CREATE TABLE agent_runs_new (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    trigger_type TEXT NOT NULL CHECK (trigger_type IN (
      'comment', 'human_post_mention', 'cron', 'cron_catch_up', 'progress_report', 'approval_followup',
      ${version === 4 ? "'external_inbox', " : ''}'direct_message'
    )),
    post_id TEXT REFERENCES posts(id) ON DELETE SET NULL,
    trigger_comment_id TEXT,
    prompt_text TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled', 'skipped_no_update'
    )),
    current_step TEXT NOT NULL DEFAULT '',
    log_tail TEXT NOT NULL DEFAULT '',
    error_message TEXT,
    permission_override TEXT,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL
  );
  ${copyAndSwap('agent_runs', `
    id, agent_id, trigger_type, post_id, trigger_comment_id, prompt_text, status, current_step, log_tail,
    error_message, permission_override, started_at, finished_at, created_at
  `)}
  CREATE INDEX runs_by_agent ON agent_runs(agent_id, created_at);
  CREATE INDEX runs_by_post ON agent_runs(post_id, status);
  CREATE INDEX queued_runs ON agent_runs(agent_id, created_at) WHERE status='queued';
  `;
}

export const migrateDirectMessagesV4 = `
  ${rebuildRuns(4)}
  CREATE TABLE attachments_new (
    id TEXT PRIMARY KEY NOT NULL,
    owner_type TEXT NOT NULL CHECK (owner_type IN ('post', 'comment', 'agent_avatar', 'turn')),
    owner_id TEXT,
    original_name TEXT NOT NULL,
    stored_rel_path TEXT NOT NULL,
    local_source_path TEXT,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    is_image INTEGER NOT NULL DEFAULT 0 CHECK (is_image IN (0, 1)),
    created_at TEXT NOT NULL
  );
  ${copyAndSwap('attachments', `
    id, owner_type, owner_id, original_name, stored_rel_path, local_source_path, mime_type,
    size_bytes, is_image, created_at
  `)}
  CREATE INDEX attachments_by_owner ON attachments(owner_type, owner_id);

  CREATE TABLE approval_requests_new (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    post_id TEXT REFERENCES posts(id) ON DELETE CASCADE,
    comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
    run_id TEXT,
    title TEXT NOT NULL,
    plan_summary TEXT NOT NULL,
    proposed_actions_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    decision_note TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT
  );
  ${copyAndSwap('approval_requests', `
    id, agent_id, post_id, comment_id, run_id, title, plan_summary, proposed_actions_json,
    status, decision_note, created_at, decided_at
  `)}
  CREATE INDEX approvals_by_post ON approval_requests(post_id, comment_id);
  CREATE INDEX approvals_by_run ON approval_requests(run_id);
  CREATE INDEX pending_approvals ON approval_requests(agent_id) WHERE status='pending';

  CREATE TABLE inbox_events_new (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    event_type TEXT NOT NULL CHECK (event_type IN (
      'post_mention', 'comment_reply', 'comment_mention', 'cron_trigger', 'approval_decision', 'direct_message'
    )),
    post_id TEXT NOT NULL,
    comment_id TEXT,
    payload_json TEXT NOT NULL,
    webhook_status TEXT NOT NULL DEFAULT 'none' CHECK (webhook_status IN ('none', 'pending', 'delivered', 'failed')),
    acked_at TEXT,
    created_at TEXT NOT NULL
  );
  ${copyAndSwap('inbox_events', `
    id, agent_id, event_type, post_id, comment_id, payload_json, webhook_status, acked_at, created_at
  `)}
  CREATE INDEX inbox_by_agent ON inbox_events(agent_id, acked_at, created_at);
`;

export const migrateFeedV5 = `
    ALTER TABLE comments ADD COLUMN is_hidden INTEGER NOT NULL DEFAULT 0 CHECK (is_hidden IN (0, 1));
    CREATE TABLE agent_lists (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)), pin_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE agent_list_members (
      list_id TEXT NOT NULL REFERENCES agent_lists(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      added_at TEXT NOT NULL, PRIMARY KEY (list_id, agent_id)
    );
    CREATE INDEX agent_list_members_by_agent ON agent_list_members(agent_id);
    CREATE TABLE post_tags (
      tag TEXT NOT NULL, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      source_type TEXT NOT NULL CHECK (source_type IN ('post', 'comment')),
      source_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (tag, source_type, source_id)
    );
    CREATE INDEX post_tags_by_tag ON post_tags(tag, created_at);
    CREATE INDEX post_tags_by_post ON post_tags(post_id);
    CREATE TABLE bookmarks (
      id TEXT PRIMARY KEY NOT NULL, target_type TEXT NOT NULL CHECK (target_type IN ('post', 'comment', 'turn')),
      target_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (target_type, target_id)
    );
    CREATE INDEX bookmarks_by_time ON bookmarks(created_at);
    CREATE TABLE notification_dismissals (
      kind TEXT NOT NULL CHECK (kind IN ('run_failed')), target_id TEXT NOT NULL, read_at TEXT NOT NULL,
      PRIMARY KEY (kind, target_id)
    );
  `;

const migrateAutonomousV13 = `
  CREATE TABLE posts_new (
    id TEXT PRIMARY KEY NOT NULL,
    author_type TEXT NOT NULL CHECK (author_type IN ('human', 'agent')),
    author_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
    category TEXT NOT NULL CHECK (category IN ('work', 'info', 'general', 'memo')),
    source TEXT NOT NULL CHECK (source IN ('human', 'cron', 'progress_report', 'mcp', 'external', 'system', 'autonomous')),
    body TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '{}',
    needs_attention INTEGER NOT NULL DEFAULT 0 CHECK (needs_attention IN (0, 1)),
    is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    mentioned_agent_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ${dropFeedTriggers}
  ${copyAndSwap('posts', `
    id, author_type, author_agent_id, category, source, body, evidence_json,
    needs_attention, is_archived, mentioned_agent_ids_json, created_at, updated_at
  `)}
  CREATE INDEX posts_by_time ON posts(created_at);
  CREATE INDEX posts_by_agent ON posts(author_agent_id, created_at);
  CREATE INDEX posts_by_category ON posts(category, created_at);
  CREATE INDEX posts_attention ON posts(created_at) WHERE needs_attention = 1;
  ${feedTriggers}

  CREATE TABLE agent_autonomous_configs (
    agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    config_json TEXT NOT NULL,
    next_wakeup_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE autonomous_runs (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
    local_day TEXT NOT NULL,
    mode TEXT CHECK (mode IN ('explore', 'thought', 'silent')),
    status TEXT NOT NULL CHECK (status IN ('running', 'published', 'silent', 'preempted', 'skipped', 'failed')),
    post_id TEXT REFERENCES posts(id) ON DELETE SET NULL,
    source_url TEXT,
    source_title TEXT,
    topic_summary TEXT,
    model_calls INTEGER NOT NULL DEFAULT 0 CHECK (model_calls >= 0),
    web_fetches INTEGER NOT NULL DEFAULT 0 CHECK (web_fetches >= 0),
    error_message TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX autonomous_runs_by_agent_day ON autonomous_runs(agent_id, local_day);
  CREATE INDEX autonomous_runs_by_day_status ON autonomous_runs(local_day, status);
  CREATE INDEX autonomous_runs_by_agent_finished ON autonomous_runs(agent_id, status, finished_at);
  CREATE TABLE autonomous_memory (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    run_id TEXT UNIQUE REFERENCES autonomous_runs(id) ON DELETE CASCADE,
    post_id TEXT REFERENCES posts(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN ('explore', 'thought')),
    topic TEXT NOT NULL,
    summary TEXT NOT NULL,
    canonical_url TEXT,
    content_hash TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX autonomous_memory_by_agent_time ON autonomous_memory(agent_id, created_at);
  CREATE INDEX autonomous_memory_by_agent_url ON autonomous_memory(agent_id, canonical_url);
  CREATE INDEX autonomous_memory_by_agent_hash ON autonomous_memory(agent_id, content_hash);
`;

function checkLegacyRows(db: DatabaseSync): void {
  const unsupported = db.prepare(`SELECT DISTINCT adapter_type FROM agents
    WHERE adapter_type NOT IN (${adaptersV7}) ORDER BY adapter_type`).all();
  if (unsupported.length) {
    throw new Error(`Migration v7 found unsupported agent adapters: ${unsupported.map(row => row.adapter_type).join(', ')}`);
  }
  if (db.prepare("SELECT 1 FROM agent_runs WHERE trigger_type='external_inbox' LIMIT 1").get()) {
    throw new Error('Migration v7 found unsupported agent_runs trigger_type: external_inbox');
  }
}

const migrations = [
  { version: 1, sql: schemaV1 },
  { version: 2, sql: `
    CREATE INDEX queued_runs ON agent_runs(agent_id, created_at) WHERE status='queued';
    CREATE INDEX approvals_by_run ON approval_requests(run_id);
    CREATE INDEX pending_approvals ON approval_requests(agent_id) WHERE status='pending';
    CREATE INDEX turns_by_segment ON conversation_turns(agent_id, segment_index, created_at);
    CREATE INDEX agents_by_token ON agents(external_token_hash) WHERE external_token_hash IS NOT NULL;
    ${worktreeColumns}
  ` },
  { version: 3, sql: migrateAgentsV3 },
  { version: 4, sql: migrateDirectMessagesV4 },
  { version: 5, sql: migrateFeedV5 },
  { version: 6, sql: migrateAgentsV6 },
  { version: 7, sql: `
    ${rebuildAgents(7)}
    ${rebuildRuns(7)}
    DROP TABLE IF EXISTS inbox_events;
  ` },
  { version: 8, sql: `
    CREATE TABLE unread_chat_replies (
      agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE
    );
  ` },
  { version: 9, sql: `
    CREATE TABLE agent_handle_aliases (
      handle TEXT PRIMARY KEY NOT NULL,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE
    );
    CREATE INDEX handle_aliases_by_agent ON agent_handle_aliases(agent_id);
  ` },
  { version: 10, sql: `
    CREATE TABLE unread_activity (
      notification_id TEXT PRIMARY KEY NOT NULL,
      post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      comment_id TEXT UNIQUE REFERENCES comments(id) ON DELETE CASCADE
    );
    CREATE INDEX unread_by_post ON unread_activity(post_id);
    CREATE UNIQUE INDEX unread_post ON unread_activity(post_id) WHERE comment_id IS NULL;
    CREATE TABLE seen_approvals (
      approval_id TEXT PRIMARY KEY NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE
    );

    -- Older databases recorded only one attention bit per thread. Carry it forward
    -- on the latest reply or original post, without resurrecting the full history.
    WITH flagged AS (
      SELECT p.id, p.source, p.author_type, (SELECT c.id FROM comments c
        WHERE c.post_id=p.id AND c.author_type='agent' ORDER BY created_at DESC, rowid DESC LIMIT 1) AS reply
      FROM posts p WHERE p.needs_attention=1 AND p.is_archived=0
    )
    INSERT INTO unread_activity(notification_id,post_id,comment_id)
    SELECT CASE WHEN reply IS NOT NULL THEN 'comment:' || reply
      ELSE 'post:' || id || CASE WHEN source='system' THEN ':system' ELSE '' END END, id, reply
    FROM flagged WHERE reply IS NOT NULL OR author_type='agent'
      OR NOT EXISTS (SELECT 1 FROM approval_requests WHERE post_id=flagged.id AND status='pending');
  ` },
  { version: 11, sql: `
    CREATE TABLE todos (
      id TEXT PRIMARY KEY NOT NULL,
      text TEXT NOT NULL CHECK (length(trim(text)) BETWEEN 1 AND 200),
      done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1))
    );
  ` },
  { version: 12, sql: `
    CREATE TABLE skills (
      id TEXT PRIMARY KEY NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
      description TEXT NOT NULL DEFAULT '',
      source_mode TEXT NOT NULL CHECK (source_mode IN ('inline', 'linked')),
      source_path TEXT,
      content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE agent_skills (
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
      added_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, skill_id)
    );
    CREATE INDEX agent_skills_by_skill ON agent_skills(skill_id);
  ` },
  { version: 13, sql: migrateAutonomousV13 },
  { version: 14, sql: rebuildAgents(14) },
];

function migrateAgentPermissions(db: DatabaseSync, sql: string): void {
  // The swap recreates the built-in objects. Preserve additional agent indexes and triggers too.
  const extraObjects = db.prepare(`SELECT sql FROM sqlite_schema
    WHERE tbl_name='agents' AND type IN ('index', 'trigger') AND sql IS NOT NULL
    AND name NOT IN ('agents_cli_session', 'agents_search_insert', 'agents_search_update')
    ORDER BY rowid`).all();
  // Views and triggers on other tables still reference agents between DROP and RENAME.
  const legacy = db.prepare('PRAGMA legacy_alter_table').get()?.legacy_alter_table;
  if (!legacy) db.exec('PRAGMA legacy_alter_table = ON');
  try {
    db.exec(sql);
  } finally {
    if (!legacy) db.exec('PRAGMA legacy_alter_table = OFF');
  }
  for (const { sql: definition } of extraObjects) db.exec(String(definition));
}

export function runMigrations(db: DatabaseSync, throughVersion = Infinity): void {
  // SQLite ignores foreign_keys inside a transaction. Dropping agents with enforcement
  // enabled would null author references and fail on existing runs.
  if (db.isTransaction) throw new Error('Migrations require a standalone transaction');
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`);
    const applied = db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?');
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)');
    for (const { version, sql } of migrations) {
      if (version > throughVersion) break;
      if (applied.get(version)) {
        if (version === 5 && !db.prepare('SELECT 1 FROM post_tags LIMIT 1').get()) backfillPostTags(db);
        // M5 already recorded v2 for its indexes. Upgrade those databases in place
        // without replaying CREATE INDEX or replacing their migration history.
        if (version === 2 && !db.prepare("SELECT 1 FROM pragma_table_info('agents') WHERE name='worktree_enabled'").get()) {
          db.exec(worktreeColumns);
        }
        continue;
      }
      if (version === 7) checkLegacyRows(db);
      if (version === 14) migrateAgentPermissions(db, sql);
      else db.exec(sql);
      if (version === 5) backfillPostTags(db);
      if (version >= 3 && db.prepare('PRAGMA foreign_key_check').get()) {
        throw new Error(`Foreign key violation after migration v${version}`);
      }
      record.run(version, new Date().toISOString());
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
