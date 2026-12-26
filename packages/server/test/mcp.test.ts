import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server.js';
import type { AdapterRunContext } from '../src/adapters/agentAdapter.js';

let server: Awaited<ReturnType<typeof createApp>>;
let scope: NonNullable<AdapterRunContext['mcp']>;
let finish: () => void;
let agentId: string;
let replyText: string;

beforeEach(async () => {
  replyText = '计划已提交';
  const gate = new Promise<void>(resolve => { finish = resolve; });
  server = await createApp({ dbPath: ':memory:', port: 0, adapters: { claude_code: {
    run: async ctx => {
      scope = ctx.mcp!;
      await Promise.race([gate, new Promise<void>(resolve => {
        ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      })]);
      return { replyText };
    },
  } } });
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  agentId = server.services.agents.create({
    displayName: 'cli', adapterType: 'claude_code', workspacePath: process.cwd(), permissionMode: 'safe_approval',
  }).agent.id;
});
afterEach(async () => { finish(); await server.close(); });

const rpc = (method: string, params = {}, id: number | undefined = 1) => ({ jsonrpc: '2.0', method, params, id });
function send(body: unknown, token = scope.token, headers: Record<string, string> = {}) {
  return fetch(scope.url, { method: 'POST', headers: { authorization: 'Bearer ' + token,
    accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
async function call(name: string, args: object) {
  const response = await send(rpc('tools/call', { name, arguments: args }));
  expect(response.status).toBe(200);
  const data = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
  return data.result;
}

it('scopes MCP to an active run, negotiates tools, attaches evidence and records one approval', async () => {
  const { agents, feed, orchestrator } = server.services;
  const created = vi.spyOn(server.services.sse, 'broadcast');
  await server.app.inject({ method: 'POST', url: '/api/agents/' + agentId + '/report' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  expect((await send(rpc('tools/list'), 'wrong')).status).toBe(401);
  await server.setLanEnabled(true);
  const remote = await server.app.inject({ url: '/mcp', method: 'POST', remoteAddress: '192.168.3.4',
    headers: { authorization: 'Bearer ' + scope.token }, payload: rpc('tools/list') });
  expect(remote.statusCode).toBe(403);
  expect((await send(rpc('tools/list'), scope.token, { origin: 'https://other.test' })).status).toBe(403);
  const init = await send(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }));
  expect(await init.json()).toMatchObject({ result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } });
  expect((await send({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
  expect(await (await send(rpc('tools/list'))).json()).toMatchObject({ result: { tools: [
    { name: 'post_feed_update' }, { name: 'attach_evidence' }, { name: 'request_human_approval' },
  ] } });
  const postResult = await call('post_feed_update', { body: '进度 @cli', evidence: { links: ['a'] } });
  const { postId } = JSON.parse(postResult.content[0]!.text);
  expect(feed.getPost(postId)).toMatchObject({ authorAgentId: agentId, source: 'mcp' });
  await call('attach_evidence', { postId, evidence: { links: ['b'], filesChanged: ['config.ts'] } });
  expect(feed.getPost(postId).evidence).toEqual({ links: ['a', 'b'], filesChanged: ['config.ts'] });
  expect(server.services.search.search('config.ts')[0]!.postId).toBe(postId);
  const unrelated = feed.createHumanPost({ body: 'private' });
  expect((await call('attach_evidence', { postId: unrelated.id, evidence: { logs: 'bad' } })).isError).toBe(true);
  const plan = { title: '权限', planSummary: '允许写入', postId };
  await call('request_human_approval', plan);
  await call('request_human_approval', plan);
  expect(server.db.prepare('SELECT agent_id,post_id,status FROM approval_requests').all())
    .toEqual([{ agent_id: agentId, post_id: postId, status: 'pending' }]);
  finish();
  await orchestrator.waitForIdle();
  expect(agents.get(agentId).runtimeStatus).toBe('awaiting_approval');
  expect(agents.runs(agentId)).toMatchObject([{ status: 'awaiting_approval', postId }]);
  expect(created.mock.calls.filter(([event]) => event.type === 'approval.created')).toHaveLength(1);
  expect((await send(rpc('tools/list'))).status).toBe(401);
});

it('keeps MCP replies inside the triggering thread and permits evidence on the scoped comment', async () => {
  const { feed, agents, orchestrator } = server.services;
  const post = feed.createHumanPost({ body: '@cli 处理' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const posted = await call('post_feed_update', { body: '部分完成' });
  const { commentId } = JSON.parse(posted.content[0]!.text);
  await call('attach_evidence', { commentId, evidence: { artifacts: ['result.txt'] } });
  await call('request_human_approval', { title: '执行', planSummary: '更新文件' });
  finish();
  await orchestrator.waitForIdle();
  expect(feed.list().items).toHaveLength(1);
  expect(feed.getPost(post.id).comments[0]).toMatchObject({ id: commentId, evidence: { artifacts: ['result.txt'] } });
  expect(agents.runs(agentId)).toHaveLength(1);
});

it('stages tool updates and approvals for a DM without replacing the final answer or creating a post', async () => {
  const { agents, approvals, feed, orchestrator } = server.services;
  const response = await server.app.inject({
    method: 'POST', url: '/api/agents/' + agentId + '/messages', payload: { body: '请检查' },
  });
  expect(response.statusCode).toBe(201);
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const update = await call('post_feed_update', { body: '检查中' });
  const { postId } = JSON.parse(update.content[0]!.text);
  await call('attach_evidence', { postId, evidence: { filesChanged: ['note.txt'] } });
  const plan = await call('request_human_approval', { postId, title: '确认', planSummary: '修改文件' });
  const { approvalId } = JSON.parse(plan.content[0]!.text);
  expect(feed.list().items).toHaveLength(0);
  finish();
  await orchestrator.waitForIdle();
  expect(agents.turns(agentId).at(-1)).toMatchObject({
    role: 'assistant', content: '计划已提交', meta: { evidence: { filesChanged: ['note.txt'] } },
  });
  expect(approvals.forRun(response.json().run.id)).toMatchObject({ id: approvalId, postId: null, status: 'pending' });
  expect(feed.list().items).toHaveLength(0);
});

it('expires a stopped run’s outstanding approval before the workspace can change', async () => {
  const { feed, agents } = server.services;
  const [run] = feed.createHumanPost({ body: '@cli plan' }).activeRuns;
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const plan = await call('request_human_approval', { title: 'review', planSummary: 'change a file' });
  const { approvalId } = JSON.parse(plan.content[0]!.text);
  await server.app.inject({ method: 'POST', url: '/api/runs/' + run!.id + '/stop' });
  expect(agents.get(agentId).runtimeStatus).toBe('idle');
  agents.update(agentId, { workspacePath: join(process.cwd(), 'src') });
  const decision = await server.app.inject({ method: 'POST', url: '/api/approvals/' + approvalId + '/approve' });
  expect(decision.statusCode).toBe(409);
  expect(agents.runs(agentId)).toMatchObject([{ status: 'cancelled' }]);
});

it.each([true, false])('publishes scheduled MCP content only after the silence decision (silent=%s)', async silent => {
  const { feed, orchestrator, agents } = server.services;
  replyText = silent ? '[NO_UPDATE]' : '定时简报';
  orchestrator.enqueueRun({ agentId, triggerType: 'cron', promptText: '检查更新' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const result = await call('post_feed_update', { body: '定时简报', category: 'info' });
  const { postId } = JSON.parse(result.content[0]!.text);
  await call('attach_evidence', { postId, evidence: { links: ['source'] } });
  expect(feed.list().items).toHaveLength(0);
  finish();
  await orchestrator.waitForIdle();
  if (silent) {
    expect(agents.runs(agentId)[0]!.status).toBe('skipped_no_update');
    expect(feed.list().items).toHaveLength(0);
  } else {
    expect(feed.list().items).toMatchObject([{
      id: postId, source: 'cron', body: '定时简报', category: 'info', evidence: { links: ['source'] },
    }]);
  }
});

it('reserves one approval for a catch-up and links it to the final briefing', async () => {
  const { feed, orchestrator, agents } = server.services;
  orchestrator.enqueueRun({ agentId, triggerType: 'cron_catch_up', promptText: '检查更新' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const result = await call('request_human_approval', { title: '定时任务', planSummary: '更新文件' });
  const { postId, approvalId } = JSON.parse(result.content[0]!.text);
  finish();
  await orchestrator.waitForIdle();
  expect(feed.getPost(postId)).toMatchObject({
    source: 'cron', approvalRequests: [{ id: approvalId, status: 'pending', planSummary: '更新文件' }],
  });
  expect(agents.runs(agentId)[0]!.status).toBe('awaiting_approval');
});

it('bridges newline-delimited stdio including notifications without leaking the token', async () => {
  const { agents, feed } = server.services;
  feed.createHumanPost({ body: '@cli bridge' });
  await vi.waitFor(() => expect(agents.get(agentId).runtimeStatus).toBe('running'));
  const bridge = spawn(process.execPath, ['--import', 'tsx', join(process.cwd(), 'src/mcp/stdioServer.ts')], {
    env: { ...process.env, Z_MCP_URL: scope.url, Z_MCP_TOKEN: scope.token },
    windowsHide: true,
  });
  let output = '';
  bridge.stdout.on('data', chunk => { output += chunk; });
  const closed = once(bridge, 'close');
  bridge.stdin.end([
    rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
    { jsonrpc: '2.0', method: 'notifications/initialized' }, rpc('tools/list', {}, 2),
  ].map(message => JSON.stringify(message)).join('\n') + '\n');
  expect((await closed)[0]).toBe(0);
  expect(output).not.toContain(scope.token);
  expect(output.trim().split(/\r?\n/).map(line => JSON.parse(line))).toMatchObject([
    { id: 1, result: { serverInfo: { name: 'z' } } }, { id: 2, result: { tools: expect.any(Array) } },
  ]);
});
