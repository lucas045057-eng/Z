import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Agent, ApprovalRequest, Comment, FeedTab, Post, PostCategory } from '@z/shared';
import { normalizeHashtag } from '@z/shared';
import { HttpError } from '../utils/errors.js';
import { type AgentService, runFromRow } from './agentService.js';
import { attachmentFromRow } from './uploadService.js';

type Row = Record<string, unknown>;
export interface FeedQuery {
  tab?: FeedTab;
  listId?: string;
  tag?: string;
  agentId?: string;
  authorType?: Post['authorType'];
  category?: PostCategory;
  hasMedia?: boolean | 'true' | 'false';
  cursor?: string;
  limit?: number;
}

function decodeCursor(cursor: string): [string, number] {
  const invalid = new HttpError(400, '无效的动态分页游标');
  if (cursor.length > 512) throw invalid;
  const bytes = Buffer.from(cursor, 'base64url');
  if (bytes.toString('base64url') !== cursor) throw invalid;
  let values: unknown;
  try {
    values = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw invalid;
  }
  if (!Array.isArray(values) || values.length !== 2 || typeof values[0] !== 'string'
    || !Number.isFinite(Date.parse(values[0])) || !Number.isSafeInteger(values[1]) || values[1] < 1) {
    throw invalid;
  }
  return [values[0], values[1]];
}

export const approvalColumns = `approval_requests.*, EXISTS (SELECT 1 FROM seen_approvals
  WHERE approval_id=approval_requests.id) AS seen`;

export function approvalFromRow(row: Row): ApprovalRequest {
  return {
    id: String(row.id),
    ...(row.status === 'pending' && !row.seen && { unreadKey: 'approval:' + row.id }),
    agentId: String(row.agent_id),
    postId: row.post_id as string | null,
    commentId: row.comment_id as string | null,
    runId: row.run_id as string | null,
    title: String(row.title),
    planSummary: String(row.plan_summary),
    proposedActions: JSON.parse(String(row.proposed_actions_json)),
    status: row.status as ApprovalRequest['status'],
    decisionNote: row.decision_note as string | null,
    createdAt: String(row.created_at),
    decidedAt: row.decided_at as string | null,
  };
}

function messageFromRow(row: Row, authors?: ReadonlyMap<string, Agent>) {
  const authorAgentId = row.author_agent_id as string | null;
  return {
    id: String(row.id),
    ...(row.unread_key != null && { unreadKey: String(row.unread_key) }),
    authorType: row.author_type as Post['authorType'],
    authorAgentId,
    isBookmarked: Boolean(row.bookmarked),
    authorAgent: authorAgentId ? authors?.get(authorAgentId) ?? null : null,
    body: String(row.body),
    evidence: JSON.parse(String(row.evidence_json)),
    mentionedAgentIds: JSON.parse(String(row.mentioned_agent_ids_json)),
    createdAt: String(row.created_at),
    attachments: [],
    approvalRequests: [],
  };
}

export function commentFromRow(row: Row, authors?: ReadonlyMap<string, Agent>): Comment {
  return {
    ...messageFromRow(row, authors),
    postId: String(row.post_id),
    isHidden: Boolean(row.is_hidden),
    parentCommentId: row.parent_comment_id as string | null,
    runId: row.run_id as string | null,
  };
}

export const postColumns = `posts.*, EXISTS (SELECT 1 FROM bookmarks
  WHERE target_type='post' AND target_id=posts.id) AS bookmarked,
  (SELECT notification_id FROM unread_activity WHERE post_id=posts.id AND comment_id IS NULL) AS unread_key`;

export function hydrate(db: DatabaseSync, agents: AgentService, rows: Row[]): Post[] {
  if (rows.length === 0) return [];
  const authors = new Map(agents.list().map(agent => [agent.id, agent]));
  const posts = new Map<string, Post>();
  const comments = new Map<string, Comment>();
  for (const row of rows) {
    const post: Post = {
      ...messageFromRow(row, authors),
      category: row.category as Post['category'],
      source: row.source as Post['source'],
      needsAttention: Boolean(row.needs_attention),
      isArchived: Boolean(row.is_archived),
      updatedAt: String(row.updated_at),
      comments: [],
      activeRuns: [],
    };
    posts.set(post.id, post);
  }
  const ids = [...posts.keys()];
  const placeholders = ids.map(() => '?').join(',');
  const byPost = `post_id IN (${placeholders})`;
  const oldestFirst = 'ORDER BY created_at, rowid';
  for (const row of db.prepare(`SELECT *, (SELECT notification_id FROM unread_activity
    WHERE comment_id=comments.id) AS unread_key, EXISTS (SELECT 1 FROM bookmarks
    WHERE target_type='comment' AND target_id=comments.id) AS bookmarked FROM comments WHERE ${byPost} ${oldestFirst}`).all(...ids)) {
    const comment = commentFromRow(row, authors);
    comments.set(comment.id, comment);
    posts.get(comment.postId)!.comments.push(comment);
  }
  const attachments = db.prepare(`SELECT * FROM attachments
    WHERE (owner_type = 'post' AND owner_id IN (${placeholders}))
       OR (owner_type = 'comment' AND owner_id IN (SELECT id FROM comments WHERE ${byPost}))
    ${oldestFirst}`).all(...ids, ...ids);
  for (const row of attachments) {
    const owners = row.owner_type === 'post' ? posts : comments;
    owners.get(String(row.owner_id))!.attachments.push(attachmentFromRow(row));
  }
  for (const row of db.prepare(`SELECT ${approvalColumns} FROM approval_requests WHERE ${byPost} ${oldestFirst}`).all(...ids)) {
    const approval = approvalFromRow(row);
    if (!approval.postId) continue;
    const owner = approval.commentId ? comments.get(approval.commentId) : posts.get(approval.postId);
    owner?.approvalRequests.push(approval);
  }
  const runs = db.prepare(`SELECT * FROM agent_runs WHERE ${byPost}
    AND status IN ('queued', 'running', 'awaiting_approval') ${oldestFirst}`).all(...ids);
  for (const row of runs) {
    posts.get(String(row.post_id))!.activeRuns.push(runFromRow(row));
  }
  return [...posts.values()];
}

export function readPost(db: DatabaseSync, agents: AgentService, id: string): Post {
  const row = db.prepare(`SELECT ${postColumns} FROM posts WHERE id = ?`).get(id);
  if (!row) throw new HttpError(404, '动态不存在');
  return hydrate(db, agents, [row])[0]!;
}

export function readPage(db: DatabaseSync, agents: AgentService, query: FeedQuery) {
  const { tab = 'all', agentId, cursor, limit = 20 } = query;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, '每页需包含 1 到 100 条动态');
  const where = ['is_archived = 0'];
  const params: SQLInputValue[] = [];
  if (query.listId !== undefined) {
    if (!db.prepare('SELECT 1 FROM agent_lists WHERE id=?').get(query.listId)) throw new HttpError(404, '列表不存在');
    const members = 'SELECT agent_id FROM agent_list_members WHERE list_id=?';
    where.push(`(author_agent_id IN (${members}) OR EXISTS (
      SELECT 1 FROM json_each(posts.mentioned_agent_ids_json) WHERE value IN (${members})))`);
    params.push(query.listId, query.listId);
  }
  if (query.tag !== undefined) {
    const tag = normalizeHashtag(query.tag);
    if (!tag) throw new HttpError(400, '无效的话题标签');
    where.push('EXISTS (SELECT 1 FROM post_tags WHERE post_id=posts.id AND tag=?)');
    params.push(tag);
  }
  if (tab === 'agents') {
    where.push("author_type='agent'");
  } else if (tab !== 'all') {
    throw new HttpError(400, '无效的动态筛选条件');
  }
  if (agentId) {
    where.push('author_agent_id = ?');
    params.push(agentId);
  }
  if (query.authorType) {
    where.push('author_type = ?');
    params.push(query.authorType);
  }
  if (query.category) {
    where.push('category = ?');
    params.push(query.category);
  }
  if (query.hasMedia !== undefined) {
    const hasImage = `EXISTS (SELECT 1 FROM attachments
      WHERE owner_type = 'post' AND owner_id = posts.id AND is_image = 1)`;
    where.push(query.hasMedia === true || query.hasMedia === 'true' ? hasImage : 'NOT ' + hasImage);
  }
  if (cursor) {
    where.push('(created_at, rowid) < (?, ?)');
    params.push(...decodeCursor(cursor));
  }
  const rows = db.prepare(`SELECT rowid AS seq, ${postColumns} FROM posts WHERE ${where.join(' AND ')}
    ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, limit + 1);
  let nextCursor: string | null = null;
  if (rows.length > limit) {
    rows.pop();
    const last = rows[limit - 1]!;
    nextCursor = Buffer.from(JSON.stringify([last.created_at, last.seq])).toString('base64url');
  }
  return { items: hydrate(db, agents, rows), nextCursor };
}
