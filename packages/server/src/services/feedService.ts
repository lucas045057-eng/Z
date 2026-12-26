import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  CreateCommentInputSchema, CreatePostInputSchema, extractMentions, indexAgentHandles,
  type Agent, type AgentRun, type Comment, type CreateCommentInput, type CreatePostInput, type Post,
} from '@z/shared';
import { indexTags } from '../db/migrations.js';
import { broadcastNotifications, clearSeenThreads, postNotificationId } from './notificationService.js';
import { transaction } from '../db/database.js';
import { HttpError } from '../utils/errors.js';
import type { AgentService } from './agentService.js';
import { insertQueuedRun } from './runQueue.js';
import { type FeedQuery, readPage, readPost } from './feedReader.js';
import type { SseHub } from './sseHub.js';
import { linkAttachments } from './uploadService.js';

export type DispatchEvent = { type: 'run'; run: AgentRun };
export type DispatchHook = (dispatch: DispatchEvent) => void | Promise<void>;

export function notifyDispatch(run: AgentRun, hook?: DispatchHook) {
  try {
    const pending = hook?.({ type: 'run', run });
    if (pending) void pending.catch(() => {});
  } catch {}
}

type AgentPostInput = CreatePostInput & { source?: 'cron' | 'progress_report' | 'mcp' | 'system' | 'autonomous' };
type AgentCommentInput = CreateCommentInput & { runId?: string | null };
type Recipients = { mentionedAgentIds: string[]; targets: Agent[] };

export class FeedService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly agents: AgentService,
    private readonly sse: SseHub,
    private readonly dispatchHook?: DispatchHook,
  ) {}

  list(query: FeedQuery = {}) {
    return readPage(this.db, this.agents, query);
  }

  getPost(id: string): Post {
    return readPost(this.db, this.agents, id);
  }

  createHumanPost(input: CreatePostInput): Post {
    return this.writePost(null, CreatePostInputSchema.parse(input), 'human');
  }

  createAgentPost(agentId: string, { source, ...input }: AgentPostInput, reservedId?: string): Post {
    const agent = this.agents.get(agentId);
    return this.writePost(agent, CreatePostInputSchema.parse(input), source ?? 'progress_report', reservedId);
  }

  insertAutonomousPostInTx(agentId: string, input: CreatePostInput, id?: string): Post {
    if (!this.db.isTransaction) throw new Error('Autonomous posts require an active transaction');
    return this.insertPost(this.agents.get(agentId), CreatePostInputSchema.parse(input), 'autonomous', id).post;
  }

  broadcastAutonomousPost(post: Post): void {
    this.sse.broadcast({ type: 'post.created', data: post });
  }

  finishScheduledApproval(agentId: string, postId: string, update?: CreatePostInput) {
    const agent = this.agents.get(agentId);
    const post = this.commit(() => {
      const now = new Date().toISOString();
      if (update) {
        const input = CreatePostInputSchema.parse(update);
        const category = input.category && input.category !== 'memo' ? input.category : agent.category;
        const attention = agent.lifecycleStatus === 'active' && input.needsAttention !== false;
        const result = this.db.prepare(`UPDATE posts SET source='cron', body=?, category=?, evidence_json=?,
          needs_attention=(? OR EXISTS (SELECT 1 FROM unread_activity WHERE post_id=posts.id AND comment_id IS NOT NULL)), updated_at=?
          WHERE id=? AND author_agent_id=? AND source='system'`).run(input.body, category, JSON.stringify(input.evidence ?? {}),
          Number(attention), now, postId, agentId);
        if (result.changes) {
          this.db.prepare('DELETE FROM unread_activity WHERE post_id=? AND comment_id IS NULL').run(postId);
          if (attention) this.markPostUnread(postId, 'cron');
          this.db.prepare("DELETE FROM post_tags WHERE post_id=? AND source_type='post'").run(postId);
          indexTags(this.db, 'post', postId, postId, input.body, now);
        }
      } else {
        const result = this.db.prepare(`UPDATE posts SET is_archived=1, needs_attention=0, updated_at=?
          WHERE id=? AND author_agent_id=? AND source='system' AND NOT EXISTS (SELECT 1 FROM comments WHERE post_id=posts.id)`)
          .run(now, postId, agentId);
        if (result.changes) this.db.prepare('DELETE FROM unread_activity WHERE post_id=?').run(postId);
      }
      return this.getPost(postId);
    });
    this.sse.broadcast({ type: 'post.updated', data: post });
    this.broadcastAttention();
  }

  createHumanComment(postId: string, input: CreateCommentInput): Comment {
    return this.writeComment(null, postId, CreateCommentInputSchema.parse(input), null);
  }

  createAgentComment(agentId: string, postId: string, { runId, ...input }: AgentCommentInput): Comment {
    return this.writeComment(this.agents.get(agentId), postId, CreateCommentInputSchema.parse(input), runId ?? null);
  }

  setCommentHidden(id: string, isHidden: boolean): Comment {
    const comment = this.commit(() => {
      const row = this.db.prepare('SELECT post_id, author_type FROM comments WHERE id=?').get(id);
      if (!row) throw new HttpError(404, '评论不存在');
      if (row.author_type !== 'agent') throw new HttpError(400, '只能隐藏 Agent 的回复');
      this.db.prepare('UPDATE comments SET is_hidden=? WHERE id=?').run(Number(isHidden), id);
      return this.getPost(String(row.post_id)).comments.find(item => item.id === id)!;
    });
    this.sse.broadcast({ type: 'comment.updated', data: comment });
    return comment;
  }

  trending(limit: number) {
    return this.db.prepare(`SELECT tag, count(DISTINCT post_id) AS count, max(t.created_at) AS lastUsedAt
      FROM post_tags t JOIN posts p ON p.id=t.post_id WHERE p.is_archived=0
      GROUP BY tag ORDER BY count DESC, lastUsedAt DESC, tag LIMIT ?`).all(limit);
  }

  getAttentionCount(): number {
    const row = this.db.prepare('SELECT count(*) AS count FROM posts WHERE needs_attention = 1 AND is_archived = 0').get();
    return Number(row!.count);
  }

  setPostAttention(postId: string, needsAttention: boolean): Post {
    const post = this.commit(() => {
      if (!needsAttention) {
        this.db.prepare('DELETE FROM unread_activity WHERE post_id=?').run(postId);
      } else {
        const target = this.db.prepare(`SELECT source FROM posts WHERE id=? AND needs_attention=0
          AND NOT EXISTS (SELECT 1 FROM approval_requests a WHERE a.post_id=posts.id AND status='pending'
            AND NOT EXISTS (SELECT 1 FROM seen_approvals WHERE approval_id=a.id))`).get(postId);
        if (target?.source === 'autonomous') return null;
        if (target) this.markPostUnread(postId, String(target.source));
      }
      this.db.prepare('UPDATE posts SET needs_attention = ?, updated_at = ? WHERE id = ?')
        .run(Number(needsAttention), new Date().toISOString(), postId);
      return this.getPost(postId);
    });
    if (!post) return this.getPost(postId);
    this.sse.broadcast({ type: 'post.updated', data: post });
    this.broadcastAttention();
    return post;
  }

  clearAllAttention(): number {
    const result = this.commit(() => {
      this.db.prepare('DELETE FROM unread_activity WHERE post_id IN (SELECT id FROM posts WHERE is_archived=0)').run();
      return this.db.prepare(`UPDATE posts SET needs_attention = 0, updated_at = ?
        WHERE needs_attention = 1 AND is_archived = 0`).run(new Date().toISOString());
    });
    this.broadcastAttention();
    return Number(result.changes);
  }

  private markPostUnread(postId: string, source: string) {
    this.db.prepare('INSERT INTO unread_activity(notification_id,post_id) VALUES (?,?)')
      .run(postNotificationId(postId, source), postId);
  }

  private commit<T>(work: () => T): T {
    if (this.db.isTransaction) throw new Error('Feed writes must own the outer transaction');
    return transaction(this.db, work);
  }

  private insertPost(author: Agent | null, input: CreatePostInput, source: Post['source'], id: string = randomUUID()) {
    const now = new Date().toISOString();
    const recipients = author ? null : this.recipients(input.body);
    const mentioned = recipients?.mentionedAgentIds ?? [];
    const requested = input.category === 'memo' ? undefined : input.category;
    const category = !author && !mentioned.length ? 'memo' : requested ?? author?.category ?? 'general';
    const attention = source !== 'autonomous' && author?.lifecycleStatus === 'active' && input.needsAttention !== false;
    this.db.prepare(`INSERT INTO posts
      (id, author_type, author_agent_id, category, source, body, evidence_json,
       needs_attention, mentioned_agent_ids_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, author ? 'agent' : 'human', author?.id ?? null, category, source, input.body,
      JSON.stringify(input.evidence ?? {}), Number(attention), JSON.stringify(mentioned), now, now,
    );
    if (attention) this.markPostUnread(id, source);
    indexTags(this.db, 'post', id, id, input.body, now);
    linkAttachments(this.db, 'post', id, input.attachmentIds);
    const dispatches = recipients ? this.enqueue(recipients, id, null, input.body) : [];
    return { post: this.getPost(id), dispatches };
  }

  private writePost(author: Agent | null, input: CreatePostInput, source: Post['source'], id?: string): Post {
    const { post, dispatches } = this.commit(() => this.insertPost(author, input, source, id));
    if (source === 'autonomous') {
      this.broadcastAutonomousPost(post);
      return post;
    }
    this.sse.broadcast({ type: 'post.created', data: post });
    this.broadcastAttention(post.needsAttention);
    this.notifyDispatches(dispatches);
    return post;
  }

  private writeComment(author: Agent | null, postId: string, input: CreateCommentInput, runId: string | null): Comment {
    const { post, comment, dispatches, attentionChanged } = this.commit(() => {
      const original = this.db.prepare('SELECT author_agent_id, needs_attention FROM posts WHERE id = ?').get(postId);
      if (!original) throw new HttpError(404, '动态不存在');
      const parent = input.parentCommentId ?? null;
      if (parent && !this.db.prepare('SELECT 1 FROM comments WHERE id = ? AND post_id = ?').get(parent, postId)) {
        throw new HttpError(400, '父评论不存在或不属于当前动态');
      }
      const recipients = author ? null : this.recipients(input.body, original.author_agent_id as string | null);
      const now = new Date().toISOString();
      const id = randomUUID();
      this.db.prepare(`INSERT INTO comments
        (id, post_id, parent_comment_id, author_type, author_agent_id, body,
         evidence_json, run_id, mentioned_agent_ids_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, postId, parent, author ? 'agent' : 'human', author?.id ?? null, input.body,
        JSON.stringify(input.evidence ?? {}), runId, JSON.stringify(recipients?.mentionedAgentIds ?? []), now,
      );
      indexTags(this.db, 'comment', id, postId, input.body, now);
      linkAttachments(this.db, 'comment', id, input.attachmentIds);
      const previous = Boolean(original.needs_attention);
      if (author?.lifecycleStatus === 'active') {
        this.db.prepare('INSERT INTO unread_activity(notification_id,post_id,comment_id) VALUES (?,?,?)')
          .run('comment:' + id, postId, id);
      } else if (!author) {
        this.db.prepare('DELETE FROM unread_activity WHERE post_id=? AND comment_id IS ?').run(postId, parent);
        clearSeenThreads(this.db, [postId]);
      }
      this.db.prepare('UPDATE posts SET needs_attention=(needs_attention OR ?), updated_at=? WHERE id=?')
        .run(Number(author?.lifecycleStatus === 'active'), now, postId);
      const dispatches = recipients ? this.enqueue(recipients, postId, id, input.body) : [];
      const post = this.getPost(postId);
      const comment = post.comments.find(item => item.id === id)!;
      return { post, comment, dispatches, attentionChanged: previous !== post.needsAttention };
    });
    this.sse.broadcast({ type: 'comment.created', data: comment });
    this.sse.broadcast({ type: 'post.updated', data: post });
    this.broadcastAttention(attentionChanged);
    this.notifyDispatches(dispatches);
    return comment;
  }

  private recipients(body: string, authorId?: string | null): Recipients {
    const agents = this.agents.list();
    const byHandle = indexAgentHandles(agents);
    const handles = extractMentions(body, byHandle.keys());
    const targets = [...new Set(handles.map(handle => byHandle.get(handle)!))]
      .filter(agent => agent.lifecycleStatus !== 'archived');
    const mentionedAgentIds = targets.map(target => target.id);
    if (!handles.length && authorId) {
      const author = agents.find(agent => agent.id === authorId);
      if (author && author.lifecycleStatus !== 'archived') targets.push(author);
    }
    return { targets, mentionedAgentIds };
  }

  private enqueue(recipients: Recipients, postId: string, commentId: string | null, promptText: string): AgentRun[] {
    return recipients.targets.map(agent => insertQueuedRun(this.db, {
      agentId: agent.id, triggerType: commentId ? 'comment' : 'human_post_mention',
      postId, triggerCommentId: commentId, promptText,
    }));
  }

  private notifyDispatches(runs: AgentRun[]): void {
    for (const run of runs) {
      this.sse.broadcast({ type: 'run.status', data: run });
      notifyDispatch(run, this.dispatchHook);
    }
  }

  private broadcastAttention(changed = true): void {
    broadcastNotifications(this.db, this.sse);
    if (changed) this.sse.broadcast({ type: 'attention.count', data: { count: this.getAttentionCount() } });
  }
}
