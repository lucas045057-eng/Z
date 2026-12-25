import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BookmarkItem, BookmarkTargetType, CreateBookmarkInput, Post } from '@z/shared';
import { transaction } from '../db/database.js';
import { HttpError } from '../utils/errors.js';
import { type AgentService, turnsFromRows } from './agentService.js';
import { hydrate, postColumns } from './feedReader.js';
import type { SseHub } from './sseHub.js';

export class BookmarkService {
  constructor(private readonly db: DatabaseSync, private readonly agents: AgentService, private readonly sse: SseHub) {}

  list(type: BookmarkTargetType | 'all' = 'all', targetId?: string): BookmarkItem[] {
    const rows = this.db.prepare(`SELECT b.*, CASE WHEN b.target_type='post' THEN b.target_id ELSE c.post_id END AS post_id
      FROM bookmarks b LEFT JOIN comments c ON b.target_type='comment' AND c.id=b.target_id
      WHERE (?='all' OR b.target_type=?) AND (? IS NULL OR b.target_id=?)
      ORDER BY b.created_at DESC, b.rowid DESC`).all(type, type, targetId ?? null, targetId ?? null);
    if (!rows.length) return [];
    const postIds = [...new Set(rows.map(row => row.post_id).filter(Boolean))];
    const posts = new Map<string, Post>();
    for (let offset = 0; offset < postIds.length; offset += 100) {
      const batch = this.db.prepare(`SELECT ${postColumns} FROM posts WHERE is_archived=0
        AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(postIds.slice(offset, offset + 100)));
      for (const post of hydrate(this.db, this.agents, batch)) posts.set(post.id, post);
    }
    const turnIds = rows.filter(row => row.target_type === 'turn').map(row => row.target_id);
    const turnRows = this.db.prepare('SELECT * FROM conversation_turns WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(turnIds));
    const turns = new Map(turnsFromRows(this.db, turnRows).map(turn => [turn.id, turn]));
    const authors = new Map((turns.size ? this.agents.list() : []).map(agent => [agent.id, agent]));
    const items: BookmarkItem[] = [];
    for (const row of rows) {
      const base = { id: String(row.id), createdAt: String(row.created_at), targetId: String(row.target_id) };
      const post = posts.get(String(row.post_id));
      if (row.target_type === 'turn') {
        const turn = turns.get(base.targetId);
        const agent = turn && authors.get(turn.agentId);
        if (turn && agent) items.push({ ...base, targetType: 'turn', turn, agent });
      } else if (post && row.target_type === 'post') {
        items.push({ ...base, targetType: 'post', post });
      } else if (post) {
        const comment = post.comments.find(item => item.id === base.targetId);
        if (comment) items.push({ ...base, targetType: 'comment', comment, postId: post.id,
          postBodyExcerpt: [...post.body].slice(0, 140).join('') });
      }
    }
    return items;
  }

  create(input: CreateBookmarkInput) {
    const item = transaction(this.db, () => {
      this.db.prepare('INSERT OR IGNORE INTO bookmarks(id,target_type,target_id,created_at) VALUES (?,?,?,?)')
        .run(randomUUID(), input.targetType, input.targetId, new Date().toISOString());
      const target = this.list(input.targetType, input.targetId)[0];
      if (!target) throw new HttpError(404, '书签目标不存在');
      return target;
    });
    this.sse.broadcast({ type: 'bookmark.updated', data: { ...input, bookmarked: true } });
    return item;
  }

  delete(input: CreateBookmarkInput) {
    this.db.prepare('DELETE FROM bookmarks WHERE target_type=? AND target_id=?').run(input.targetType, input.targetId);
    this.sse.broadcast({ type: 'bookmark.updated', data: { ...input, bookmarked: false } });
    return { ok: true };
  }
}
