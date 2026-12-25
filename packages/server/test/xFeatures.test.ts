import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentListSchema, BookmarkItemSchema, NotificationsResponseSchema, SseEventSchema, type SseEvent } from '@z/shared';
import { createApp } from '../src/server.js';
import { insertQueuedRun } from '../src/services/runQueue.js';

let server: Awaited<ReturnType<typeof createApp>>;
let agentId: string;
let events: SseEvent[];

beforeEach(async () => {
  server = await createApp({ dbPath: ':memory:', deferStart: true });
  events = [];
  vi.spyOn(server.services.sse, 'broadcast').mockImplementation(event => { events.push(SseEventSchema.parse(event)); });
  agentId = server.services.agents.create({ displayName: '助手', handle: 'helper', adapterType: 'codex_cli', workspacePath: process.cwd() }).agent.id;
});
afterEach(async () => { await server.close(); });

async function request(url: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET', payload?: object, status = 200) {
  const response = await server.app.inject({ url: '/api/' + url, method, payload });
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}

it('returns and broadcasts the entire todo list newest first without dispatching agent tasks', async () => {
  events.length = 0;
  expect(await request('todos')).toEqual([]);
  const firstList = await request('todos', 'POST', { text: '  @helper 整理资料  ' }, 201);
  expect(firstList).toEqual([{ id: expect.any(String), text: '@helper 整理资料', done: false }]);
  const [first] = firstList;
  const secondList = await request('todos', 'POST', { text: '新'.repeat(200) }, 201);
  expect(secondList).toEqual([{ id: expect.any(String), text: '新'.repeat(200), done: false }, first]);
  const [second] = secondList;
  expect(second.id).not.toBe(first.id);
  const url = 'todos/' + first.id;
  const checked = await request(url, 'PATCH', { done: true });
  expect(checked).toEqual([second, { ...first, done: true }]);
  const renamed = await request(url, 'PATCH', { text: '  完成归档  ' });
  expect(renamed).toEqual([second, { ...first, text: '完成归档', done: true }]);
  const reopened = await request(url, 'PATCH', { text: '再检查', done: false });
  expect(reopened).toEqual([second, { ...first, text: '再检查' }]);
  expect(await request('todos')).toEqual(reopened);
  expect(await request('todos/' + second.id, 'DELETE')).toEqual([reopened[1]]);
  expect(await request(url, 'DELETE')).toEqual([]);
  expect(await request('todos')).toEqual([]);
  expect(events).toEqual([firstList, secondList, checked, renamed, reopened, [reopened[1]], []]
    .map(data => ({ type: 'todos.updated', data })));
  expect(server.services.agents.runs(agentId)).toEqual([]);
});

it('rejects invalid todo writes and unknown IDs without changing or broadcasting the list', async () => {
  const original = await request('todos', 'POST', { text: '已保存' }, 201);
  const url = 'todos/' + original[0].id;
  events.length = 0;
  for (const payload of [{}, { text: ' \t\n' }, { text: '含\0空字符' }, { text: '长'.repeat(201) },
    { text: null }, { text: 42 }, { text: '内容', id: 'other' }]) {
    await request('todos', 'POST', payload, 400);
    await request(url, 'PATCH', payload, 400);
  }
  await request('todos', 'POST', { text: '内容', done: true }, 400);
  await request(url, 'PATCH', { done: 'true' }, 400);
  await request(url, 'PATCH', { done: 0 }, 400);
  await request('todos/unknown', 'PATCH', { done: true }, 404);
  await request('todos/unknown', 'DELETE', undefined, 404);
  expect(await request('todos')).toEqual(original);
  expect(events).toEqual([]);
});

it('hides only agent replies and broadcasts hydrated updates', async () => {
  const { feed } = server.services;
  const post = feed.createHumanPost({ body: '问题' });
  const human = feed.createHumanComment(post.id, { body: '补充' });
  const reply = feed.createAgentComment(agentId, post.id, { body: '回答' });
  for (const isHidden of [true, false]) {
    const data = await request('comments/' + reply.id + '/hidden', 'POST', { isHidden });
    expect(data).toEqual({ ...reply, isHidden });
    expect(feed.getPost(post.id).comments[1]).toEqual(data);
    expect(events.at(-1)).toEqual({ type: 'comment.updated', data });
  }
  await request('comments/' + human.id + '/hidden', 'POST', { isHidden: true }, 400);
  await request('comments/missing/hidden', 'POST', { isHidden: true }, 404);
});

it('filters lists by authors or mentions, validates members and enforces both pin limits', async () => {
  const { feed } = server.services;
  feed.createHumanPost({ body: '无关' });
  const authored = feed.createAgentPost(agentId, { body: '简报' });
  const mention = feed.createHumanPost({ body: '@helper 继续' });
  const create = (isPinned: boolean, status = 201) => request('lists', 'POST', { name: '  关注  ', isPinned }, status);
  const list = AgentListSchema.parse(await create(false));
  const url = 'lists/' + list.id;
  const filter = 'feed?listId=' + list.id;
  expect((await request(filter)).items).toEqual([]);
  await request(url, 'PATCH', { agentIds: ['missing'] }, 400);
  expect(await request(url, 'PATCH', { agentIds: [agentId, agentId], name: '新', description: '简介' }))
    .toMatchObject({ agentIds: [agentId], name: '新', description: '简介' });
  expect((await request(filter)).items).toEqual([mention, authored]);
  expect((await request(filter + '&tab=agents')).items).toEqual([authored]);
  for (let index = 0; index < 5; index++) await create(true);
  await create(true, 409);
  await request(url, 'PATCH', { isPinned: true }, 409);
  const pinned = (await request('lists'))[0];
  await request('lists/' + pinned.id, 'PATCH', { isPinned: false });
  await request(url, 'PATCH', { isPinned: true, pinOrder: 0 });
  expect((await request('lists'))[0].id).toBe(list.id);
  await request(url, 'DELETE');
  expect(events.at(-1)).toEqual({ type: 'lists.updated', data: await request('lists') });
  await request(filter, 'GET', undefined, 404);
  await request(url, 'DELETE', undefined, 404);
  expect(server.db.prepare('SELECT * FROM agent_list_members').all()).toEqual([]);
});

it('replaces scheduled tags without dropping comment tags and ranks distinct visible threads', async () => {
  const { feed } = server.services;
  const post = feed.createAgentPost(agentId, { source: 'system', body: '#old # 标题 `#code` https://x/a#frag' });
  feed.createHumanComment(post.id, { body: '记录#宣传片 #WEB' });
  expect((await request('tags/trending')).map((item: { tag: string }) => item.tag).sort()).toEqual(['old', 'web', '宣传片']);
  feed.finishScheduledApproval(agentId, post.id, { body: '#New #web' });
  feed.createHumanPost({ body: '#Web' });
  expect((await request('feed?tag=old')).items).toEqual([]);
  expect((await request('feed?tag=%23WEB')).items).toHaveLength(2);
  expect((await request('feed?tag=宣传片')).items[0].id).toBe(post.id);
  expect(await request('tags/trending?limit=1')).toMatchObject([{ tag: 'web', count: 2 }]);
  await request('feed?tag=a.b', 'GET', undefined, 400);
  await request('tags/trending?limit=51', 'GET', undefined, 400);
  server.db.prepare('UPDATE posts SET is_archived=1 WHERE id=?').run(post.id);
  expect(await request('tags/trending')).toMatchObject([{ tag: 'web', count: 1 }]);
});

it('hydrates bookmarks across feed, profile and chats, ignoring archived and deleted targets', async () => {
  const { feed, chat } = server.services;
  const post = feed.createHumanPost({ body: '书签' });
  const reply = feed.createHumanComment(post.id, { body: '评论' });
  const { turn } = chat.send(agentId, { body: '私信' });
  for (const [targetType, targetId] of [['post', post.id], ['comment', reply.id], ['turn', turn.id]] as const) {
    const input = { targetType, targetId };
    const item = BookmarkItemSchema.parse(await request('bookmarks', 'POST', input, 201));
    expect(await request('bookmarks', 'POST', input, 201)).toEqual(item);
    expect(await request('bookmarks?type=' + targetType)).toEqual([item]);
    expect(events.at(-1)).toEqual({ type: 'bookmark.updated', data: { ...input, bookmarked: true } });
  }
  expect(await request('bookmarks')).toHaveLength(3);
  expect(feed.getPost(post.id)).toMatchObject({ isBookmarked: true, comments: [{ isBookmarked: true }] });
  expect((await request('me')).replies[0].comment.isBookmarked).toBe(true);
  expect(chat.detail(agentId).turns[0]?.isBookmarked).toBe(true);
  expect(chat.list()[0]?.lastTurn?.isBookmarked).toBe(true);
  await request('bookmarks', 'POST', { targetType: 'turn', targetId: 'bad' }, 404);
  await request('bookmarks/post/' + post.id, 'DELETE');
  expect(feed.getPost(post.id).isBookmarked).toBe(false);
  expect(events.at(-1)).toMatchObject({ type: 'bookmark.updated', data: { bookmarked: false } });
  server.db.exec('UPDATE posts SET is_archived=1; DELETE FROM conversation_turns');
  expect(await request('bookmarks')).toEqual([]);
});

it('counts each attention thread once, preserves pending approvals and dismisses failures independently', async () => {
  const { feed, approvals, chat } = server.services;
  chat.send(agentId, { body: '普通消息' });
  const post = feed.createAgentPost(agentId, { body: '审批' });
  const comment = feed.createAgentComment(agentId, post.id, { body: '请确认' });
  const plan = { title: '确认', planSummary: '计划', proposedActions: [] };
  const run = (postId: string | null) => insertQueuedRun(server.db, { agentId, postId,
    triggerType: postId ? 'comment' : 'direct_message', promptText: '执行' });
  approvals.create(run(post.id), post.id, comment.id, plan);
  const dm = approvals.create(run(null), null, null, plan);
  expect(events.at(-1)).toEqual({ type: 'notifications.updated', data: { unreadCount: 2, pendingApprovalCount: 2 } });
  feed.createAgentPost(agentId, { body: '另一条' });
  const failure = run(null);
  server.db.prepare("UPDATE agent_runs SET status='failed' WHERE id=?").run(failure.id);
  const all = async () => NotificationsResponseSchema.parse(await request('notifications'));
  expect(await all()).toMatchObject({ unreadCount: 4, pendingApprovalCount: 2 });
  expect((await request('notifications?tab=approvals')).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ href: '/posts/' + post.id + '#comment-' + comment.id }),
    expect.objectContaining({ href: '/chat/' + agentId }),
  ]));
  expect((await request('notifications?tab=mentions')).items).toHaveLength(4);
  await request('notifications/runs/bad/read', 'POST', undefined, 404);
  await request('notifications/runs/' + failure.id + '/read', 'POST');
  expect((await all()).unreadCount).toBe(3);
  const another = run(post.id);
  server.db.prepare("UPDATE agent_runs SET status='failed' WHERE id=?").run(another.id);
  await request('notifications/read-all', 'POST');
  expect(await all()).toMatchObject({ unreadCount: 2, pendingApprovalCount: 2 });
  expect((await all()).items.every(item => item.read === (item.kind !== 'approval'))).toBe(true);
  expect(events).toContainEqual({ type: 'attention.count', data: { count: 0 } });
  approvals.decide(dm.id, 'rejected');
  expect((await all()).pendingApprovalCount).toBe(1);
  expect(events).toContainEqual({ type: 'notifications.updated', data: { unreadCount: 1, pendingApprovalCount: 1 } });
});

const seen = (...ids: string[]) => request('notifications/seen', 'POST', { ids });
const notifications = async () => NotificationsResponseSchema.parse(await request('notifications'));

it('acknowledges only visible entries, including retries after another reply arrived', async () => {
  const { feed } = server.services;
  const post = feed.createAgentPost(agentId, { body: '简报' });
  const first = feed.createAgentComment(agentId, post.id, { body: '第一条回复' });
  const second = feed.createAgentComment(agentId, post.id, { body: '折叠的回复' });
  const postKey = 'post:' + post.id;
  const firstKey = 'comment:' + first.id;
  const secondKey = 'comment:' + second.id;
  expect(post.unreadKey).toBe(postKey);
  expect(first.unreadKey).toBe(firstKey);
  expect(second.unreadKey).toBe(secondKey);
  expect((await notifications()).unreadCount).toBe(1);
  const result = { unreadCount: 1, pendingApprovalCount: 0, seenIds: [postKey, firstKey] };
  expect(await seen(postKey, firstKey, postKey)).toEqual(result);
  expect(events.at(-1)).toEqual({ type: 'notifications.updated', data: result });
  const thread = (await request('feed')).items[0];
  expect(thread.needsAttention).toBe(true);
  expect(thread).not.toHaveProperty('unreadKey');
  expect(thread.comments[0]).not.toHaveProperty('unreadKey');
  expect(thread.comments[1].unreadKey).toBe(secondKey);
  expect((await notifications()).items.filter(item => !item.read).map(item => item.id)).toEqual([secondKey]);

  const third = feed.createAgentComment(agentId, post.id, { body: '刚发来的回复' });
  const before = events.length;
  expect(await seen(postKey, firstKey)).toEqual(result);
  expect(events).toHaveLength(before);
  feed.createHumanComment(post.id, { body: '追问', parentCommentId: first.id });
  expect((await notifications()).items.filter(item => !item.read)).toHaveLength(2);
  expect(await seen(secondKey)).toMatchObject({ unreadCount: 1 });
  expect(await seen(third.unreadKey!)).toMatchObject({ unreadCount: 0 });
  expect(feed.getPost(post.id).needsAttention).toBe(false);
  expect(events.at(-2)).toEqual({ type: 'attention.count', data: { count: 0 } });
  feed.createAgentComment(agentId, post.id, { body: '更多' });
  expect((await notifications()).items.filter(item => !item.read)).toMatchObject([{ body: '更多' }]);
  feed.setPostAttention(post.id, false);
  expect((await notifications()).items.every(item => item.read)).toBe(true);
});

it('treats seeing a pending plan independently of its decision, covered thread and failures', async () => {
  const { feed, approvals, chat } = server.services;
  const post = feed.createAgentPost(agentId, { body: '需确认' });
  const run = (postId: string | null) => insertQueuedRun(server.db, { agentId, postId,
    triggerType: postId ? 'comment' : 'direct_message', promptText: '执行' });
  const plan = { title: '请确认', planSummary: '计划', proposedActions: [] };
  const card = approvals.create(run(post.id), post.id, null, plan);
  const dm = approvals.create(run(null), null, null, plan);
  const failed = run(null);
  server.db.prepare("UPDATE agent_runs SET status='failed' WHERE id=?").run(failed.id);
  expect(card.unreadKey).toBe('approval:' + card.id);
  expect(feed.getPost(post.id).approvalRequests[0]?.unreadKey).toBe(card.unreadKey);
  expect(chat.detail(agentId).approvals[0]?.unreadKey).toBe('approval:' + dm.id);
  expect(await notifications()).toMatchObject({ unreadCount: 3, pendingApprovalCount: 2 });
  const ids = [card.unreadKey!, dm.unreadKey!, 'run_failed:' + failed.id];
  expect(await seen(...ids)).toEqual({ unreadCount: 1, pendingApprovalCount: 2, seenIds: ids });
  expect((await notifications()).items.filter(item => !item.read)).toMatchObject([{ id: post.unreadKey }]);
  expect(feed.getPost(post.id).approvalRequests[0]).not.toHaveProperty('unreadKey');
  expect(chat.detail(agentId).approvals[0]).not.toHaveProperty('unreadKey');
  expect(approvals.forRun(dm.runId!)?.status).toBe('pending');
  expect(approvals.forRun(card.runId!)).not.toHaveProperty('unreadKey');
  expect(await seen(post.unreadKey!)).toMatchObject({ unreadCount: 0, pendingApprovalCount: 2 });
  expect(feed.getPost(post.id).needsAttention).toBe(false);
  const next = feed.createAgentComment(agentId, post.id, { body: '补充说明' });
  expect((await notifications()).unreadCount).toBe(1);
  expect(await seen(next.unreadKey!)).toMatchObject({ unreadCount: 0, pendingApprovalCount: 2 });
  expect(approvals.decide(dm.id, 'rejected').status).toBe('rejected');
  expect(await notifications()).toMatchObject({ unreadCount: 0, pendingApprovalCount: 1 });
});

it('keeps a live approval separate from a previously read thread, and preserves the pending plan', async () => {
  const { feed, approvals } = server.services;
  const post = feed.createAgentPost(agentId, { body: '先前动态' });
  await seen(post.unreadKey!);
  const run = insertQueuedRun(server.db, { agentId, postId: post.id, triggerType: 'comment', promptText: '执行' });
  const plan = approvals.create(run, post.id, null, { title: '请确认', planSummary: '确认执行', proposedActions: [] });
  expect(feed.setPostAttention(post.id, true)).not.toHaveProperty('unreadKey');
  expect(await seen(plan.unreadKey!)).toMatchObject({ unreadCount: 0, pendingApprovalCount: 1 });
  expect(feed.getPost(post.id)).toMatchObject({ needsAttention: false, approvalRequests: [{ status: 'pending' }] });
});

it('does not let delayed visibility of a scheduled placeholder acknowledge its replacement', async () => {
  const { feed } = server.services;
  const placeholder = feed.createAgentPost(agentId, { source: 'system', body: '待审批' });
  expect((await notifications()).items[0]?.id).toBe(placeholder.unreadKey);
  feed.finishScheduledApproval(agentId, placeholder.id, { body: '最终简报' });
  const published = feed.getPost(placeholder.id);
  expect(published.unreadKey).toBe('post:' + placeholder.id);
  expect(published.unreadKey).not.toBe(placeholder.unreadKey);
  const before = events.length;
  expect(await seen(placeholder.unreadKey!)).toMatchObject({ unreadCount: 1 });
  expect(events).toHaveLength(before);
  expect((await notifications()).items).toMatchObject([{ id: published.unreadKey, read: false }]);
  expect(await seen(published.unreadKey!)).toMatchObject({ unreadCount: 0 });
});

it('bounds and validates receipt batches before applying any change', async () => {
  const post = server.services.feed.createAgentPost(agentId, { body: '新动态' });
  for (const ids of [[post.unreadKey, 'malformed'], Array(101).fill(post.unreadKey), [42]]) {
    await request('notifications/seen', 'POST', { ids }, 400);
  }
  expect((await notifications()).unreadCount).toBe(1);
  expect(await seen(...Array(100).fill(post.unreadKey))).toMatchObject({ unreadCount: 0, seenIds: [post.unreadKey] });
});

it('allows a manually flagged memo to be seen without notifying about ordinary human posts', async () => {
  const { feed } = server.services;
  const memo = feed.createHumanPost({ body: '备忘录' });
  expect((await notifications()).items).toHaveLength(0);
  const flagged = feed.setPostAttention(memo.id, true);
  expect((await notifications()).items).toMatchObject([{ id: flagged.unreadKey, read: false }]);
  expect(await seen(flagged.unreadKey!)).toMatchObject({ unreadCount: 0 });
  expect(feed.getPost(memo.id).needsAttention).toBe(false);
});
