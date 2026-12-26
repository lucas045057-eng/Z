import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PostSchema } from '@z/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, transaction } from '../src/db/database.js';
import { AgentService } from '../src/services/agentService.js';
import { FeedService, type DispatchEvent } from '../src/services/feedService.js';
import { NotificationService } from '../src/services/notificationService.js';
import { SseHub } from '../src/services/sseHub.js';

let db: DatabaseSync;
let agents: AgentService;
let feed: FeedService;
let sse: SseHub;
let dispatches: DispatchEvent[];
let inTransaction: boolean[];

beforeEach(() => {
  db = openDatabase(':memory:');
  sse = new SseHub();
  agents = new AgentService(db, sse);
  dispatches = [];
  inTransaction = [];
  feed = new FeedService(db, agents, sse, dispatch => {
    inTransaction.push(db.isTransaction);
    dispatches.push(dispatch);
  });
});

afterEach(() => {
  sse.close();
  db.close();
});

function addAgent(handle: string) {
  return agents.create({ handle, displayName: handle, category: 'work', adapterType: 'codex_cli', workspacePath: process.cwd() }).agent;
}

function stageAttachment() {
  const id = randomUUID();
  db.prepare(`INSERT INTO attachments
    (id, owner_type, original_name, stored_rel_path, mime_type, size_bytes, created_at)
    VALUES (?, 'post', 'notes.txt', ?, 'text/plain', 24, ?)`)
    .run(id, `2026-12/${id}.txt`, new Date().toISOString());
  return id;
}

function expectNoDispatch() {
  expect(db.prepare('SELECT id FROM agent_runs').all()).toEqual([]);
  expect(dispatches).toEqual([]);
}

describe('human routing', () => {
  it('resolves renamed agents by old and new handles once in mention order, including replies', () => {
    const first = addAgent('editor');
    const second = addAgent('other');
    agents.update(first.id, { displayName: '主编' });
    const post = feed.createHumanPost({ body: '@editor @other @主编 @editor 请核稿' });
    expect(post.mentionedAgentIds).toEqual([first.id, second.id]);
    expect(post.activeRuns.map(run => run.agentId)).toEqual([first.id, second.id]);
    const report = feed.createAgentPost(second.id, { body: '进度' });
    const reply = feed.createHumanComment(report.id, { body: '@editor 继续' });
    expect(reply.mentionedAgentIds).toEqual([first.id]);
    agents.setLifecycle(first.id, 'archived');
    feed.createHumanComment(report.id, { body: '@editor 归档不再转发' });
    expect(dispatches.map(item => item.run.agentId)).toEqual([first.id, second.id, first.id]);
  });

  it('keeps notes and their unaddressed replies private, even with unrecognized or archived handles', () => {
    const archived = addAgent('old');
    agents.setLifecycle(archived.id, 'archived');
    addAgent('foo');
    for (const body of ['仅自己可见', 'mail@foo.com', '@unknown', '@old']) {
      const memo = feed.createHumanPost({ body, category: 'work' });
      expect(memo).toMatchObject({
        category: 'memo', authorType: 'human', authorAgent: null, needsAttention: false,
        mentionedAgentIds: [], activeRuns: [],
      });
      feed.createHumanComment(memo.id, { body: '补充细节' });
    }
    expectNoDispatch();
  });

  it('queues each distinct eligible target once, including muted agents', () => {
    const active = addAgent('editor');
    const muted = agents.setLifecycle(addAgent('摘要').id, 'muted');
    agents.setLifecycle(addAgent('old').id, 'archived');
    const bot = addAgent('bot');
    const body = '@editor @摘要 @editor @old @bot @bot 整理日报';
    const post = feed.createHumanPost({ body, category: 'info' });
    expect(post).toMatchObject({ category: 'info', mentionedAgentIds: [active.id, muted.id, bot.id] });
    expect(post.activeRuns.map(run => run.agentId)).toEqual([active.id, muted.id, bot.id]);
    for (const run of post.activeRuns) {
      expect(run).toMatchObject({
        status: 'queued', triggerType: 'human_post_mention', postId: post.id,
        triggerCommentId: null, promptText: body,
      });
    }
    expect(dispatches).toEqual(post.activeRuns.map(run => ({ type: 'run', run })));
    expect(inTransaction).toEqual([false, false, false]);
  });

  it('does not label a dispatched post or an agent report as a private memo', () => {
    const worker = addAgent('worker');
    const addressed = feed.createHumanPost({ body: '@worker 核对记录', category: 'memo' });
    expect(addressed.activeRuns.map(run => run.agentId)).toEqual([worker.id]);
    expect(addressed.category).toBe('general');
    const report = feed.createAgentPost(worker.id, { body: '核对完毕', category: 'memo' });
    expect(report.category).toBe('work');
  });

  it('can start a new task under a memo and can reply to a muted author', () => {
    const muted = agents.setLifecycle(addAgent('worker').id, 'muted');
    const memo = feed.createHumanPost({ body: '整理笔记' });
    const start = feed.createHumanComment(memo.id, { body: '@worker 现在开始' });
    const report = feed.createAgentPost(muted.id, { body: '核对完毕' });
    const followup = feed.createHumanComment(report.id, { body: '继续' });
    expect(db.prepare('SELECT agent_id, trigger_comment_id FROM agent_runs ORDER BY rowid').all()).toEqual([
      { agent_id: muted.id, trigger_comment_id: start.id },
      { agent_id: muted.id, trigger_comment_id: followup.id },
    ]);
  });

  it('routes plain replies to the post author and explicit replies only to their targets', () => {
    const author = addAgent('author');
    const other = addAgent('other');
    const bot = addAgent('bot');
    const post = feed.createAgentPost(author.id, { body: '进度' });
    const reply = feed.createHumanComment(post.id, { body: '继续' });
    expect(reply.mentionedAgentIds).toEqual([]);
    const relay = feed.createHumanComment(post.id, { body: '@other @bot @other 请接手' });
    expect(relay.mentionedAgentIds).toEqual([other.id, bot.id]);
    expect(db.prepare('SELECT agent_id, trigger_type, trigger_comment_id FROM agent_runs ORDER BY rowid').all())
      .toEqual([
        { agent_id: author.id, trigger_type: 'comment', trigger_comment_id: reply.id },
        { agent_id: other.id, trigger_type: 'comment', trigger_comment_id: relay.id },
        { agent_id: bot.id, trigger_type: 'comment', trigger_comment_id: relay.id },
      ]);
  });

  it('never redirects archived mentions to the author or routes to an archived author', () => {
    const author = addAgent('author');
    const post = feed.createAgentPost(author.id, { body: '日报' });
    agents.setLifecycle(addAgent('old').id, 'archived');
    feed.createHumanComment(post.id, { body: '@old 请接手' });
    agents.setLifecycle(author.id, 'archived');
    feed.createHumanComment(post.id, { body: '继续' });
    expectNoDispatch();
  });

  it('leaves durable work available if a post-commit hook throws or rejects', async () => {
    const a = addAgent('a');
    const b = addAgent('b');
    const delivered: string[] = [];
    const failing = new FeedService(db, agents, sse, event => {
      delivered.push(event.run.agentId);
      if (event.run.agentId === a.id) throw new Error('offline');
      return Promise.reject(new Error('not listening'));
    });
    const post = failing.createHumanPost({ body: '@a @b 稍后处理' });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(delivered).toEqual([a.id, b.id]);
    expect(feed.getPost(post.id).activeRuns.map(run => run.agentId)).toEqual([a.id, b.id]);
  });
});

describe('autonomous posts', () => {
  it('publishes only to the feed and keeps normal reply notifications', () => {
    const author = addAgent('author');
    const notifications = new NotificationService(db, agents, sse);
    const events = vi.spyOn(sse, 'broadcast').mockImplementation(() => { expect(db.isTransaction).toBe(false); });
    const evidence = { links: [{ title: '出处', url: 'https://example.org/article' }] };
    const post = transaction(db, () => feed.insertAutonomousPostInTx(author.id, {
      body: '@author #阅读 摘录', evidence, needsAttention: true,
    }));
    expect(events).not.toHaveBeenCalled();
    feed.broadcastAutonomousPost(post);
    expect(PostSchema.parse(post)).toMatchObject({ source: 'autonomous', needsAttention: false, evidence, mentionedAgentIds: [] });
    expect(post).not.toHaveProperty('unreadKey');
    expect(feed.list().items).toEqual([post]);
    expect(feed.list({ tag: '阅读' }).items).toEqual([post]);
    expectNoDispatch();
    expect(feed.setPostAttention(post.id, true).needsAttention).toBe(false);
    expect(events.mock.calls).toEqual([[{ type: 'post.created', data: post }]]);
    expect(feed.getAttentionCount()).toBe(0);
    expect(db.prepare('SELECT * FROM unread_activity').all()).toEqual([]);
    expect(notifications.list('all')).toMatchObject({ unreadCount: 0, items: [] });

    const question = feed.createHumanComment(post.id, { body: '能再讲讲吗？' });
    expect(dispatches.map(item => item.run.agentId)).toEqual([author.id]);
    const reply = feed.createAgentComment(author.id, post.id, { body: '补充细节', parentCommentId: question.id });
    expect(events).toHaveBeenCalledWith({ type: 'notifications.updated', data: { unreadCount: 1, pendingApprovalCount: 0 } });
    expect(notifications.list('all')).toMatchObject({
      unreadCount: 1, items: [{ kind: 'comment', id: 'comment:' + reply.id, read: false }],
    });
    expect(feed.getAttentionCount()).toBe(1);
    expect(notifications.seen([reply.unreadKey!]).unreadCount).toBe(0);
    expect(feed.getAttentionCount()).toBe(0);
  });

  it('rolls back without publishing and can reuse the reserved ID for a silent standalone post', () => {
    const author = addAgent('author');
    const events = vi.spyOn(sse, 'broadcast');
    const id = randomUUID();
    const input = { body: '#阅读 事务内发布', needsAttention: true };
    expect(() => feed.insertAutonomousPostInTx(author.id, input, id)).toThrow(/transaction/i);
    expect(() => transaction(db, () => {
      feed.insertAutonomousPostInTx(author.id, input, id);
      throw new Error('cancel publication');
    })).toThrow('cancel publication');
    expect(feed.list().items).toEqual([]);
    expect(db.prepare('SELECT * FROM post_tags').all()).toEqual([]);
    expect(events).not.toHaveBeenCalled();

    const post = feed.createAgentPost(author.id, { ...input, source: 'autonomous' }, id);
    expect(post).toMatchObject({ id, source: 'autonomous', needsAttention: false });
    expect(post).not.toHaveProperty('unreadKey');
    expect(feed.list({ tag: '阅读' }).items).toEqual([post]);
    expect(events.mock.calls).toEqual([[{ type: 'post.created', data: post }]]);
  });
});

describe('agent updates and attention', () => {
  it('never interprets agent-authored mentions of other agents', () => {
    const author = addAgent('author');
    const bot = addAgent('bot');
    addAgent('other');
    const post = feed.createAgentPost(author.id, { body: '@other @bot 接手' });
    const reply = feed.createAgentComment(bot.id, post.id, { body: '@author @other 收到' });
    expect(post.mentionedAgentIds).toEqual([]);
    expect(reply.mentionedAgentIds).toEqual([]);
    expectNoDispatch();
  });

  it.each(['muted', 'archived'] as const)('does not let a %s agent mark a post for attention', status => {
    const agent = agents.setLifecycle(addAgent('agent').id, status);
    const post = feed.createAgentPost(agent.id, { body: '简报', needsAttention: true });
    expect(post.needsAttention).toBe(false);
    feed.createAgentComment(agent.id, post.id, { body: '补充' });
    expect(feed.getAttentionCount()).toBe(0);
    feed.setPostAttention(post.id, true);
    feed.createAgentComment(agent.id, post.id, { body: '再补充' });
    expect(feed.getPost(post.id).needsAttention).toBe(true);
  });

  it('filters, publishes and clears attention on replies and bulk triage', () => {
    const author = addAgent('author');
    const events = vi.spyOn(sse, 'broadcast');
    const first = feed.createAgentPost(author.id, { body: '确认一下' });
    const second = feed.createAgentPost(author.id, { body: '另一项' });
    expect(first.needsAttention).toBe(true);
    expect(feed.getAttentionCount()).toBe(2);
    const reply = feed.createHumanComment(first.id, { body: '收到' });
    expect(feed.list().items.filter(post => post.needsAttention).map(p => p.id)).toEqual([second.id]);
    expect(events).toHaveBeenCalledWith({ type: 'comment.created', data: reply });
    expect(events).toHaveBeenCalledWith({ type: 'attention.count', data: { count: 1 } });
    feed.createAgentComment(author.id, first.id, { body: '还需确认' });
    expect(feed.getAttentionCount()).toBe(2);
    expect(feed.setPostAttention(first.id, false).needsAttention).toBe(false);
    feed.setPostAttention(first.id, true);
    expect(feed.clearAllAttention()).toBe(2);
    expect(feed.getAttentionCount()).toBe(0);
    expect(feed.list().items.filter(post => post.needsAttention)).toEqual([]);
    expect(events).toHaveBeenCalledWith({ type: 'attention.count', data: { count: 0 } });
  });
});

describe('transactional writes and hydrated reads', () => {
  it('intersects author, category and post image filters before paginating', () => {
    const agent = addAgent('writer');
    const image = () => {
      const id = stageAttachment();
      db.prepare("UPDATE attachments SET is_image=1, mime_type='image/png' WHERE id=?").run(id);
      return id;
    };
    const photo = feed.createHumanPost({ body: '', attachmentIds: [image(), image()] });
    const plain = feed.createHumanPost({ body: '总结', attachmentIds: [stageAttachment()] });
    feed.createHumanComment(plain.id, { body: '补图', attachmentIds: [image()] });
    const work = feed.createHumanPost({ body: '@writer 整理', category: 'work', attachmentIds: [image()] });
    const article = feed.createAgentPost(agent.id, { body: '报告', attachmentIds: [image()] });
    const archived = feed.createHumanPost({ body: '归档', attachmentIds: [image()] });
    db.prepare('UPDATE posts SET is_archived=1 WHERE id=?').run(archived.id);

    const page = feed.list({ authorType: 'human', hasMedia: true, limit: 1 });
    expect(page.items.map(p => p.id)).toEqual([work.id]);
    expect(page.nextCursor).toBeTruthy();
    const rest = feed.list({ authorType: 'human', hasMedia: 'true', cursor: page.nextCursor! });
    expect(rest.items.map(p => p.id)).toEqual([photo.id]);
    expect(rest.nextCursor).toBeNull();
    expect(feed.list({ authorType: 'human', category: 'memo' }).items.map(p => p.id)).toEqual([plain.id, photo.id]);
    expect(feed.list({ authorType: 'agent', hasMedia: true }).items).toEqual([article]);
    expect(feed.list({ hasMedia: 'false' }).items.map(p => p.id)).toEqual([plain.id]);
    expect(feed.list({ hasMedia: false, category: 'work' }).items).toEqual([]);
    expect(feed.list({ tab: 'agents', category: 'memo' }).items).toEqual([]);
  });

  it('rolls back a full fan-out, staged attachment and notifications when the last insert fails', () => {
    addAgent('worker');
    addAgent('bot');
    const attachment = stageAttachment();
    db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON agent_runs
      WHEN (SELECT count(*) FROM agent_runs) = 1 BEGIN
      SELECT RAISE(ABORT, 'queue unavailable'); END`);
    const events = vi.spyOn(sse, 'broadcast');
    expect(() => feed.createHumanPost({ body: '@worker @bot 做事', attachmentIds: [attachment] }))
      .toThrow(/queue unavailable/);
    expect(feed.list({}).items).toEqual([]);
    expect(db.prepare('SELECT owner_id FROM attachments').get()).toEqual({ owner_id: null });
    expectNoDispatch();
    expect(events).not.toHaveBeenCalled();
  });

  it('rejects cross-post parents, missing and already linked attachments without clearing attention', () => {
    const author = addAgent('author');
    const attached = stageAttachment();
    const staged = stageAttachment();
    const one = feed.createAgentPost(author.id, { body: '一', attachmentIds: [attached] });
    const two = feed.createAgentPost(author.id, { body: '二' });
    const parent = feed.createAgentComment(author.id, one.id, { body: 'parent' });
    expect(() => feed.createHumanComment(two.id, { body: '子评论', parentCommentId: parent.id })).toThrow();
    for (const badId of [attached, randomUUID()]) {
      expect(() => feed.createHumanComment(two.id, { body: '失败', attachmentIds: [staged, badId] })).toThrow();
    }
    expect(feed.getPost(one.id).attachments.map(a => a.id)).toEqual([attached]);
    expect(feed.getPost(two.id)).toMatchObject({ needsAttention: true, comments: [] });
    expect(db.prepare('SELECT owner_id FROM attachments WHERE id = ?').get(staged)).toEqual({ owner_id: null });
    expectNoDispatch();
  });

  it('hydrates posts and replies with their own attachments, evidence, approvals, and unfinished runs', () => {
    const author = addAgent('author');
    const file = stageAttachment();
    const replyFile = stageAttachment();
    const post = feed.createAgentPost(author.id, {
      body: '修改', attachmentIds: [file], evidence: { filesChanged: ['README.md'] },
    });
    const comment = feed.createAgentComment(author.id, post.id, {
      body: '看附件', attachmentIds: [replyFile], evidence: { gitDiff: '+hello' },
    });
    const child = feed.createHumanComment(post.id, { body: '确认', parentCommentId: comment.id });
    const approve = db.prepare(`INSERT INTO approval_requests
      (id, agent_id, post_id, comment_id, title, plan_summary, proposed_actions_json, created_at)
      VALUES (?, ?, ?, ?, '确认', '修改说明', '["修改文件"]', ?)`);
    for (const commentId of [null, comment.id]) {
      approve.run(randomUUID(), author.id, post.id, commentId, new Date().toISOString());
    }
    for (const status of ['running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled']) {
      db.prepare(`INSERT INTO agent_runs (id, agent_id, trigger_type, post_id, prompt_text, status, created_at)
        VALUES (?, ?, 'comment', ?, '确认', ?, ?)`).run(randomUUID(), author.id, post.id, status, new Date().toISOString());
    }
    const item = feed.getPost(post.id);
    expect(PostSchema.parse(item)).toEqual(item);
    expect(item).toMatchObject({
      authorAgent: { id: author.id }, evidence: { filesChanged: ['README.md'] },
      attachments: [{ id: file, ownerType: 'post', ownerId: post.id }],
      approvalRequests: [{ commentId: null, proposedActions: ['修改文件'] }],
      comments: [{
        id: comment.id, authorAgent: { id: author.id }, evidence: { gitDiff: '+hello' },
        attachments: [{ id: replyFile, ownerType: 'comment', ownerId: comment.id }],
        approvalRequests: [{ commentId: comment.id }],
      }, { id: child.id, parentCommentId: comment.id, authorAgent: null, approvalRequests: [] }],
    });
    expect(item.activeRuns.map(r => r.status)).toEqual(['queued', 'running', 'awaiting_approval']);
    expect(feed.list({ tab: 'all' }).items).toEqual([item]);
  });

  it('keeps a deterministic page boundary through tied timestamps, insertions, and new replies', () => {
    const author = addAgent('author');
    const other = addAgent('other');
    const a = feed.createAgentPost(author.id, { body: '一' });
    const b = feed.createAgentPost(other.id, { body: '二', category: 'info' });
    const c = feed.createAgentPost(author.id, { body: '三' });
    db.exec("UPDATE posts SET created_at = '2026-01-01T00:00:00.000Z'");
    const page = feed.list({ limit: 2 });
    expect(page.items.map(p => p.id)).toEqual([c.id, b.id]);
    expect(page.nextCursor).toBeTruthy();
    feed.createAgentComment(other.id, a.id, { body: '不顶帖' });
    feed.createHumanPost({ body: '新备忘' });
    const rest = feed.list({ limit: 2, cursor: page.nextCursor! });
    expect(rest.items.map(p => p.id)).toEqual([a.id]);
    expect(rest.nextCursor).toBeNull();
    expect(feed.list({ tab: 'agents', agentId: author.id }).items.map(p => p.id)).toEqual([c.id, a.id]);
    expect(feed.list({ tab: 'agents' }).items.map(p => p.id)).toEqual([c.id, b.id, a.id]);
    expect(feed.list({ agentId: other.id, category: 'work' }).items).toEqual([]);
    expect(() => feed.list({ cursor: 'invalid' })).toThrow();
    expect(() => feed.getPost(randomUUID())).toThrow();
  });
});
