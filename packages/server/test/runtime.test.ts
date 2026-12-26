import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server.js';
import type { AdapterRunContext, AgentAdapter } from '../src/adapters/agentAdapter.js';
import { openDatabase } from '../src/db/database.js';
import { AgentService } from '../src/services/agentService.js';
import { FeedService } from '../src/services/feedService.js';
import { SseHub } from '../src/services/sseHub.js';
import * as gitEvidence from '../src/utils/gitEvidence.js';
import { noLocalProviders } from './noLocalProviders.js';

let server: Awaited<ReturnType<typeof createApp>>;
let dir: string | undefined;
afterEach(async () => {
  await server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

async function setup(run: AgentAdapter['run']) {
  server = await createApp({ dbPath: ':memory:', adapters: { codex_cli: { run } } });
  const { agents } = server.services;
  const create = (displayName: string) => agents.create({ displayName, adapterType: 'codex_cli', workspacePath: process.cwd() }).agent.id;
  return { ...server.services, a: create('a'), b: create('b') };
}

function hold(ctx: AdapterRunContext) {
  return new Promise<void>((resolve, reject) => {
    ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
    releases.set(ctx.run.promptText, resolve);
  });
}
const releases = new Map<string, () => void>();
afterEach(() => releases.clear());

it.each(['pi_rpc', 'acp', 'claude_code', 'codex_cli'] as const)(
  'runs %s inside WSL without Windows Git or loopback MCP, persisting the bound session', async adapterType => {
    const snapshot = vi.spyOn(gitEvidence, 'snapshotGit').mockResolvedValue(undefined);
    const seen: AdapterRunContext[] = [];
    const run = async (ctx: AdapterRunContext) => {
      seen.push(ctx);
      ctx.onSessionRef?.('linux-session');
      return { replyText: 'ok' };
    };
    try {
      server = await createApp({ dbPath: ':memory:', adapters: { [adapterType]: { run } } });
      const { agents, orchestrator } = server.services;
      const { agent } = agents.create({
        displayName: 'WSL', adapterType, workspacePath: '/home/me/proj', permissionMode: 'trust_workspace',
        adapterConfig: { wslDistro: 'Ubuntu', ...(adapterType === 'acp' && { providerId: 'codebuddy' as const }) },
      });
      orchestrator.enqueueRun({ agentId: agent.id, triggerType: 'progress_report', promptText: 'report' });
      await orchestrator.waitForIdle();
      expect(agents.runs(agent.id)[0]).toMatchObject({ status: 'succeeded' });
      expect(seen[0]!.agent.workspacePath).toBe('/home/me/proj');
      expect(seen[0]!.mcp).toBeUndefined();
      expect(snapshot).not.toHaveBeenCalled();
      expect(agents.get(agent.id).sessionRef).toBe('linux-session');
    } finally {
      snapshot.mockRestore();
    }
  },
);

it('runs one FIFO per agent, overlaps agents and never routes agent-authored mentions', async () => {
  const started: string[] = [];
  const { feed, agents, orchestrator, a, b } = await setup(async ctx => {
    started.push(ctx.run.promptText);
    await hold(ctx);
    return { replyText: '@a @b done' };
  });
  const posts = ['@a 1', '@a 2', '@b 3'].map(body => feed.createHumanPost({ body }));
  // Independent agents may finish their Git snapshots in either order.
  await vi.waitFor(() => expect([...started].sort()).toEqual(['@a 1', '@b 3']));
  expect(agents.get(a).runtimeStatus).toBe('running');
  expect(agents.get(b).runtimeStatus).toBe('running');
  expect(agents.runs(a).map(run => run.status)).toEqual(['queued', 'running']);
  releases.get('@a 1')!();
  await vi.waitFor(() => expect(started).toHaveLength(3));
  expect(started[2]).toBe('@a 2');
  releases.get('@a 2')!();
  releases.get('@b 3')!();
  await orchestrator.waitForIdle();
  expect(agents.runs(a).map(run => run.status)).toEqual(['succeeded', 'succeeded']);
  expect(agents.runs(b)).toHaveLength(1);
  expect(feed.list().items).toHaveLength(3);
  for (const post of posts) {
    expect(feed.getPost(post.id).comments).toMatchObject([{ body: '@a @b done', runId: post.activeRuns[0]!.id }]);
  }
});

it('supplies the original post, relay comment and resolved attachments, persisting bounded logs and turns', async () => {
  let observed: AdapterRunContext | undefined;
  const { feed, agents, orchestrator, sse, a, b } = await setup(async ctx => {
    observed = ctx;
    ctx.onStep('read file');
    ctx.onLog('文'.repeat(40_000));
    ctx.onLog(' end');
    return { replyText: '[NO_UPDATE]', meta: { model: 'mock' } };
  });
  const events = vi.spyOn(sse, 'broadcast');
  const now = new Date().toISOString();
  server.db.prepare(`INSERT INTO attachments
    (id, owner_type, original_name, stored_rel_path, mime_type, size_bytes, created_at)
    VALUES ('file', 'post', 'example.txt', '2026-12/example.txt', 'text/plain', 1, ?)`).run(now);
  const post = feed.createAgentPost(a, { body: 'Original project', attachmentIds: ['file'] });
  const comment = feed.createHumanComment(post.id, { body: '@b please take over' });
  await orchestrator.waitForIdle();
  expect(observed!.prompt).toContain('Original project');
  expect(observed!.prompt).toContain('@b please take over');
  expect(observed!.attachments[0]!.localSourcePath).toContain(join('uploads', '2026-12', 'example.txt'));
  const [run] = agents.runs(b);
  expect(run).toMatchObject({ status: 'succeeded', currentStep: 'read file' });
  expect(Buffer.byteLength(run!.logTail)).toBeLessThanOrEqual(32768);
  expect(run!.logTail.endsWith(' end')).toBe(true);
  expect(events.mock.calls.some(([event]) => event.type === 'run.log' && event.data.chunk.includes(' end'))).toBe(true);
  expect(agents.turns(b)).toMatchObject([
    { role: 'user', attachments: [{ id: 'file', localSourcePath: null }] },
    { role: 'assistant', content: '[NO_UPDATE]', meta: { model: 'mock' } },
  ]);
  expect(feed.getPost(post.id).comments[1]).toMatchObject({ body: '[NO_UPDATE]', parentCommentId: comment.id });
  expect(agents.runs(a)).toHaveLength(0);
});

it('stops queued and active work independently and clears all remaining work on agent stop', async () => {
  const { feed, agents, orchestrator, a } = await setup(async ctx => {
    await hold(ctx);
    return { replyText: 'late' };
  });
  const runs = [1, 2, 3, 4].map(n => feed.createHumanPost({ body: '@a ' + n }).activeRuns[0]!);
  const stop = (url: string) => server.app.inject({ method: 'POST', url });
  await vi.waitFor(() => expect(releases.has('@a 1')).toBe(true));
  await stop('/api/runs/' + runs[1]!.id + '/stop');
  expect(agents.runs(a)[2]!.status).toBe('cancelled');
  await stop('/api/runs/' + runs[0]!.id + '/stop');
  await vi.waitFor(() => expect(releases.has('@a 3')).toBe(true));
  expect(releases.has('@a 2')).toBe(false);
  await stop('/api/agents/' + a + '/stop');
  await orchestrator.waitForIdle();
  expect(agents.runs(a).map(r => r.status)).toEqual(Array(4).fill('cancelled'));
  expect(agents.get(a).runtimeStatus).toBe('idle');
  expect(feed.list().items.every(post => post.comments.length === 0)).toBe(true);
});

it('records failures, runs the next report and rejects archived reports', async () => {
  let calls = 0;
  const { agents, orchestrator, feed, a, b } = await setup(async () => {
    if (++calls === 1) throw new Error('broken fixture');
    return { replyText: 'manual progress' };
  });
  const events = vi.spyOn(server.services.sse, 'broadcast');
  const report = (id: string) => server.app.inject({ method: 'POST', url: '/api/agents/' + id + '/report' });
  expect((await report(a)).statusCode).toBe(202);
  await orchestrator.waitForIdle();
  expect(agents.runs(a)[0]).toMatchObject({ status: 'failed', errorMessage: 'broken fixture' });
  expect(events).toHaveBeenCalledWith({ type: 'notifications.updated', data: { unreadCount: 1, pendingApprovalCount: 0 } });
  expect(server.services.notifications.list('mentions').items).toMatchObject([{ kind: 'run_failed', href: '/agents/' + a }]);
  expect(agents.get(a).runtimeStatus).toBe('error');
  await report(a);
  await orchestrator.waitForIdle();
  expect(agents.get(a)).toMatchObject({ runtimeStatus: 'idle', adapterConfig: { lastSummary: 'manual progress' } });
  expect(feed.list().items).toMatchObject([{ source: 'progress_report', body: 'manual progress' }]);
  agents.setLifecycle(b, 'archived');
  expect((await report(b)).statusCode).toBe(409);
});

it('marks stale work interrupted, resets agent state and resumes queued work on startup', async () => {
  dir = mkdtempSync(join(process.cwd(), '.test-crash-'));
  const dbPath = join(dir, 'test.sqlite');
  const db = openDatabase(dbPath);
  const sse = new SseHub();
  const agents = new AgentService(db, sse);
  const feed = new FeedService(db, agents, sse);
  const { agent } = agents.create({ displayName: 'a', adapterType: 'codex_cli', workspacePath: process.cwd() });
  const post = feed.createHumanPost({ body: '@a interrupted' });
  db.prepare(`INSERT INTO approval_requests (id,agent_id,post_id,run_id,title,plan_summary,created_at)
    VALUES ('interrupted',?,?,?,'plan','work',?)`).run(agent.id, post.id, post.activeRuns[0]!.id, new Date().toISOString());
  db.exec("UPDATE agent_runs SET status='running'; UPDATE agents SET runtime_status='running'");
  const other = agents.create({ displayName: 'b', adapterType: 'codex_cli', workspacePath: process.cwd() }).agent;
  feed.createHumanPost({ body: '@b resume' });
  db.close();
  server = await createApp({
    dbPath, providerOptions: noLocalProviders, adapters: { codex_cli: { run: async () => ({ replyText: 'recovered' }) } },
  });
  await server.services.orchestrator.waitForIdle();
  expect(server.services.agents.runs(agent.id)[0]).toMatchObject({
    postId: post.id, status: 'failed', errorMessage: '服务重启，上次运行已中断',
  });
  expect(server.services.agents.get(agent.id).runtimeStatus).toBe('idle');
  expect(server.services.approvals.forRun(post.activeRuns[0]!.id)?.status).toBe('rejected');
  expect(server.services.agents.runs(other.id)[0]!.status).toBe('succeeded');
});

it('skips archived queued jobs without starting a worker or emitting running state', async () => {
  const { agents, feed, orchestrator, a, sse } = await setup(async () => ({ replyText: 'unexpected' }));
  const events = vi.spyOn(sse, 'broadcast');
  feed.createHumanPost({ body: '@a held' });
  agents.setLifecycle(a, 'archived');
  await orchestrator.waitForIdle();
  expect(agents.turns(a)).toHaveLength(0);
  expect(agents.runs(a)).toMatchObject([{ status: 'cancelled', startedAt: null }]);
  expect(events.mock.calls.some(([e]) => e.type === 'run.status' && e.data.status === 'running')).toBe(false);
});

it('rotates CLI context only between runs and retains historical feed and turns', async () => {
  const requests: AdapterRunContext[] = [];
  server = await createApp({ dbPath: ':memory:', adapters: { codex_cli: { run: async ctx => {
    requests.push(ctx);
    ctx.onSessionRef?.('session-' + requests.length);
    if (requests.length === 1) await hold(ctx);
    return { replyText: 'version ' + requests.length };
  } } } });
  const { agents, feed, orchestrator } = server.services;
  const { agent } = agents.create({ displayName: 'a', adapterType: 'codex_cli', workspacePath: process.cwd() });
  const roll = () => server.app.inject({ method: 'POST', url: '/api/agents/' + agent.id + '/rollover' });
  const post = feed.createHumanPost({ body: '@a original' });
  await vi.waitFor(() => expect(agents.get(agent.id).sessionRef).toBe('session-1'));
  expect((await roll()).statusCode).toBe(409);
  releases.get('@a original')!();
  await orchestrator.waitForIdle();
  expect((await roll()).json()).toMatchObject({ sessionRef: null, segmentIndex: 2, rolloverSummary: expect.stringContaining('version 1') });
  expect(feed.getPost(post.id).comments[0]!.body).toBe('version 1');
  feed.createHumanPost({ body: '@a next' });
  await orchestrator.waitForIdle();
  expect(requests[1]!.agent.sessionRef).toBeNull();
  expect(requests[1]!.turns).toMatchObject([{ role: 'system', segmentIndex: 2 }]);
  expect(agents.turns(agent.id).map(t => t.segmentIndex)).toEqual([1, 1, 2, 2, 2]);
});

it('stops a live mock CLI process via the HTTP stop endpoint', async () => {
  dir = mkdtempSync(join(process.cwd(), '.test-cli-stop-'));
  const fixture = join(dir, 'mock.cjs');
  writeFileSync(fixture, `console.log(JSON.stringify({ type: 'thread.started', thread_id: String(process.pid) }));
    setInterval(() => {}, 1000);`);
  const { CodexCliAdapter } = await import('../src/adapters/codexCliAdapter.js');
  server = await createApp({ dbPath: ':memory:', adapters: { codex_cli: new CodexCliAdapter({ executable: fixture }) } });
  const { agents, orchestrator, feed } = server.services;
  const { agent } = agents.create({ displayName: 'cli', adapterType: 'codex_cli', workspacePath: dir });
  const post = feed.createHumanPost({ body: '@cli go' });
  await vi.waitFor(() => expect(agents.get(agent.id).sessionRef).toMatch(/^\d+$/), { timeout: 4000 });
  const pid = Number(agents.get(agent.id).sessionRef);
  await server.app.inject({ method: 'POST', url: '/api/runs/' + post.activeRuns[0]!.id + '/stop' });
  await orchestrator.waitForIdle();
  expect(agents.runs(agent.id)[0]!.status).toBe('cancelled');
  expect(() => process.kill(pid, 0)).toThrow();
});

it('drops a provisional Claude session after a launch failure and starts fresh on retry', async () => {
  dir = mkdtempSync(join(process.cwd(), '.test-claude-retry-'));
  const fixture = join(dir, 'claude.cjs');
  const { ClaudeCodeAdapter } = await import('../src/adapters/claudeCodeAdapter.js');
  server = await createApp({ dbPath: ':memory:', adapters: {
    claude_code: new ClaudeCodeAdapter({ executable: fixture, tempDir: dir }),
  } });
  const { agents, orchestrator, feed } = server.services;
  const { agent } = agents.create({ displayName: 'cli', adapterType: 'claude_code', workspacePath: dir });
  feed.createHumanPost({ body: '@cli first' });
  await orchestrator.waitForIdle();
  expect(agents.runs(agent.id)[0]!.status).toBe('failed');
  expect(agents.get(agent.id).sessionRef).toBeNull();
  writeFileSync(fixture, `const option = process.argv.indexOf('--session-id');
    if (option < 0) process.exit(1);
    console.log(JSON.stringify({type:'result', session_id:process.argv[option+1], result:'started'}));`);
  feed.createHumanPost({ body: '@cli retry' });
  await orchestrator.waitForIdle();
  expect(agents.runs(agent.id)[0]!.status).toBe('succeeded');
  expect(agents.get(agent.id).sessionRef).toBeTruthy();
});

it('cancels the active run on close and preserves queued work until the next startup', async () => {
  dir = mkdtempSync(join(process.cwd(), '.test-runtime-close-'));
  server = await createApp({ dataDir: dir, providerOptions: noLocalProviders, adapters: { codex_cli: { run: async ctx => {
    await hold(ctx);
    return { replyText: 'late' };
  } } } });
  const { agents, feed } = server.services;
  const { agent } = agents.create({ displayName: 'a', adapterType: 'codex_cli', workspacePath: process.cwd() });
  feed.createHumanPost({ body: '@a active' });
  feed.createHumanPost({ body: '@a queued' });
  await vi.waitFor(() => expect(releases.has('@a active')).toBe(true));
  await server.app.close();
  expect(server.db.isOpen).toBe(false);
  server = await createApp({
    dataDir: dir, providerOptions: noLocalProviders, adapters: { codex_cli: { run: async () => ({ replyText: 'resumed' }) } },
  });
  await server.services.orchestrator.waitForIdle();
  expect(server.services.agents.runs(agent.id)).toMatchObject([
    { status: 'succeeded', promptText: '@a queued' }, { status: 'cancelled', promptText: '@a active' },
  ]);
});
