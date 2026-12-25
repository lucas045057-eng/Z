import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDatabase, transaction } from '../src/db/database.js';
import { SearchService } from '../src/services/searchService.js';

let db: DatabaseSync;
let search: SearchService;

beforeEach(() => {
  db = openDatabase(':memory:');
  search = new SearchService(db);
  db.exec(`
    INSERT INTO agents (id, handle, display_name, avatar, category, adapter_type, workspace_path, created_at, updated_at)
      VALUES ('a', 'reporter', '晨间编辑', '🌱', 'info', 'codex_cli', '/work', '2026-01-01', '2026-01-01');
    INSERT INTO posts (id, author_type, author_agent_id, category, source, body, created_at, updated_at)
      VALUES ('p', 'agent', 'a', 'info', 'progress_report', '今日技术日报 AI 🌱春', '2026-01-01', '2026-01-01'),
             ('memo', 'human', NULL, 'memo', 'human', '仅自己可见', '2026-01-01', '2026-01-01');
    INSERT INTO comments (id, post_id, author_type, author_agent_id, body, created_at)
      VALUES ('c', 'p', 'agent', 'a', 'Debugging foo"bar* at 90% foo_bar', '2026-01-01');
  `);
});

afterEach(() => db.close());

function matches(query: string) {
  return search.search(query).map(result => result.entityId).sort();
}

it('finds exact trigram substrings in Chinese posts and English comments with their parent IDs', () => {
  expect(matches('  日技术日  ')).toEqual(['p']);
  expect(search.search('bug')).toEqual([{
    entityId: 'c',
    entityType: 'comment',
    postId: 'p',
    agentName: '晨间编辑 @reporter',
    body: 'Debugging foo"bar* at 90% foo_bar',
    evidenceNames: '',
  }]);
  expect(search.search('仅自己')).toMatchObject([{ entityType: 'post', postId: 'memo', agentName: '' }]);
  expect(matches('  ')).toEqual([]);
});

it('quotes FTS operators, wildcards and embedded double quotes as literal text', () => {
  expect(matches('foo"bar*')).toEqual(['c']);
  expect(matches('foo"bar**')).toEqual([]);
  expect(matches('bug OR 技术日报')).toEqual([]);
  expect(matches('" OR *')).toEqual([]);
  expect(matches('bug\0"')).toEqual([]);
});

it('treats one or two Unicode characters as literal LIKE substrings', () => {
  expect(matches(' 日报 ')).toEqual(['p']);
  expect(matches('ai')).toEqual(['p']);
  expect(matches('🌱春')).toEqual(['p']);
  expect(matches('🌱')).toEqual(['p']);
  expect(matches('90')).toEqual(['c']);
  expect(matches('%')).toEqual(['c']);
  expect(matches('_')).toEqual(['c']);
  expect(matches('\\')).toEqual([]);
  expect(matches('!')).toEqual([]);
});

it('indexes string and named evidence entries and replaces stale evidence on edits', () => {
  db.prepare('UPDATE posts SET evidence_json = ? WHERE id = ?').run(JSON.stringify({
    links: [{ title: '接口文档', url: 'https://example.org/reference.pdf' }, 'https://example.org/notes.txt'],
    filesChanged: [{ path: 'src/schema.ts' }, 'weekly.csv'],
    artifacts: [{ name: '趋势图.png', path: 'out/trends.png' }, 'report.pdf'],
    logs: ['unindexed trace'],
  }), 'p');
  for (const query of ['接口文档', 'reference.pdf', 'notes.txt', 'schema.ts', 'weekly', '趋势', 'trends.png', 'report.pdf']) {
    expect(matches(query)).toEqual(['p']);
  }
  expect(matches('unindexed')).toEqual([]);
  db.exec("UPDATE posts SET evidence_json = '{}', body = '改版后' WHERE id = 'p'");
  expect(matches('report.pdf')).toEqual([]);
  expect(matches('日报')).toEqual([]);
  expect(matches('改版后')).toEqual(['p']);
  db.prepare("UPDATE comments SET evidence_json = ?, body = '已复核' WHERE id = 'c'")
    .run(JSON.stringify({ artifacts: [{ name: 'checks.csv' }] }));
  expect(matches('checks.csv')).toEqual(['c']);
  expect(matches('已复核')).toEqual(['c']);
  expect(matches('bug')).toEqual([]);
});

it('refreshes the display name and handle on both kinds of authored content', () => {
  expect(matches('晨间编辑')).toEqual(['c', 'p']);
  expect(matches('reporter')).toEqual(['c', 'p']);
  db.exec("UPDATE agents SET display_name = '夜间编辑', handle = 'night' WHERE id = 'a'");
  expect(matches('晨间')).toEqual([]);
  expect(matches('reporter')).toEqual([]);
  expect(matches('夜间')).toEqual(['c', 'p']);
  expect(matches('@night')).toEqual(['c', 'p']);
  expect(search.search('night', 1)).toHaveLength(1);
});

it('keeps posts and comments searchable without a stale author after agent deletion', () => {
  db.exec("DELETE FROM agents WHERE id = 'a'");
  expect(matches('reporter')).toEqual([]);
  expect(matches('晨间')).toEqual([]);
  expect(search.search('日报')).toMatchObject([{ entityId: 'p', agentName: '' }]);
  expect(search.search('bug')).toMatchObject([{ entityId: 'c', agentName: '' }]);
});

it('picks up the author when a deferred foreign key is populated after the post', () => {
  transaction(db, () => {
    db.exec(`
      PRAGMA defer_foreign_keys = ON;
      UPDATE posts SET author_agent_id = 'b' WHERE id = 'p';
      INSERT INTO agents (id, handle, display_name, avatar, category, adapter_type, workspace_path, created_at, updated_at)
        VALUES ('b', 'author', '新作者', '🌳', 'work', 'codex_cli', '/work', '2026-01-02', '2026-01-02');
    `);
  });
  expect(matches('新作者')).toEqual(['p']);
  expect(matches('reporter')).toEqual(['c']);
});

it('removes deleted comments, posts and cascading replies without deleting unrelated results', () => {
  db.exec("DELETE FROM comments WHERE id = 'c'");
  expect(matches('bug')).toEqual([]);
  db.exec(`
    INSERT INTO comments (id, post_id, author_type, body, created_at)
      VALUES ('p', 'p', 'human', 'nested reply', '2026-01-02');
  `);
  expect(matches('日报')).toEqual(['p']);
  expect(matches('nested')).toEqual(['p']);
  db.exec("DELETE FROM posts WHERE id = 'p'");
  expect(matches('日报')).toEqual([]);
  expect(matches('nested')).toEqual([]);
  expect(matches('自己')).toEqual(['memo']);
});

it('keeps only the current body after an INSERT OR REPLACE', () => {
  db.exec(`
    INSERT OR REPLACE INTO comments (id, post_id, author_type, body, created_at)
      VALUES ('c', 'p', 'human', 'replacement comment', '2026-01-03');
  `);
  expect(matches('bug')).toEqual([]);
  expect(matches('replacement')).toEqual(['c']);
  expect(matches('reporter')).toEqual(['p']);
});

it('rolls the index back with changes to the original rows', () => {
  expect(() => transaction(db, () => {
    db.exec("DELETE FROM posts WHERE id = 'p'");
    expect(matches('bug')).toEqual([]);
    throw new Error('cancel');
  })).toThrow('cancel');
  expect(matches('bug')).toEqual(['c']);
  expect(matches('技术日报')).toEqual(['p']);
});
