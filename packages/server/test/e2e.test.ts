import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  Agent, AgentRun, AppSettingsPublic, Attachment, Comment, ConversationTurn, CreateAgentInput,
  Post, SearchResult,
} from '@z/shared';
import { openEvents, startProduction, testEnvironment } from './production.js';

let cleanup: AsyncDisposableStack;
let dir: string;
let workspace: string;
let server: Awaited<ReturnType<typeof startProduction>>;

vi.setConfig({ testTimeout: 20_000 });

beforeEach(async () => {
  cleanup = new AsyncDisposableStack();
  dir = await mkdtemp(join(process.cwd(), '.test-e2e-'));
  cleanup.defer(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  workspace = join(dir, 'repo');
  await mkdir(workspace);
  server = await startProduction(dir, cleanup);
}, 15_000);
afterEach(async () => { await cleanup.disposeAsync(); }, 15_000);

interface Options {
  body?: unknown;
  method?: 'POST' | 'PATCH';
  token?: string;
  status?: number;
  cookie?: string;
  origin?: string;
}

async function request(path: string, options: Options = {}) {
  const { body, method, token, cookie, origin = server.origin, status } = options;
  const form = body instanceof FormData;
  const response = await fetch(origin + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'), redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: {
      ...(body !== undefined && !form && { 'content-type': 'application/json' }),
      ...(token && { authorization: 'Bearer ' + token }), ...(cookie && { cookie }),
    },
    body: form ? body : JSON.stringify(body),
  });
  if (status ? response.status !== status : !response.ok) {
    throw new Error(path + ' returned ' + response.status + ' ' + await response.text());
  }
  return response;
}

async function api<T>(path: string, options?: Options) {
  return (await request(path, options)).json() as Promise<T>;
}

async function managed(handle: string, extra: Partial<CreateAgentInput> = {}) {
  return (await api<{ agent: Agent }>('/api/agents', {
    status: 201, body: { displayName: handle, handle, workspacePath: workspace, adapterType: 'codex_cli', ...extra },
  })).agent;
}

const post = (body: string) => api<Post>('/api/posts', { body: { body }, status: 201 });
const comment = (id: string, body: string) => api<Comment>('/api/posts/' + id + '/comments', {
  body: { body }, status: 201,
});
const detail = (id: string) => api<Post>('/api/posts/' + id);
const feed = async () => (await api<{ items: Post[] }>('/api/feed')).items;
const runs = (id: string) => api<AgentRun[]>('/api/agents/' + id + '/runs');
const report = (id: string) => api<AgentRun>('/api/agents/' + id + '/report', { method: 'POST', status: 202 });
const getAgent = (id: string) => api<Agent>('/api/agents/' + id);

async function completed(id: string, trigger: AgentRun['triggerType'], count = 1, status: AgentRun['status'] = 'succeeded') {
  const history = await vi.waitFor(async () => {
    const records = await runs(id);
    expect(records).toHaveLength(count);
    expect(records[0]!.finishedAt).toBeTruthy();
    return records;
  }, { interval: 40, timeout: 8_000 });
  const last = history[0]!;
  expect(last, last.errorMessage ?? undefined).toMatchObject({ triggerType: trigger, status });
  return last;
}

it('serves the built SPA, deep links and API on one loopback port with nosniff', async () => {
  expect(new URL(server.origin).hostname).toBe('127.0.0.1');
  const index = await readFile(new URL('../../web/dist/index.html', import.meta.url), 'utf8');
  expect(index).toContain('<title>Z</title>');
  for (const path of ['/', '/agents/demo', '/api/health']) {
    const response = await request(path, { status: 200 });
    expect(response.headers.get('x-content-type-options'), path).toBe('nosniff');
    if (path === '/api/health') {
      expect(await response.json()).toEqual({ ok: true });
    } else {
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(await response.text()).toBe(index);
    }
  }
});

it('keeps a memo silent and streams the addressed run and its reply over SSE', async () => {
  const agent = await managed('Worker');
  const other = await managed('Other');
  const next = await openEvents(server.origin, cleanup);
  const memo = await post('周五记得买花种');
  expect(memo).toMatchObject({ category: 'memo', mentionedAgentIds: [], activeRuns: [] });
  expect(await next('post.created', data => data.id === memo.id)).toMatchObject({ body: memo.body });
  expect(await runs(agent.id)).toEqual([]);
  expect(await runs(other.id)).toEqual([]);

  const task = await post('@Worker 整理计划');
  expect(task.mentionedAgentIds).toEqual([agent.id]);
  const run = await next('run.status', data => data.postId === task.id);
  expect(run).toMatchObject({ agentId: agent.id, triggerType: 'human_post_mention', status: 'queued' });
  expect((await next('run.status', data => data.id === run.id)).status).toBe('running');
  const log = await next('run.log', data => data.runId === run.id);
  expect(log.chunk).toContain('已处理');
  const reply = await next('comment.created', data => data.runId === run.id);
  expect(reply).toMatchObject({ postId: task.id, authorAgentId: agent.id, body: log.chunk });
  await next('run.status', data => data.id === run.id && data.status === 'succeeded');
  expect(await runs(agent.id)).toMatchObject([{ id: run.id, status: 'succeeded' }]);
  expect(await runs(other.id)).toEqual([]);
});

it('routes human comments into the same thread and ignores mentions by agents', async () => {
  const a = await managed('Author');
  const b = await managed('AgentB');
  await report(a.id);
  const { postId } = await completed(a.id, 'progress_report');
  const thread = postId!;
  const first = await comment(thread, '下一步呢？');
  const reply = await completed(a.id, 'comment', 2);
  expect(reply).toMatchObject({ postId: thread, triggerCommentId: first.id });
  const second = await comment(thread, '@AgentB [mention] 请接手');
  const cross = await completed(b.id, 'comment');
  expect(await feed()).toMatchObject([{
    id: thread, authorAgentId: a.id, comments: [
      { id: first.id, authorType: 'human' },
      { authorAgentId: a.id, parentCommentId: first.id, postId: thread, runId: reply.id },
      { id: second.id, mentionedAgentIds: [b.id] },
      { authorAgentId: b.id, parentCommentId: second.id, postId: thread, runId: cross.id,
        body: '@Author 已接手', mentionedAgentIds: [] },
    ],
  }]);

  expect(await runs(a.id)).toHaveLength(2);
  expect(await runs(b.id)).toEqual([cross]);
});

it('grants exactly one approved write, captures its Git diff and returns to read-only', async () => {
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.autocrlf=false', ...args,
  ], { cwd: workspace, env: testEnvironment(dir), windowsHide: true, stdio: 'pipe' });
  git('init', '--quiet');
  const file = join(workspace, 'result.txt');
  await writeFile(file, 'original\n');
  git('add', 'result.txt');
  git('commit', '-qm', 'baseline');

  const agent = await managed('Coder', { permissionMode: 'safe_approval' });
  expect(agent.permissionMode).toBe('safe_approval');
  const task = await post('@Coder [plan] 修改结果');
  const original = await completed(agent.id, 'human_post_mention', 1, 'awaiting_approval');
  const plan = (await detail(task.id)).comments[0]!;
  expect(plan.approvalRequests).toMatchObject([{
    status: 'pending', runId: original.id, commentId: plan.id, postId: task.id, planSummary: '更新 result.txt',
  }]);
  expect(await readFile(file, 'utf8')).toBe('original\n');
  const path = '/api/approvals/' + plan.approvalRequests[0]!.id + '/approve';
  expect(await api(path, { method: 'POST' })).toMatchObject({ status: 'approved' });
  await api(path, { method: 'POST', status: 409 });
  const followup = await completed(agent.id, 'approval_followup', 2);
  expect(followup).toMatchObject({ permissionOverride: 'trust_workspace', postId: task.id });
  expect(await readFile(file, 'utf8')).toBe('approved\n');
  const applied = (await detail(task.id)).comments[1]!;
  expect(applied).toMatchObject({
    runId: followup.id, parentCommentId: plan.id, body: '已处理 · workspace-write',
    evidence: { filesChanged: ['result.txt'], gitDiff: expect.stringContaining('diff --git a/result.txt b/result.txt') },
  });
  expect(applied.evidence.gitDiff).toMatch(/-original\r?\n\+approved/);
  expect((await getAgent(agent.id)).permissionMode).toBe('safe_approval');
  await comment(task.id, '@Coder 再次检查权限');
  const check = await completed(agent.id, 'comment', 3);
  expect(check).toMatchObject({ permissionOverride: null, logTail: '已处理 · read-only' });
});

it('holds the second run until Stop terminates the busy CLI process', async () => {
  const agent = await managed('Worker');
  const next = await openEvents(server.origin, cleanup);
  const task = await post('@Worker [busy]');
  const busy = await next('run.log', data => data.agentId === agent.id && data.chunk.includes('busy pid='));
  const pid = Number(/pid=(\d+)/.exec(busy.chunk)![1]);
  expect(process.kill(pid, 0)).toBe(true);
  const queued = await report(agent.id);
  expect(await runs(agent.id)).toMatchObject([
    { id: queued.id, status: 'queued', startedAt: null },
    { id: busy.runId, status: 'running', postId: task.id },
  ]);
  const stopped = await api<AgentRun>('/api/runs/' + busy.runId + '/stop', { method: 'POST' });
  expect(stopped.status).toBe('cancelled');
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  await next('run.status', data => data.id === busy.runId && data.status === 'cancelled');
  await next('run.status', data => data.id === queued.id && data.status === 'running');
  const second = await completed(agent.id, 'progress_report', 2);
  expect(second.id).toBe(queued.id);
  expect(Date.parse(second.startedAt!)).toBeGreaterThanOrEqual(Date.parse(stopped.finishedAt!));
  expect((await detail(task.id)).comments).toEqual([]);
});

it('round-trips image bytes and attaches separate uploads to their post, comment and turn', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  async function upload(name: string) {
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), name);
    const image = await api<Attachment>('/api/uploads', { body: form, status: 201 });
    expect(image).toMatchObject({ isImage: true, mimeType: 'image/png', originalName: name, sizeBytes: png.length });
    expect(image.url).toBe('/api/uploads/' + image.id);
    const download = await request(image.url);
    expect(download.headers.get('content-type')).toContain('image/png');
    expect(Buffer.from(await download.arrayBuffer())).toEqual(png);
    return image.id;
  }

  const agent = await managed('Viewer');
  const photo = await upload('overview.png');
  const zoom = await upload('detail.png');
  const thread = await api<Post>('/api/posts', { body: { body: '全景', attachmentIds: [photo] } });
  const note = await api<Comment>('/api/posts/' + thread.id + '/comments', {
    body: { body: '@Viewer 核对细节', attachmentIds: [zoom] },
  });
  await completed(agent.id, 'comment');
  const saved = await detail(thread.id);
  expect(saved.attachments).toMatchObject([{ id: photo, ownerType: 'post', ownerId: thread.id }]);
  expect(saved.comments[0]!.attachments).toMatchObject([{ id: zoom, ownerType: 'comment', ownerId: note.id }]);
  const turns = await api<ConversationTurn[]>('/api/agents/' + agent.id + '/turns');
  expect(turns[0]).toMatchObject({ role: 'user', attachments: [{ id: photo }, { id: zoom }] });
});

it('suppresses silent Cron, publishes updates and deduplicates only the latest missed slot within 12h', async () => {
  // One real tick per minute gives us ample time to change schedules after
  // observing the run. The child runs in UTC, independent of DST on the host.
  const tick = () => (new Date().getUTCSeconds() + 4) % 60 + ' * * * * *';
  const agent = await managed('Digest', { cronEnabled: true, cronExpr: tick(), cronPrompt: '[silent]' });
  const path = '/api/agents/' + agent.id;
  const silent = await completed(agent.id, 'cron', 1, 'skipped_no_update');
  expect(silent.postId).toBeNull();
  expect(await feed()).toEqual([]);

  await api(path, { method: 'PATCH', body: { cronExpr: tick(), cronPrompt: '[digest]' } });
  const update = await completed(agent.id, 'cron', 2);
  expect(await feed()).toMatchObject([{
    id: update.postId, authorAgentId: agent.id, body: '有新进展', source: 'cron', comments: [],
  }]);

  // Four missed slots in the same hour, all inside the window. A second
  // schedule over 12 hours old must not be recovered at all.
  const latest = new Date(Date.now() - 11 * 3_600_000);
  latest.setUTCMinutes(45, 0, 0);
  await api(path, { method: 'PATCH', body: { cronExpr: '0,15,30,45 ' + latest.getUTCHours() + ' * * *' } });
  const old = await managed('Stale', {
    cronEnabled: true, cronExpr: '0 ' + (latest.getUTCHours() + 22) % 24 + ' * * *', cronPrompt: '[digest]',
  });
  await server.stop();
  server = await startProduction(dir, cleanup);
  const caught = await completed(agent.id, 'cron_catch_up', 3);
  expect(caught.promptText).toContain('上次更新摘要：有新进展');
  expect((await getAgent(agent.id)).lastScheduledSlot).toBe(latest.toISOString());
  expect(await runs(old.id)).toEqual([]);
  expect(await feed()).toMatchObject([{ id: caught.postId, source: 'cron' }, { id: update.postId }]);

  await server.stop();
  server = await startProduction(dir, cleanup);
  expect(await runs(agent.id)).toMatchObject([{ id: caught.id }, { id: update.id }, { id: silent.id }]);
  expect(await runs(old.id)).toEqual([]);
  expect(await feed()).toHaveLength(2);
});

it('summarizes the old segment, opens a fresh CLI session and preserves feed history', async () => {
  const agent = await managed('Gardener');
  const task = await post('@Gardener 整理花坛');
  await completed(agent.id, 'human_post_mention');
  const first = await getAgent(agent.id);
  expect(first.sessionRef).toBeTruthy();
  const original = await detail(task.id);
  const path = '/api/agents/' + agent.id;
  const rolled = await api<Agent>(path + '/rollover', { method: 'POST' });
  expect(rolled.segmentIndex).toBe(first.segmentIndex + 1);
  expect(rolled.rolloverSummary).toContain('整理花坛');
  expect(rolled.rolloverSummary).toContain(original.comments[0]!.body);
  expect(rolled.sessionRef).toBeNull();
  const turns = await api<ConversationTurn[]>(path + '/turns');
  expect(turns).toMatchObject([
    { segmentIndex: 1, role: 'user' }, { segmentIndex: 1, role: 'assistant' },
    { segmentIndex: 2, role: 'system', content: rolled.rolloverSummary },
  ]);
  await post('@Gardener [handoff] 继续');
  expect((await completed(agent.id, 'human_post_mention', 2)).logTail).toBe('已接续');
  const resumed = await getAgent(agent.id);
  expect(resumed.sessionRef).toBeTruthy();
  expect(resumed.sessionRef).not.toBe(first.sessionRef);
  const past = (await feed()).find(item => item.id === task.id);
  expect(past).toMatchObject({
    body: original.body, comments: [{ id: original.comments[0]!.id, body: original.comments[0]!.body }],
  });
});

it('publishes through the run-scoped MCP tool without dispatching agent mentions', async () => {
  const b = await managed('AgentB');
  await api('/mcp', { token: 'invalid', status: 401, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  const cli = await managed('Reporter', { systemPrompt: '[mcp]' });
  await report(cli.id);
  const run = await completed(cli.id, 'progress_report');
  const published = (await feed()).find(item => item.source === 'mcp');
  expect(published).toMatchObject({ authorAgentId: cli.id, body: 'MCP 进度 @AgentB', mentionedAgentIds: [] });
  expect(run.logTail).toBe('published ' + published!.id);
  expect(await runs(b.id)).toEqual([]);
});

it('finds two-character CJK text, trigrams and filenames from evidence alone', async () => {
  const thread = await api<Post>('/api/posts', {
    body: { body: '项目日报已发送', evidence: { filesChanged: ['src/seedling.ts'] } },
  });
  const reply = await comment(thread.id, 'Z 新版本已发布');
  await post('无关记录');
  const search = (query: string) => api<SearchResult[]>('/api/search?q=' + encodeURIComponent(query));
  expect(await search('日报')).toMatchObject([{ entityType: 'post', entityId: thread.id }]);
  expect(await search('新版本')).toMatchObject([{ entityType: 'comment', entityId: reply.id, postId: thread.id }]);
  expect(await search('seedling.ts')).toMatchObject([{
    entityId: thread.id, evidenceNames: expect.stringContaining('seedling.ts'),
  }]);
});

it('enforces LAN access on real sockets before login, after pairing and after disabling LAN', async () => {
  const ips = Object.values(networkInterfaces()).flatMap(list => list ?? [])
    .filter(addr => addr.family === 'IPv4' && !addr.internal);
  const ip = ips.find(addr => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(addr.address)) ?? ips[0];
  if (!ip) throw new Error('A non-loopback IPv4 interface is required for the LAN test');
  const port = Number(new URL(server.origin).port);
  const origin = 'http://' + ip.address + ':' + port;
  const toggle = (enabled: boolean) => api<AppSettingsPublic>('/api/settings/lan', { body: { enabled } });
  expect(await api('/api/settings')).toMatchObject({ lanEnabled: false, serverPort: port });
  const settings = await toggle(true);
  expect(settings.lanEnabled).toBe(true);
  await api('/api/feed', { origin, status: 401 });
  for (const body of [{ pin: settings.lanPinPlain }, { pairToken: settings.lanPairToken }]) {
    const login = await request('/api/auth/login', { origin, body, status: 200 });
    expect(await login.json()).toMatchObject({ authenticated: true, isLoopback: false });
    const header = login.headers.get('set-cookie')!;
    expect(header).toMatch(/;\s*HttpOnly/i);
    const cookie = header.split(';')[0]!;
    const remote = { origin, cookie };
    expect(await api('/api/feed', remote)).toMatchObject({ items: [] });
    const redacted = await api('/api/settings', remote);
    expect(redacted).not.toHaveProperty('lanPinPlain');
    expect(redacted).not.toHaveProperty('lanPairToken');
    await api('/api/settings/lan', { ...remote, body: { enabled: false }, status: 403 });
    await api('/api/settings/lan/reset-pin', { ...remote, method: 'POST', status: 403 });
    await api('/api/settings/lan/qr', { ...remote, status: 403 });
  }

  // Once disabled the listener accepts only loopback connections. Keep a
  // real LAN request in flight across the rebind to exercise the 403 guard.
  const socket = connect({ host: ip.address, port, timeout: 5000 });
  cleanup.defer(() => { socket.destroy(); });
  socket.on('timeout', () => socket.destroy(new Error('Timed out waiting for the LAN response')));
  await once(socket, 'connect');
  socket.write('GET /api/feed HTTP/1.1\r\nHost: ' + ip.address + ':' + port + '\r\nConnection: close\r\n');
  const [response, disabled] = await Promise.all([text(socket), toggle(false).then(settings => {
    socket.write('\r\n');
    return settings;
  })]);
  expect(disabled.lanEnabled).toBe(false);
  expect(response).toMatch(/^HTTP\/1\.1 403 /);
  expect(response).toContain('未开启局域网访问');
  expect(await api('/api/feed')).toMatchObject({ items: [] });
});

it('rejects DNS rebinding and cross-origin loopback requests and rate-limits LAN PIN brute force on real sockets', async () => {
  const port = Number(new URL(server.origin).port);

  const rebindSocket = connect({ host: '127.0.0.1', port, timeout: 5000 });
  cleanup.defer(() => { rebindSocket.destroy(); });
  rebindSocket.on('timeout', () => rebindSocket.destroy(new Error('Timed out waiting for DNS rebind response')));
  await once(rebindSocket, 'connect');
  rebindSocket.write('GET /api/settings HTTP/1.1\r\nHost: evil.com:' + port + '\r\nConnection: close\r\n\r\n');
  const rebindResponse = await text(rebindSocket);
  expect(rebindResponse).toMatch(/^HTTP\/1\.1 403 /);
  expect(rebindResponse).toContain('forbidden_host');

  const crossOrigin = await fetch(server.origin + '/api/posts', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.com' },
    body: JSON.stringify({ body: 'blocked' }),
    signal: AbortSignal.timeout(10_000),
  });
  expect(crossOrigin.status).toBe(403);
  expect(await crossOrigin.json()).toMatchObject({ code: 'forbidden_origin' });

  const ips = Object.values(networkInterfaces()).flatMap(list => list ?? [])
    .filter(addr => addr.family === 'IPv4' && !addr.internal);
  const ip = ips.find(addr => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(addr.address)) ?? ips[0];
  if (!ip) throw new Error('A non-loopback IPv4 interface is required for the LAN test');
  const lanOrigin = 'http://' + ip.address + ':' + port;

  const enabled = await api<AppSettingsPublic>('/api/settings/lan', { body: { enabled: true } });
  const wrongPin = enabled.lanPinPlain === '123456' ? '234567' : '123456';
  for (let i = 0; i < 5; i++) {
    await request('/api/auth/login', { origin: lanOrigin, body: { pin: wrongPin }, status: 401 });
  }
  const rateLimited = await request('/api/auth/login', {
    origin: lanOrigin,
    body: { pin: enabled.lanPinPlain },
    status: 429,
  });
  expect(Number(rateLimited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  expect(await rateLimited.json()).toMatchObject({ code: 'LOGIN_RATE_LIMITED' });

  const reset = await api<AppSettingsPublic>('/api/settings/lan/reset-pin', { method: 'POST' });
  const recovered = await request('/api/auth/login', {
    origin: lanOrigin,
    body: { pin: reset.lanPinPlain },
    status: 200,
  });
  expect(await recovered.json()).toMatchObject({ authenticated: true, isLoopback: false });
});
