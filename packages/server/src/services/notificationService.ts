import type { DatabaseSync } from 'node:sqlite';
import type { NotificationItem, NotificationsResponse, NotificationTab } from '@z/shared';
import { transaction } from '../db/database.js';
import { HttpError } from '../utils/errors.js';
import { type AgentService, runFromRow } from './agentService.js';
import { approvalColumns, approvalFromRow } from './feedReader.js';
import { isDirectMessageRun } from './runQueue.js';
import type { SseHub } from './sseHub.js';

const dismissed = `EXISTS (SELECT 1 FROM notification_dismissals d WHERE d.kind='run_failed' AND d.target_id=r.id)`;

export function postNotificationId(id: string, source: string) {
  return 'post:' + id + (source === 'system' ? ':system' : '');
}

const unseenApprovals = `SELECT post_id FROM approval_requests a
  WHERE status='pending' AND NOT EXISTS (SELECT 1 FROM seen_approvals WHERE approval_id=a.id)`;

export function clearSeenThreads(db: DatabaseSync, postIds: string[]) {
  if (!postIds.length) return false;
  return Boolean(db.prepare(`UPDATE posts SET needs_attention=0 WHERE needs_attention=1
    AND id IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM unread_activity WHERE post_id=posts.id)
    AND NOT EXISTS (${unseenApprovals} AND a.post_id=posts.id)`).run(JSON.stringify(postIds)).changes);
}

function counts(db: DatabaseSync) {
  const row = db.prepare(`WITH unseen AS (${unseenApprovals})
    SELECT (SELECT count(*) FROM approval_requests WHERE status='pending') AS approvals,
      (SELECT count(*) FROM unseen) AS unreadApprovals,
      (SELECT count(*) FROM agent_runs r WHERE status='failed' AND NOT ${dismissed}) AS failures,
      (SELECT count(*) FROM posts p WHERE p.is_archived=0 AND p.needs_attention=1
        AND NOT EXISTS (SELECT 1 FROM unseen WHERE post_id=p.id)) AS uncoveredThreads`).get()!;
  const pendingApprovalCount = Number(row.approvals);
  return { pendingApprovalCount, unreadCount: Number(row.unreadApprovals) + Number(row.failures) + Number(row.uncoveredThreads) };
}

export function broadcastNotifications(db: DatabaseSync, sse: SseHub) {
  sse.broadcast({ type: 'notifications.updated', data: counts(db) });
}

export class NotificationService {
  constructor(private readonly db: DatabaseSync, private readonly agents: AgentService, private readonly sse: SseHub) {}

  list(tab: NotificationTab): NotificationsResponse {
    const items: NotificationItem[] = [];
    const authors = new Map(this.agents.list().map(agent => [agent.id, agent]));
    if (tab !== 'mentions') {
      for (const row of this.db.prepare(`SELECT ${approvalColumns} FROM approval_requests ORDER BY rowid DESC`).all()) {
        const approval = approvalFromRow(row);
        const { postId, commentId, agentId, createdAt } = approval;
        const href = postId ? '/posts/' + postId + (commentId ? '#comment-' + commentId : '') : '/chat/' + agentId;
        items.push({ id: 'approval:' + approval.id, kind: 'approval', approval, createdAt, href,
          read: !approval.unreadKey, agent: authors.get(agentId) ?? null });
      }
    }
    if (tab !== 'approvals') {
      for (const row of this.db.prepare(`SELECT r.*, ${dismissed} AS dismissed FROM agent_runs r
        WHERE status='failed' ORDER BY r.rowid DESC`).all()) {
        const run = runFromRow(row);
        const href = run.postId ? '/posts/' + run.postId : (isDirectMessageRun(run) ? '/chat/' : '/agents/') + run.agentId;
        items.push({ id: 'run_failed:' + run.id, kind: 'run_failed', run, createdAt: run.finishedAt ?? run.createdAt,
          read: Boolean(row.dismissed), href, agent: authors.get(run.agentId) ?? null });
      }
      const activity = this.db.prepare(`SELECT p.id AS post_id, NULL AS comment_id, p.author_agent_id, p.body, p.created_at,
          p.source, u.notification_id
        FROM posts p LEFT JOIN unread_activity u ON u.post_id=p.id AND u.comment_id IS NULL
        WHERE (p.author_type='agent' OR u.notification_id IS NOT NULL) AND p.is_archived=0 AND p.source<>'autonomous'
        UNION ALL SELECT p.id, c.id, c.author_agent_id, c.body, c.created_at, NULL, u.notification_id
        FROM comments c JOIN posts p ON p.id=c.post_id LEFT JOIN unread_activity u ON u.comment_id=c.id
        WHERE c.author_type='agent' AND p.is_archived=0`).all();
      for (const row of activity) {
        const postId = String(row.post_id);
        const base = { postId, body: String(row.body), createdAt: String(row.created_at), read: !row.notification_id,
          agent: authors.get(String(row.author_agent_id)) ?? null };
        const href = '/posts/' + postId;
        if (row.comment_id) {
          const commentId = String(row.comment_id);
          items.push({ ...base, id: 'comment:' + commentId, kind: 'comment', commentId, href: href + '#comment-' + commentId });
        } else {
          items.push({ ...base, id: postNotificationId(postId, String(row.source)), kind: 'post', href });
        }
      }
    }
    items.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
    return { items, ...counts(this.db) };
  }

  seen(ids: string[]) {
    const seenIds = [...new Set(ids)];
    const targets = (prefix: string) => JSON.stringify(seenIds.filter(id => id.startsWith(prefix)).map(id => id.slice(prefix.length)));
    const { changed, attentionChanged } = transaction(this.db, () => {
      const activity = this.db.prepare(`DELETE FROM unread_activity WHERE notification_id IN
        (SELECT value FROM json_each(?)) RETURNING post_id`).all(JSON.stringify(seenIds));
      const approvals = this.db.prepare(`INSERT OR IGNORE INTO seen_approvals(approval_id)
        SELECT id FROM approval_requests WHERE status='pending' AND id IN (SELECT value FROM json_each(?))
        RETURNING approval_id`).all(targets('approval:'));
      const failures = this.db.prepare(`INSERT OR IGNORE INTO notification_dismissals(kind,target_id,read_at)
        SELECT 'run_failed',id,? FROM agent_runs WHERE status='failed' AND id IN (SELECT value FROM json_each(?))`)
        .run(new Date().toISOString(), targets('run_failed:'));
      const postIds = activity.map(row => String(row.post_id));
      if (approvals.length) {
        const rows = this.db.prepare(`SELECT post_id FROM approval_requests WHERE post_id IS NOT NULL
          AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(approvals.map(row => row.approval_id)));
        postIds.push(...rows.map(row => String(row.post_id)));
      }
      return { changed: Boolean(activity.length || approvals.length || failures.changes),
        attentionChanged: clearSeenThreads(this.db, postIds) };
    });
    const data = { ...counts(this.db), seenIds };
    if (attentionChanged) {
      const row = this.db.prepare('SELECT count(*) AS total FROM posts WHERE needs_attention=1 AND is_archived=0').get()!;
      this.sse.broadcast({ type: 'attention.count', data: { count: Number(row.total) } });
    }
    if (changed) this.sse.broadcast({ type: 'notifications.updated', data });
    return data;
  }

  readAll() {
    transaction(this.db, () => {
      const now = new Date().toISOString();
      this.db.prepare('DELETE FROM unread_activity WHERE post_id IN (SELECT id FROM posts WHERE is_archived=0)').run();
      this.db.prepare('UPDATE posts SET needs_attention=0, updated_at=? WHERE is_archived=0 AND needs_attention=1').run(now);
      this.db.prepare(`INSERT OR IGNORE INTO notification_dismissals(kind,target_id,read_at)
        SELECT 'run_failed', id, ? FROM agent_runs WHERE status='failed'`).run(now);
    });
    broadcastNotifications(this.db, this.sse);
    this.sse.broadcast({ type: 'attention.count', data: { count: 0 } });
    return { ok: true };
  }

  readRun(id: string) {
    const run = this.db.prepare('SELECT status FROM agent_runs WHERE id=?').get(id);
    if (!run) throw new HttpError(404, '任务不存在');
    if (run.status !== 'failed') throw new HttpError(400, '只能标记失败任务为已读');
    this.db.prepare("INSERT OR IGNORE INTO notification_dismissals(kind,target_id,read_at) VALUES ('run_failed',?,?)")
      .run(id, new Date().toISOString());
    broadcastNotifications(this.db, this.sse);
    return { ok: true };
  }
}
