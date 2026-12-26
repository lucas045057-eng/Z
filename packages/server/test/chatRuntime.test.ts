import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatSummarySchema, type ConversationTurn, type SendDirectMessageResult } from '@z/shared';
import type { AdapterRunContext, AgentAdapter } from '../src/adapters/agentAdapter.js';
import { cliInput } from '../src/adapters/cliInput.js';
import { createApp } from '../src/server.js';

let server: Awaited<ReturnType<typeof createApp>>;
const plan = { title: '更新配置', planSummary: '增加备份目录', proposedActions: ['写入 config.json'] };

afterEach(async () => { await server?.close(); });

async function setup(run: AgentAdapter['run'], deferStart = false) {
  server = await createApp({ dbPath: ':memory:', deferStart, adapters: { codex_cli: { run } } });
  const { agent } = server.services.agents.create({
    displayName: 'Jun', adapterType: 'codex_cli', workspacePath: process.cwd(), permissionMode: 'safe_approval',
  });
  const committed: ConversationTurn[] = [];
  vi.spyOn(server.services.sse, 'broadcast').mockImplementation(event => {
    if (event.type === 'turn.created' && !server.db.isTransaction) committed.push(event.data);
  });
  async function send(body: string, attachmentIds?: string[]) {
    const response = await server.app.inject({
      method: 'POST', url: '/api/agents/' + agent.id + '/messages', payload: { body, attachmentIds },
    });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<SendDirectMessageResult>().run;
  }
  return { ...server.services, id: agent.id, send, committed };
}

async function uploadDocx(name: string, body: string) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${body}</w:body>
    </w:document>`;
  const file = zipSync({ 'word/document.xml': strToU8(xml) });
  const header = '--docx\r\nContent-Disposition: form-data; name="file"; filename="' + name + '"\r\n'
    + 'Content-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document\r\n\r\n';
  const response = await server.app.inject({
    method: 'POST', url: '/api/uploads', headers: { 'content-type': 'multipart/form-data; boundary=docx' },
    payload: Buffer.concat([Buffer.from(header), file, Buffer.from('\r\n--docx--\r\n')]),
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

it('includes both uploaded Word documents in the CLI input without copying their text into chat history', async () => {
  const seen: AdapterRunContext[] = [];
  const { send, id, orchestrator, feed } = await setup(async ctx => {
    seen.push(ctx);
    return { replyText: '对比完成' };
  });
  const first = await uploadDocx('第一版.docx', '<w:p><w:r><w:t>初稿采用</w:t></w:r><w:r><w:t>松石绿</w:t></w:r></w:p>');
  const second = await uploadDocx('第二版.docx', `
    <w:p><w:r><w:t>校样已确认</w:t></w:r></w:p>
    <w:tbl><w:tr>
      <w:tc><w:p><w:r><w:t>封面颜色</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>改为</w:t></w:r><w:r><w:t>湖蓝色</w:t></w:r></w:p></w:tc>
    </w:tr></w:tbl>`);
  const prompt = '请比较两个版本的差异';
  const run = await send(prompt, [first, second]);
  await orchestrator.waitForIdle();
  const { stdin } = cliInput(seen[0]!);
  const excerpts = ['初稿采用松石绿', '校样已确认', '封面颜色', '改为湖蓝色'];
  for (const text of [prompt, '第一版.docx', '第二版.docx', ...excerpts]) expect(stdin).toContain(text);
  expect(run.promptText).toBe(prompt);
  const runs = await server.app.inject('/api/agents/' + id + '/runs');
  expect(runs.json()).toMatchObject([{ id: run.id, status: 'succeeded', promptText: prompt }]);
  const history = await server.app.inject('/api/agents/' + id + '/chat');
  expect(history.statusCode).toBe(200);
  expect(history.json().turns[0]).toMatchObject({ content: prompt, role: 'user' });
  for (const text of excerpts) expect(history.body).not.toContain(text);

  await send('你好');
  await orchestrator.waitForIdle();
  const next = cliInput(seen[1]!).stdin;
  for (const text of excerpts) expect(next).not.toContain(text);
  await send('请重新读取刚才上传的两份 Word 文档');
  await orchestrator.waitForIdle();
  expect(seen[2]!.documents).toHaveLength(2);
  for (const text of excerpts) expect(cliInput(seen[2]!).stdin).toContain(text);
  await send('不要重新读取刚才的文档，只讲一下操作步骤。');
  await orchestrator.waitForIdle();
  expect(seen[3]!.attachments).toEqual([]);
  feed.createHumanPost({ body: '@jun 请重新读取刚才的文档' });
  await orchestrator.waitForIdle();
  expect(seen[4]!.attachments).toEqual([]);
  for (const text of excerpts) expect(cliInput(seen[4]!).stdin).not.toContain(text);
});

it('rereads only the latest private document on explicit request within the same segment', async () => {
  const inputs: string[] = [];
  const { send, id, orchestrator } = await setup(async ctx => {
    inputs.push(cliInput(ctx).stdin);
    return { replyText: '好的' };
  });
  await send('请读附件', [await uploadDocx('旧稿.docx', '<w:p><w:r><w:t>旧版字体</w:t></w:r></w:p>')]);
  await orchestrator.waitForIdle();
  await send('请读附件', [await uploadDocx('新稿.docx', '<w:p><w:r><w:t>新版字体</w:t></w:r></w:p>')]);
  await orchestrator.waitForIdle();
  const request = '请重新读取刚才的文档';
  await send(request);
  await orchestrator.waitForIdle();
  expect(inputs[2]).toContain('新版字体');
  expect(inputs[2]).not.toContain('旧版字体');
  await orchestrator.rollover(id);
  await send(request);
  await orchestrator.waitForIdle();
  expect(inputs[3]).toContain(request);
  expect(inputs[3]).not.toMatch(/旧版字体|新版字体/);
});

it('marks only completed private replies unread and acknowledges the latest run exactly once', async () => {
  const { send, id, chat, orchestrator, sse, feed } = await setup(async () => ({ replyText: '完成' }), true);
  const first = await send('一');
  const second = await send('二');
  const snapshot = async () => ChatSummarySchema.array().parse((await server.app.inject('/api/chats')).json())[0]!;
  const read = (runId: string, agentId = id) => server.app.inject({
    method: 'POST', url: '/api/agents/' + agentId + '/chat/read', payload: { runId },
  });
  const events = () => vi.mocked(sse.broadcast).mock.calls.map(([event]) => event);
  const changes = () => events().flatMap(event => event.type === 'chat.unread' ? [event.data] : []);
  expect(await snapshot()).not.toHaveProperty('unreadRunId');
  expect(changes()).toEqual([]);
  server.startRuntime();
  await orchestrator.waitForIdle();
  expect(await snapshot()).toMatchObject({ unreadRunId: second.id, unreadOrPending: false });
  expect(events().slice(-3)).toMatchObject([
    { type: 'run.status', data: { id: second.id, status: 'succeeded' } },
    { type: 'agent.status' },
    { type: 'chat.unread', data: { agentId: id, runId: second.id, unread: true } },
  ]);
  feed.createHumanPost({ body: '@jun 公开问题' });
  await orchestrator.waitForIdle();
  expect((await read('')).statusCode).toBe(400);
  expect((await read(second.id, 'other')).json()).toEqual({ ok: true });
  expect((await read(first.id)).json()).toEqual({ ok: true });
  expect(chat.list()[0]!.unreadRunId).toBe(second.id);
  expect((await read(second.id)).json()).toEqual({ ok: true });
  expect((await read(second.id)).json()).toEqual({ ok: true });
  expect(await snapshot()).not.toHaveProperty('unreadRunId');
  expect(changes()).toEqual([
    { agentId: id, runId: first.id, unread: true },
    { agentId: id, runId: second.id, unread: true },
    { agentId: id, runId: second.id, unread: false },
  ]);
});

it('does not flag failed or cancelled DMs as unread replies', async () => {
  const { send, chat, orchestrator, sse } = await setup(async () => { throw new Error('执行失败'); }, true);
  await send('失败');
  const cancelled = await send('取消');
  await orchestrator.stopRun(cancelled.id);
  server.startRuntime();
  await orchestrator.waitForIdle();
  expect(chat.list()[0]).not.toHaveProperty('unreadRunId');
  expect(sse.broadcast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'chat.unread' }));
});

it('passes each queued DM once, resolves uploads, and keeps private context out of later feed runs', async () => {
  const seen: AdapterRunContext[] = [];
  const { send, id, agents, orchestrator, feed, committed } = await setup(async ctx => {
    seen.push(ctx);
    return { replyText: '收到 ' + ctx.prompt, meta: { model: 'mock' }, evidence: { links: ['example'] } };
  }, true);
  server.db.prepare(`INSERT INTO attachments
    (id, owner_type, original_name, stored_rel_path, mime_type, size_bytes, created_at)
    VALUES ('upload', 'post', 'note.txt', '2026-12/note.txt', 'text/plain', 1, ?)`).run(new Date().toISOString());
  const first = await send('一', ['upload']);
  const next = await send('二');
  server.startRuntime();
  await orchestrator.waitForIdle();
  expect(seen.map(ctx => ctx.prompt)).toEqual(['一', '二']);
  expect(seen[0]!.turns).toEqual([]);
  expect(seen[0]!.attachments[0]).toMatchObject({
    ownerType: 'turn', id: 'upload', localSourcePath: expect.stringContaining(join('uploads', '2026-12', 'note.txt')),
  });
  expect(seen[1]!.turns.map(turn => turn.content)).toEqual(['一', '收到 一']);
  expect(agents.turns(id)).toMatchObject([
    { role: 'user', runId: first.id }, { role: 'user', runId: next.id },
    { role: 'assistant', runId: first.id, meta: { model: 'mock', evidence: { links: ['example'] } } },
    { role: 'assistant', runId: next.id },
  ]);
  expect(committed).toEqual(agents.turns(id));
  expect(agents.get(id).adapterConfig.lastSummary).toBeUndefined();
  expect(feed.list().items).toEqual([]);
  feed.createHumanPost({ body: '@jun 公开问题' });
  await orchestrator.waitForIdle();
  expect(seen[2]!.turns).toEqual([]);
});

it('keeps post-turn plans and the approved, elevated follow-up inside the DM', async () => {
  const seen: AdapterRunContext[] = [];
  const { send, id, agents, orchestrator, feed, approvals } = await setup(async ctx => {
    seen.push(ctx);
    return { replyText: ctx.run.triggerType === 'direct_message' ? JSON.stringify({ needsApproval: plan }) : '已完成' };
  });
  const run = await send('请修改');
  await orchestrator.waitForIdle();
  const card = approvals.forRun(run.id)!;
  expect(card).toMatchObject({ ...plan, postId: null, commentId: null, status: 'pending' });
  expect((await server.app.inject('/api/chats')).json()).toMatchObject([
    { pendingApprovals: 1, unreadOrPending: true, activeRuns: [{ id: run.id, status: 'awaiting_approval' }] },
  ]);
  expect((await server.app.inject('/api/agents/' + id + '/chat')).json().approvals).toEqual([card]);
  expect(feed.list().items).toHaveLength(0);
  expect(feed.getAttentionCount()).toBe(0);
  approvals.decide(card.id, 'approved', '先备份');
  expect(server.services.chat.list()[0]).not.toHaveProperty('unreadRunId');
  await orchestrator.waitForIdle();
  expect(seen[1]).toMatchObject({
    run: { triggerType: 'approval_followup', postId: null, triggerCommentId: null },
    permissionMode: 'trust_workspace', attachments: [], prompt: expect.stringContaining('先备份'),
  });
  expect(agents.runs(id).map(item => item.status)).toEqual(['succeeded', 'succeeded']);
  expect(agents.turns(id).at(-1)).toMatchObject({ role: 'assistant', content: '已完成' });
  expect((await server.app.inject('/api/chats')).json()).toMatchObject([
    { pendingApprovals: 0, unreadOrPending: false, unreadRunId: seen[1]!.run.id, activeRuns: [] },
  ]);
  expect(agents.get(id).adapterConfig.lastSummary).toBeUndefined();
  expect(feed.list().items).toHaveLength(0);
});

it('broadcasts a committed system turn on DM rejection and never queues a follow-up', async () => {
  const { send, id, agents, orchestrator, feed, approvals, committed } = await setup(async () =>
    ({ replyText: '等待审批', needsApproval: plan }));
  const run = await send('请修改');
  await orchestrator.waitForIdle();
  const card = approvals.forRun(run.id)!;
  approvals.decide(card.id, 'rejected', '取消修改');
  await orchestrator.waitForIdle();
  expect(committed.at(-1)).toMatchObject({ role: 'system', runId: run.id, content: expect.stringContaining('取消修改') });
  expect(committed).toEqual(agents.turns(id));
  expect(agents.runs(id)).toMatchObject([{ status: 'succeeded', postId: null }]);
  expect(server.services.chat.list()[0]).not.toHaveProperty('unreadRunId');
  expect(feed.list().items).toHaveLength(0);
});

it('retains never-started cancelled turns for display but excludes them from model input', async () => {
  const inputs: string[][] = [];
  const { send, id, orchestrator, chat } = await setup(async ctx => {
    inputs.push(ctx.turns.map(turn => turn.content));
    return { replyText: '好的' };
  }, true);
  await send('先看这里');
  const cancelled = await send('取消这个请求');
  await orchestrator.stopRun(cancelled.id);
  server.startRuntime();
  await orchestrator.waitForIdle();
  await send('还有呢');
  await orchestrator.waitForIdle();
  expect(inputs).toEqual([[], ['先看这里', '好的']]);
  expect(chat.detail(id).turns.map(turn => turn.content)).toContain('取消这个请求');
});

it('keeps a distinct final DM plan pending after an earlier live request was resolved', async () => {
  const { send, id, chat, orchestrator, approvals, feed } = await setup(async ctx => {
    await ctx.requestApproval!({ ...plan, title: '读取目录' }, ctx.signal);
    return { replyText: '请确认下一步', needsApproval: plan };
  });
  const run = await send('先查看再提方案');
  await vi.waitFor(() => expect(approvals.forRun(run.id)?.status).toBe('pending'));
  approvals.decide(approvals.forRun(run.id)!.id, 'approved');
  await orchestrator.waitForIdle();
  expect(chat.detail(id).approvals).toMatchObject([
    { title: '读取目录', status: 'approved', postId: null },
    { title: plan.title, status: 'pending', postId: null },
  ]);
  expect(chat.list()[0]!.pendingApprovals).toBe(1);
  expect(feed.list().items).toEqual([]);
});

it('keeps both sides of each hosted DM in the same segment across asynchronous rollovers', async () => {
  const { send, id, orchestrator, chat } = await setup(async () => ({ replyText: '回答' }), true);
  const rolling = orchestrator.rollover(id);
  expect(() => chat.send(id, { body: '切段时' })).toThrow(/切段/);
  await rolling;
  await send('切段后');
  await expect(orchestrator.rollover(id)).rejects.toThrow(/排队/);
  server.startRuntime();
  await orchestrator.waitForIdle();
  expect(chat.detail(id).turns).toMatchObject([
    { role: 'system', segmentIndex: 2 }, { role: 'user', segmentIndex: 2 }, { role: 'assistant', segmentIndex: 2 },
  ]);
});
