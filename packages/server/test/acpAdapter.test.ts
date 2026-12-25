import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Agent, CreateAgentInput } from '@z/shared';
import { AcpAdapter } from '../src/adapters/acpAdapter.js';
import type { AdapterRunContext } from '../src/adapters/agentAdapter.js';
import { createApp } from '../src/server.js';
import * as acpFiles from '../src/utils/acpFiles.js';
import * as wsl from '../src/utils/wsl.js';
import { noLocalProviders } from './noLocalProviders.js';

const fixture = fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url));
let server: Awaited<ReturnType<typeof createApp>>;
let root: string, repo: string;
const file = (dir = repo) => join(dir, 'note.txt');
beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.test-acp-'));
  repo = join(root, 'repo');
  await mkdir(repo);
  await writeFile(file(), 'original\n');
  server = await createApp({ dbPath: ':memory:', dataDir: join(root, 'app'), port: 0 });
});
afterEach(async () => {
  await server.close();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
});

function initGit() {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=a@example.invalid',
    '-c', 'commit.gpgSign=false', ...args], { cwd: repo, windowsHide: true, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  git('add', 'note.txt');
  git('commit', '-qm', 'initial');
}
async function create(input: Partial<CreateAgentInput> = {}): Promise<Agent> {
  const response = await server.app.inject({ method: 'POST', url: '/api/agents', payload: {
    displayName: 'Bolt', handle: 'bolt', adapterType: 'acp', workspacePath: repo,
    adapterConfig: { command: process.execPath, args: [fixture] }, ...input,
  } });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().agent;
}
function post(url: string) {
  return server.app.inject({ method: 'POST', url: '/api/' + url });
}
function start(action: string) {
  return server.services.feed.createHumanPost({ body: '@bolt ' + action });
}
async function turn(id: string, action: string) {
  const original = start(action);
  await server.services.orchestrator.waitForIdle();
  const [run] = server.services.agents.runs(id);
  expect(run?.status, run?.errorMessage ?? run?.logTail).toBe('succeeded');
  return server.services.feed.getPost(original.id).comments[0]!;
}
async function pending(agentId: string) {
  return vi.waitFor(() => {
    const run = server.services.agents.runs(agentId)[0]!;
    expect(run.status, run.errorMessage ?? run.logTail).toBe('awaiting_approval');
    expect(run.finishedAt).toBeNull();
    expect(server.services.agents.get(agentId).runtimeStatus).toBe('awaiting_approval');
    const card = server.services.approvals.forRun(run.id)!;
    expect(card).toMatchObject({ runId: run.id, postId: run.postId, status: 'pending' });
    return card;
  }, { timeout: 8_000, interval: 20 });
}
function pid(text: string) {
  const match = text.match(/pid=(\d+)/);
  expect(match, text).toBeTruthy();
  return Number(match![1]);
}
function gone(id: number) {
  return vi.waitFor(() => expect(() => process.kill(id, 0)).toThrow(), { timeout: 3000 });
}

async function wslContext(): Promise<AdapterRunContext> {
  const { agent } = server.services.agents.create({
    displayName: 'WSL', adapterType: 'acp', workspacePath: repo,
    adapterConfig: { command: process.execPath, args: [fixture] },
  });
  const peer = fileURLToPath(new URL('./fixtures/mock-wsl-acp.mjs', import.meta.url));
  const launch = wsl.wslSpawnArgs;
  vi.spyOn(wsl, 'resolveWslCommand').mockImplementation(async (_distro, bin, args) => ['/opt/bin/' + bin, args]);
  vi.spyOn(wsl, 'wslSpawnArgs').mockImplementation((...args) => ({
    file: process.execPath, args: [peer, ...launch(...args).args],
  }));
  return {
    agent: {
      ...agent, workspacePath: '/home/me/repo',
      adapterConfig: { ...agent.adapterConfig, providerId: 'antigravity', wslDistro: 'Ubuntu', model: 'model & name' },
    },
    run: {
      id: 'run', agentId: agent.id, triggerType: 'progress_report', status: 'running', postId: null,
      triggerCommentId: null, promptText: '', logTail: '', currentStep: '', errorMessage: null,
      permissionOverride: null, startedAt: null, finishedAt: null, createdAt: agent.createdAt,
    },
    prompt: 'inspect', attachments: [], permissionMode: 'safe_approval', turns: [],
    mcp: { url: 'http://127.0.0.1:1234/mcp', token: 'secret' },
    onLog: vi.fn(), onStep: vi.fn(), signal: new AbortController().signal,
  };
}

it.each([
  ['antigravity', 'agy', '--model', 'acp'],
  ['codebuddy', 'codebuddy', '--model', '--acp'],
  ['kimi_code', 'kimi', '-m', 'acp'],
] as const)('launches %s with manifest model flags and no Windows fs or MCP for a WSL home', async (id, bin, flag, subcommand) => {
  const ctx = await wslContext();
  ctx.agent.adapterConfig.providerId = id;
  const adapter = new AcpAdapter();
  try {
    const result = await adapter.run(ctx);
    expect(JSON.parse(result.replyText)).toEqual({
      argv: ['-d', 'Ubuntu', '--cd', '/home/me/repo', '--exec', '/opt/bin/' + bin, flag, 'model & name', subcommand],
      cwd: '/home/me/repo', mcpServers: [], fs: false, read: 'blocked', write: 'blocked',
    });
    expect(ctx.onLog).not.toHaveBeenCalledWith(expect.stringContaining('wsl:'));
  } finally {
    await adapter.closeAll();
  }
});

it('maps WSL session/load, read and approved write paths between Linux and a Windows checkout', async () => {
  const ctx = await wslContext();
  ctx.agent.workspacePath = 'E:\\工作\\repo';
  ctx.agent.sessionRef = 'stored-id';
  ctx.requestApproval = vi.fn(async () => 'approved' as const);
  const read = vi.spyOn(acpFiles, 'readAcpFile').mockResolvedValue({ content: 'original' });
  const write = vi.spyOn(acpFiles, 'writeAcpFile').mockResolvedValue();
  const adapter = new AcpAdapter();
  try {
    const result = await adapter.run(ctx);
    expect(result.sessionRef).toBe('stored-id');
    expect(JSON.parse(result.replyText)).toMatchObject({
      cwd: '/mnt/e/工作/repo', fs: true, read: 'original', write: 'ok', mcpServers: [],
    });
    expect(read).toHaveBeenCalledWith(ctx.agent.workspacePath, expect.objectContaining({ path: 'E:\\工作\\repo\\note.txt' }),
      expect.any(AbortSignal));
    expect(write).toHaveBeenCalledWith(ctx.agent.workspacePath, expect.objectContaining({ path: 'E:\\工作\\repo\\note.txt' }),
      expect.any(AbortSignal));
  } finally {
    await adapter.closeAll();
  }
});

it('recognizes a split Antigravity region refusal only on turns without tools', async () => {
  const ctx = await wslContext();
  const adapter = new AcpAdapter();
  try {
    await expect(adapter.run({ ...ctx, prompt: 'region' })).rejects.toThrow(
      'Antigravity 当前地区不可用（#3501），请检查代理出口地区或账号资格',
    );
    await expect(adapter.run({ ...ctx, prompt: 'reject region' })).rejects.toThrow('Antigravity 当前地区不可用（#3501）');
    await expect(adapter.run({ ...ctx, prompt: 'tool region' })).resolves.toMatchObject({ replyText: 'error #3501' });
  } finally {
    await adapter.closeAll();
  }
}, 10_000);

it('replaces legacy agy launch arguments with the official model and ACP flags', async () => {
  const ctx = await wslContext();
  ctx.agent.adapterConfig = { command: 'agy', args: ['--obsolete'], model: 'one', wslDistro: 'Ubuntu' };
  const adapter = new AcpAdapter();
  try {
    const result = await adapter.run(ctx);
    expect(JSON.parse(result.replyText).argv.slice(5)).toEqual(['/opt/bin/agy', '--model', 'one', 'acp']);
  } finally {
    await adapter.closeAll();
  }
});

it('streams steps and text, auto-allows reads, reuses the same live PID/session and binds MCP to both runs', async () => {
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const { id } = await create();
  const { agents, sse } = server.services;
  const scopes = vi.spyOn(server.services.mcp, 'open');
  const events = vi.spyOn(sse, 'broadcast');
  const first = await turn(id, 'mcp');
  const ref = agents.get(id).sessionRef;
  expect(ref).toBeTruthy();
  const second = await turn(id, 'mcp');
  expect(first.body).toBe('pid=' + pid(first.body) + ' turn=1 MCP=3 done');
  expect(second.body).toBe('pid=' + pid(first.body) + ' turn=2 MCP=3 done');
  expect(scopes.mock.results[0]!.value.token).not.toBe(scopes.mock.results[1]!.value.token);
  expect(agents.get(id).sessionRef).toBe(ref);
  expect(agents.runs(id)[0]!.logTail).toContain('credential=[redacted]');
  expect(agents.runs(id)[0]!.logTail).toContain('Check results');
  const sent = events.mock.calls.map(([e]) => e);
  expect(sent.some(e => e.type === 'run.status' && e.data.currentStep === 'Inspect note')).toBe(true);
  expect(sent.some(e => e.type === 'run.status' && e.data.currentStep === 'Read complete')).toBe(true);
  expect(sent.map(e => e.type === 'run.log' ? e.data.chunk : '').join('')).toContain('MCP=3 done');
  expect(sent.some(e => e.type === 'approval.created')).toBe(false);
  await server.close();
  await gone(pid(first.body));
}, 15_000);

it('approves one edit in the same live turn, records Git evidence and consumes its write authorization', async () => {
  initGit();
  const { id } = await create();
  const { agents, feed, orchestrator, sse } = server.services;
  const events = vi.spyOn(sse, 'broadcast');
  const original = start('edit repeat partial');
  const card = await pending(id);
  expect(feed.getPost(original.id).approvalRequests).toEqual([card]);
  expect(feed.getPost(original.id).needsAttention).toBe(true);
  expect(feed.getAttentionCount()).toBe(1);
  expect(card.planSummary).toContain('edit note.txt');
  expect(await readFile(file(), 'utf8')).toBe('original\n');
  expect((await post('approvals/' + card.id + '/approve')).statusCode).toBe(200);
  await orchestrator.waitForIdle();
  expect(agents.runs(id)).toMatchObject([{ id: card.runId, status: 'succeeded' }]);
  expect(events.mock.calls.some(([e]) => e.type === 'agent.status' && e.data.runtimeStatus === 'running'
    && e.data.sessionRef)).toBe(true);
  const [reply] = feed.getPost(original.id).comments;
  expect(reply).toMatchObject({ body: expect.stringContaining('option-allow_once denied done'), runId: card.runId,
    evidence: { filesChanged: ['note.txt'], gitDiff: expect.stringContaining('+original changed') } });
  expect(await readFile(file(), 'utf8')).toBe('original changed\n');
}, 15_000);

it('keeps MCP updates and a live ACP approval private throughout a DM', async () => {
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const { id } = await create();
  const { agents, feed, orchestrator } = server.services;
  const response = await server.app.inject({
    method: 'POST', url: '/api/agents/' + id + '/messages', payload: { body: 'edit briefing' },
  });
  expect(response.statusCode, response.body).toBe(201);
  const card = await pending(id);
  expect(card).toMatchObject({ postId: null, commentId: null, runId: response.json().run.id });
  expect(feed.list().items).toHaveLength(0);
  expect(feed.getAttentionCount()).toBe(0);
  expect((await post('approvals/' + card.id + '/approve')).statusCode).toBe(200);
  await orchestrator.waitForIdle();
  expect(agents.runs(id)).toMatchObject([{ id: card.runId, postId: null, status: 'succeeded' }]);
  expect(agents.turns(id)).toMatchObject([
    { role: 'user', content: 'edit briefing' },
    { role: 'assistant', meta: { evidence: { links: ['item'] } } },
  ]);
  expect(await readFile(file(), 'utf8')).toBe('original changed\n');
  expect(server.db.prepare('SELECT count(*) AS n FROM posts').get()?.n).toBe(0);
}, 15_000);

it('rejects execute on the triggering comment without writing or scheduling a follow-up', async () => {
  const { id } = await create();
  const { agents, feed, orchestrator } = server.services;
  const original = feed.createAgentPost(id, { body: 'progress' });
  const comment = feed.createHumanComment(original.id, { body: 'execute' });
  const card = await pending(id);
  expect(card.commentId).toBe(comment.id);
  expect((await post('approvals/' + card.id + '/reject')).statusCode).toBe(200);
  await orchestrator.waitForIdle();
  expect(agents.runs(id)).toMatchObject([{ id: card.runId, status: 'succeeded' }]);
  expect(feed.getPost(original.id).comments.at(-1)?.body).toContain('option-reject_once done');
  expect(await readFile(file(), 'utf8')).toBe('original\n');
}, 12_000);

it('anchors a live approval to a new progress report and cancels the paused process tree on stop', async () => {
  const { id } = await create();
  const { agents, feed, orchestrator } = server.services;
  expect((await post('agents/' + id + '/report')).statusCode).toBe(202);
  const report = await pending(id);
  expect(feed.getPost(report.postId!).approvalRequests[0]).toEqual(report);
  await post('approvals/' + report.id + '/reject');
  await orchestrator.waitForIdle();
  const processId = pid(feed.getPost(report.postId!).comments[0]!.body);
  const events = vi.spyOn(server.services.sse, 'broadcast');
  start('edit pause');
  const card = await pending(id);
  const childLog = events.mock.calls.map(([e]) => e.type === 'run.log' ? e.data.chunk : '').join('');
  const descendant = Number(childLog.match(/child=(\d+)/)?.[1]);
  expect(descendant).toBeGreaterThan(0);
  process.kill(descendant, 0);
  expect((await post('agents/' + id + '/stop')).statusCode).toBe(200);
  expect(agents.get(id).runtimeStatus).toBe('idle');
  expect(agents.runs(id)[0]!.status).toBe('cancelled');
  const rejections = agents.turns(id).filter(t => t.role === 'system' && t.content.includes('用户已拒绝'));
  expect(rejections.map(t => t.runId)).toEqual([report.runId]);
  expect(feed.getPost(card.postId!).approvalRequests[0]?.decisionNote).toBe('本次操作已取消');
  expect((await post('approvals/' + card.id + '/approve')).statusCode).toBe(409);
  await gone(processId);
  await gone(descendant);
}, 18_000);

it('falls back to one durable follow-up when restarted with a pending live approval', async () => {
  const { id } = await create();
  start('edit');
  const card = await pending(id);
  const dbPath = join(root, 'recovered.sqlite');
  await backup(server.db, dbPath);
  await server.close();
  server = await createApp({ dbPath, providerOptions: noLocalProviders });
  expect(server.services.agents.runs(id)[0]!.finishedAt).toBeTruthy();
  expect((await post('approvals/' + card.id + '/approve')).statusCode).toBe(200);
  await server.services.orchestrator.waitForIdle();
  expect(server.services.agents.runs(id)).toMatchObject([
    { triggerType: 'approval_followup', status: 'succeeded', permissionOverride: 'trust_workspace' },
    { id: card.runId, status: 'succeeded' },
  ]);
}, 18_000);

it('does not grant an unrelated file write when a command is approved', async () => {
  const { id } = await create();
  const original = start('execute unrelated');
  const card = await pending(id);
  await post('approvals/' + card.id + '/approve');
  await server.services.orchestrator.waitForIdle();
  expect(server.services.feed.getPost(original.id).comments[0]?.body).toContain('option-allow_once denied');
  expect(await readFile(file(), 'utf8')).toBe('original\n');
}, 12_000);

it('redacts credentials from streamed text and logs and resets a trusted session when returning to safe mode', async () => {
  const { id } = await create({ permissionMode: 'trust_workspace' });
  const events = vi.spyOn(server.services.sse, 'broadcast');
  const first = await turn(id, 'edit persistent echo');
  expect(first.body).toContain('[redacted] option-allow_always');
  expect(events.mock.calls.filter(([e]) => e.type === 'run.log').map(([e]) =>
    e.type === 'run.log' ? e.data.chunk : '').join('')).not.toMatch(/[\w-]{43}/);
  const updated = server.services.agents.update(id, { permissionMode: 'safe_approval' });
  expect(updated.sessionRef).toBeNull();
  await gone(pid(first.body));
}, 12_000);

it('keeps staged evidence and the summary when a scheduled briefing needs live approval', async () => {
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const { id } = await create();
  const { orchestrator, feed, agents } = server.services;
  orchestrator.enqueueRun({ agentId: id, triggerType: 'cron', promptText: 'edit briefing' });
  const card = await pending(id);
  await post('approvals/' + card.id + '/approve');
  await orchestrator.waitForIdle();
  expect(feed.getPost(card.postId!)).toMatchObject({ body: 'status report', source: 'cron', category: 'info',
    evidence: { links: ['item'] }, approvalRequests: [{ status: 'approved' }] });
  expect(agents.get(id).adapterConfig.lastSummary).toBe('status report');
  orchestrator.enqueueRun({ agentId: id, triggerType: 'cron', promptText: 'edit silence' });
  const silent = await pending(id);
  await post('approvals/' + silent.id + '/reject');
  await orchestrator.waitForIdle();
  expect(agents.runs(id)[0]?.status).toBe('skipped_no_update');
  expect(feed.list().items.map(p => p.id)).toEqual([card.postId]);
  expect(feed.getPost(silent.postId!).approvalRequests[0]?.status).toBe('rejected');
}, 15_000);

it('isolates trusted writes in the managed worktree and preserves its binding on edits', async () => {
  initGit();
  const agent = await create({ permissionMode: 'trust_workspace', worktreeEnabled: true });
  const result = await turn(agent.id, 'edit');
  expect(result.body).toContain('option-allow_once done');
  expect(await readFile(file(agent.worktreePath!), 'utf8')).toBe('original changed\n');
  expect(await readFile(file(), 'utf8')).toBe('original\n');
  expect(server.services.approvals.forRun(result.runId!)).toBeUndefined();
  const updated = await server.services.worktrees.update(agent.id, { displayName: 'Renamed' });
  expect(updated.worktreePath).toBe(agent.worktreePath);
  expect(updated.sessionRef).toBeTruthy();
}, 18_000);

it('loads a stored session without replay, rolls over to a new process and releases it on update and archive', async () => {
  const { id } = await create({ sessionRef: 'imported' });
  const { agents } = server.services;
  const first = await turn(id, 'read');
  expect(first.body).not.toContain('old history');
  expect(agents.get(id).sessionRef).toBe('imported');
  expect((await post('agents/' + id + '/rollover')).json()).toMatchObject({ segmentIndex: 2, sessionRef: null });
  await gone(pid(first.body));
  const second = await turn(id, 'read');
  expect(agents.get(id).sessionRef).not.toBe('imported');
  expect(pid(second.body)).not.toBe(pid(first.body));
  const changed = agents.update(id, { adapterConfig: { args: [fixture, 'new'] } });
  expect(changed.sessionRef).toBeNull();
  await gone(pid(second.body));
  const third = await turn(id, 'read');
  agents.setLifecycle(id, 'archived');
  await gone(pid(third.body));
}, 18_000);

it.each(['safe_approval', 'trust_workspace'] as const)('confines file handlers to the checkout in %s', async permissionMode => {
  await writeFile(join(root, 'outside.txt'), 'private');
  await symlink(root, join(repo, 'link'), 'junction');
  const { id } = await create({ permissionMode });
  const { body } = await turn(id, 'probe');
  expect(body).toContain('blocked blocked blocked blocked ' + (permissionMode === 'safe_approval' ? 'denied' : 'wrote'));
  expect(await readFile(join(root, 'outside.txt'), 'utf8')).toBe('private');
}, 12_000);

it('requires a separate decision for each tool and recovers after an unexpected child exit', async () => {
  const { id } = await create();
  const { agents, orchestrator, feed } = server.services;
  const original = start('edit twice');
  const one = await pending(id);
  await post('approvals/' + one.id + '/reject');
  const two = await pending(id);
  expect(two.id).not.toBe(one.id);
  await post('approvals/' + two.id + '/reject');
  await orchestrator.waitForIdle();
  expect(feed.getPost(original.id).approvalRequests).toHaveLength(2);
  const old = pid(feed.getPost(original.id).comments[0]!.body);
  start('crash');
  await orchestrator.waitForIdle();
  expect(agents.runs(id)[0]!.status).toBe('failed');
  await gone(old);
  expect(pid((await turn(id, 'read')).body)).not.toBe(old);
}, 18_000);
