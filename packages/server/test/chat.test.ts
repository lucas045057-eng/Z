import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatDetailSchema, ChatSummarySchema, SendDirectMessageResultSchema } from '@z/shared';
import { createApp } from '../src/server.js';
import { insertQueuedRun, recordTurn } from '../src/services/runQueue.js';
import { listenForFetch } from './listenForFetch.js';
import { openEvents } from './production.js';

let server: Awaited<ReturnType<typeof createApp>>;
beforeEach(async () => {
  server = await createApp({ dbPath: ':memory:', deferStart: true });
});
afterEach(async () => { vi.restoreAllMocks(); await server.close(); });

function send(id: string, body: string, attachmentIds?: string[]) {
  return server.app.inject({ method: 'POST', url: '/api/agents/' + id + '/messages', payload: { body, attachmentIds } });
}
async function detail(id: string) {
  return ChatDetailSchema.parse((await server.app.inject('/api/agents/' + id + '/chat')).json());
}
async function list() {
  return ChatSummarySchema.array().parse((await server.app.inject('/api/chats')).json());
}
async function upload(): Promise<string> {
  const res = await server.app.inject({
    method: 'POST', url: '/api/uploads', headers: { 'content-type': 'multipart/form-data; boundary=b' },
    payload: '--b\r\nContent-Disposition: form-data; name="file"; filename="photo.png"\r\n'
      + 'Content-Type: image/png\r\n\r\nfile\r\n--b--\r\n',
  });
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

it('commits a linked user turn before streaming it and waking the hosted queue', async () => {
  const { agents, sse } = server.services;
  const { agent } = agents.create({ displayName: '小田', adapterType: 'codex_cli', workspacePath: process.cwd() });
  const file = await upload();
  await using cleanup = new AsyncDisposableStack();
  const next = await openEvents(await listenForFetch(server.app), cleanup);
  const broadcasts: string[] = [];
  const original = sse.broadcast.bind(sse);
  vi.spyOn(sse, 'broadcast').mockImplementation(event => {
    expect(server.db.isTransaction).toBe(false);
    broadcasts.push(event.type);
    original(event);
  });
  const res = await send(agent.id, '', [file, file]);
  expect(res.statusCode).toBe(201);
  const { turn, run } = SendDirectMessageResultSchema.parse(res.json());
  expect(res.json()).toEqual({ turn, run });
  expect(run).toMatchObject({ triggerType: 'direct_message', postId: null, promptText: '', status: 'queued' });
  expect(turn).toMatchObject({ role: 'user', runId: run.id, agentId: agent.id, content: '',
    attachments: [{ id: file, ownerType: 'turn', ownerId: turn.id }] });
  expect(broadcasts).toEqual(['turn.created', 'run.status']);
  expect(await next('turn.created', item => item.id === turn.id)).toEqual(turn);
  expect(await detail(agent.id)).toEqual({ agent, turns: [turn], activeRuns: [run], approvals: [] });
  expect(await list()).toEqual([{ agent, lastTurn: turn, activeRuns: [run], pendingApprovals: 0, unreadOrPending: true }]);
  expect(agents.turns(agent.id)).toEqual([turn]);
  expect((await server.app.inject('/api/me')).json().counts.media).toBe(0);
});

it('rejects empty messages and rolls back the entire run, turn and file claim on attachment conflicts', async () => {
  const { agents, sse, feed } = server.services;
  const { agent } = agents.create({ displayName: '花匠', adapterType: 'codex_cli', workspacePath: process.cwd() });
  const file = await upload();
  const claimed = await upload();
  const post = feed.createHumanPost({ body: '公开', attachmentIds: [claimed] });
  const avatar = await upload();
  server.db.prepare("UPDATE attachments SET owner_type='agent_avatar' WHERE id=?").run(avatar);
  const broadcast = vi.spyOn(sse, 'broadcast');
  expect((await send(agent.id, '  ')).statusCode).toBe(400);
  for (const invalid of [claimed, avatar, 'missing']) {
    expect((await send(agent.id, '私聊', [file, invalid])).statusCode).toBe(400);
  }
  expect(broadcast).not.toHaveBeenCalled();
  expect(agents.runs(agent.id)).toEqual([]);
  expect(agents.turns(agent.id)).toEqual([]);
  expect(feed.getPost(post.id).attachments[0]!.id).toBe(claimed);
  expect((await send(agent.id, '重试', [file])).statusCode).toBe(201);
  expect(() => feed.createHumanPost({ body: '再次使用', attachmentIds: [file] })).toThrow('已被使用');
});

it('sorts active and muted chats by latest turn, preserves legacy snapshots and excludes non-DM work', async () => {
  const { agents, feed } = server.services;
  const { agent } = agents.create({ displayName: '最早创建', adapterType: 'codex_cli', workspacePath: process.cwd() });
  const other = agents.create({ displayName: '最近创建', adapterType: 'claude_code', workspacePath: process.cwd() }).agent;
  agents.setLifecycle(agent.id, 'muted');
  server.db.prepare('UPDATE agents SET updated_at=? WHERE id=?').run('2020-01-01T00:00:00Z', other.id);
  const post = feed.createHumanPost({ body: '早期附件', attachmentIds: [await upload()] });
  const turn = recordTurn(server.db, agent, 'user', '之前的对话', null, post.attachments, { old: true });
  insertQueuedRun(server.db, { agentId: agent.id, triggerType: 'cron', promptText: '公开简报' });
  expect(await list()).toMatchObject([
    { agent: { id: agent.id }, lastTurn: turn, activeRuns: [], pendingApprovals: 0, unreadOrPending: false },
    { agent: { id: other.id }, lastTurn: null },
  ]);
  expect((await detail(agent.id)).turns[0]).toMatchObject({ attachments: post.attachments, meta: { old: true } });
  expect((await send(agent.id, '静音可收')).statusCode).toBe(201);
  agents.setLifecycle(agent.id, 'archived');
  expect((await list()).map(item => item.agent.id)).toEqual([other.id]);
  expect((await detail(agent.id)).agent.lifecycleStatus).toBe('archived');
  expect((await send(agent.id, '归档不可收')).statusCode).toBe(409);
  expect((await send('missing', '找不到')).statusCode).toBe(404);
  expect((await server.app.inject('/api/agents/missing/chat')).statusCode).toBe(404);
});
