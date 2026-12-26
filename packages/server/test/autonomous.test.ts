import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  AutonomousStatusSchema, defaultAutonomousAgentConfig, type AutonomousAgentConfigInput, type CreateAgentInput,
} from '@z/shared';
import type { AgentAdapter, IsolatedRunRequest } from '../src/adapters/agentAdapter.js';
import { runMigrations } from '../src/db/migrations.js';
import { computeNextWakeup, isWithinActiveWindow, localDay } from '../src/services/autonomousService.js';
import { createApp, type AppOptions } from '../src/server.js';
import { insertQueuedRun, recordTurn, withWorkspaceChange } from '../src/services/runQueue.js';
import {
  discoverPublicArticles, type DiscoveredArticle, type DiscoveryRequest,
} from '../src/services/webDiscovery.js';
import { noLocalProviders } from './noLocalProviders.js';

type Server = Awaited<ReturnType<typeof createApp>>;
const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) await server.close();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const reply = (result: object) => ({ replyText: JSON.stringify(result) });
const silent = () => reply({ action: 'silent', reason: '暂无值得分享的内容' });
const thought = (topic = '巷口的树', body = '每天路过同一棵树，直到今天才发现它已经换了颜色。') =>
  reply({ action: 'thought', topic, body });

function adapter(runIsolated: AgentAdapter['runIsolated'], run: AgentAdapter['run'] = async () => ({ replyText: '收到' })) {
  return { codex_cli: { runIsolated, run } };
}

async function setup(options: AppOptions = {}) {
  const server = await createApp({
    dbPath: ':memory:', enableAutonomous: true, adapters: adapter(async () => silent()), ...options,
    autonomousOptions: {
      now: () => new Date(2026, 4, 18, 12), random: () => 0.5,
      discover: async () => ({ articles: [], webFetches: 0, errors: [] }), ...options.autonomousOptions,
    },
  });
  servers.push(server);
  return server;
}

function addAgent(server: Server, autonomous: AutonomousAgentConfigInput = {}, overrides: Partial<CreateAgentInput> = {}) {
  return server.services.agents.create({
    displayName: '林间', adapterType: 'codex_cli', workspacePath: process.cwd(),
    autonomous: { enabled: true, persona: '城市观察员', interests: ['城市', 'parks'], ...autonomous }, ...overrides,
  }).agent;
}

const manual = (server: Server, id: string) =>
  server.app.inject({ method: 'POST', url: '/api/agents/' + id + '/autonomous/run' });
async function status(server: Server, id: string) {
  const response = await server.app.inject('/api/agents/' + id + '/autonomous/status');
  expect(response.statusCode).toBe(200);
  return AutonomousStatusSchema.parse(response.json());
}

async function runOnce(server: Server, id: string) {
  const response = await manual(server, id);
  expect(response.statusCode).toBe(202);
  await server.services.autonomous.waitForIdle();
  const result = await status(server, id);
  expect(result.running).toBe(false);
  return result.lastRun!;
}

function blockedModel() {
  const started = deferred<IsolatedRunRequest>();
  const release = deferred<void>();
  return {
    request: started.promise,
    release: () => release.resolve(),
    runIsolated: async (request: IsolatedRunRequest) => {
      started.resolve(request);
      await release.promise; // Simulate an adapter that ignores AbortSignal and returns a valid draft late.
      return thought();
    },
  };
}

it('accepts a manual run immediately, reports it separately and rejects a second concurrent run', async () => {
  const model = blockedModel();
  const server = await setup({ adapters: adapter(model.runIsolated) });
  const { id } = addAgent(server);
  const { agents, autonomous } = server.services;
  try {
    const response = await manual(server, id);
    expect(response.statusCode).toBe(202);
    const started = AutonomousStatusSchema.parse(response.json());
    expect(started).toMatchObject({ agentId: id, running: true, lastRun: { trigger: 'manual', status: 'running' } });
    await model.request;
    expect(await status(server, id)).toMatchObject({ running: true, lastRun: { id: started.lastRun!.id } });
    expect((await manual(server, id)).statusCode).toBe(409);
    expect((await server.app.inject('/api/runs/active')).json()).toEqual([]);
    expect(agents.get(id).runtimeStatus).toBe('idle');
    expect(agents.runs(id)).toEqual([]);
  } finally {
    model.release();
  }
  await autonomous.waitForIdle();
  expect(await status(server, id)).toMatchObject({ running: false, lastRun: { status: 'published' } });
  expect(server.db.prepare('SELECT id FROM autonomous_runs').all()).toHaveLength(1);
});

it('rejects disabled, archived and busy agents without creating an autonomous run', async () => {
  const started = deferred<void>();
  const finish = deferred<void>();
  const runIsolated = vi.fn(async () => silent());
  const server = await setup({ adapters: adapter(runIsolated, async () => {
    started.resolve();
    await finish.promise;
    return { replyText: '完成' };
  }) });
  const disabled = addAgent(server, { enabled: false });
  const archived = addAgent(server);
  const busy = addAgent(server);
  server.services.agents.setLifecycle(archived.id, 'archived');
  try {
    server.services.chat.send(busy.id, { body: '在吗' });
    await started.promise;
    for (const { id } of [disabled, archived, busy]) expect((await manual(server, id)).statusCode).toBe(409);
    expect(server.db.prepare('SELECT id FROM autonomous_runs').all()).toEqual([]);
    expect(runIsolated).not.toHaveBeenCalled();
  } finally {
    finish.resolve();
  }
  await server.services.orchestrator.waitForIdle();
});

const zhText = '一条蜿蜒的步道把散落的树荫连在一起，散步的人可以在水边坐下看鸟。';
const enText = 'A row of plane trees shades the path all the way to the lake. ';
const enUrl = 'https://journal.example/parks?utm_source=rss';
const title = 'The shaded path';
const explore = { action: 'explore', candidateId: 'c2', topic: '树荫下的步道',
  body: '夏天走路，连成一线的树荫比零散的遮阳棚更能让人愿意绕远路。' };

it('only sends public interests and readable bilingual sources to discovery and the isolated author', async () => {
  const workspacePath = mkdtempSync(join(process.cwd(), '.test-private-workspace-'));
  const canaries = {
    system: 'private-system-marker', rollover: 'private-rollover-marker', dm: 'private-message-marker',
    memo: 'private-memo-marker', file: 'private-file-marker', cron: 'private-summary-marker',
    session: 'private-session-marker', path: '.test-private-workspace-',
  };
  const checkPrivacy = (value: unknown) => {
    const serialized = JSON.stringify(value, (_, item) => item instanceof Set ? [...item] : item);
    for (const marker of Object.values(canaries)) expect(serialized).not.toContain(marker);
  };
  const sources = ['https://parks.example/zh', 'https://parks.example/broken', 'https://mirror.example/zh'];
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const url = String(input);
    if (url === sources[0]) return new Response('<title>城市公园</title>' + zhText.repeat(4));
    if (url === sources[1]) return new Response('Broken article', { status: 503 });
    if (url === sources[2]) return new Response('<title>Copied article</title>' + zhText.repeat(4));
    if (url === 'https://api.tavily.com/search') return Response.json({ results: [{ title, url: enUrl }] });
    if (url === enUrl) return new Response('<title>' + title + '</title>' + enText.repeat(3));
    return new Response('<rss/>');
  });
  const discover = vi.fn((request: DiscoveryRequest) => discoverPublicArticles(request, {
    lookup: async () => [{ address: '8.8.8.8' }], fetch,
  }));
  const runIsolated = vi.fn(async ({ cwd }: IsolatedRunRequest) => {
    expect(readdirSync(cwd)).toEqual([]);
    writeFileSync(join(cwd, 'temporary-output'), 'discard me');
    return { replyText: '```json\n' + JSON.stringify(explore) + '\n```' };
  });
  const run = vi.fn(async () => ({ replyText: '已收到私信' }));
  try {
    writeFileSync(join(workspacePath, 'notes.txt'), canaries.file);
    const server = await setup({ adapters: adapter(runIsolated, run), autonomousOptions: { discover } });
    const { agents, chat, feed, orchestrator, settings, sse } = server.services;
    settings.updateAutonomousSettings({ searchProvider: 'tavily', searchApiKey: 'demo-key' }, { allowSearchConfig: true });
    const { id } = addAgent(server, { sources, permissionMode: 'safe_approval' }, {
      workspacePath, systemPrompt: canaries.system, sessionRef: canaries.session, adapterConfig: { lastSummary: canaries.cron },
    });
    server.db.prepare('UPDATE agents SET rollover_summary=? WHERE id=?').run(canaries.rollover, id);
    const dm = chat.send(id, { body: canaries.dm });
    await orchestrator.waitForIdle();
    expect(agents.runs(id)).toMatchObject([{ triggerType: 'direct_message', status: 'succeeded' }]);
    chat.markRead(id, dm.run.id);
    expect(feed.createHumanPost({ body: canaries.memo }).category).toBe('memo');
    const previous = { agent: agents.get(id), turns: agents.turns(id), runs: agents.runs(id) };
    const broadcast = vi.spyOn(sse, 'broadcast');

    const last = await runOnce(server, id);
    expect(last).toMatchObject({ status: 'published', mode: 'explore', modelCalls: 1, webFetches: fetch.mock.calls.length,
      sourceTitle: title, sourceUrl: enUrl });
    expect(discover).toHaveBeenCalledOnce();
    const [request] = discover.mock.calls[0]!;
    expect(request).toMatchObject({ language: 'both', interests: ['城市', 'parks'], sources });
    const result = await discover.mock.results[0]!.value as Awaited<ReturnType<typeof discoverPublicArticles>>;
    expect(result.articles.map(({ id, language }) => [id, language])).toEqual([['c1', 'zh'], ['c2', 'en']]);
    expect(result.errors.length).toBeGreaterThan(0);
    const calls = fetch.mock.calls;
    expect(calls.map(([url]) => String(url))).toEqual(expect.arrayContaining(sources));
    const search = calls.find(([url]) => String(url) === 'https://api.tavily.com/search')!;
    expect(JSON.parse(String(search[1]?.body)).query).toBe('城市 parks');
    checkPrivacy([request, calls]);

    expect(runIsolated).toHaveBeenCalledOnce();
    const [isolated] = runIsolated.mock.calls[0]!;
    expect(isolated.permissionMode).toBe('safe_approval');
    expect(Object.keys(isolated).sort()).toEqual(['agent', 'cwd', 'permissionMode', 'prompt', 'signal']);
    expect(Object.keys(isolated.agent).sort()).toEqual(['adapterConfig', 'adapterType', 'displayName', 'id']);
    for (const text of ['城市观察员', zhText, enText.trim(), title, 'c2']) expect(isolated.prompt).toContain(text);
    expect(isolated.prompt).not.toMatch(/demo-key|Broken article|Copied article/);
    expect(existsSync(isolated.cwd)).toBe(false);
    expect(readdirSync(workspacePath)).toEqual(['notes.txt']);
    checkPrivacy([isolated.agent, isolated.prompt, isolated.cwd]);

    const post = (await server.app.inject('/api/posts/' + last.postId)).json();
    expect(post).toMatchObject({ authorAgentId: id, source: 'autonomous', body: explore.body,
      needsAttention: false, activeRuns: [], attachments: [], comments: [] });
    expect(post.evidence).toEqual({ links: [{ title, url: enUrl }] });
    expect(post).not.toHaveProperty('unreadKey');
    expect(feed.getAttentionCount()).toBe(0);
    expect(server.db.prepare('SELECT * FROM unread_activity').all()).toEqual([]);
    expect(server.db.prepare('SELECT * FROM unread_chat_replies').all()).toEqual([]);
    expect((await server.app.inject('/api/notifications')).json()).toMatchObject({ unreadCount: 0, items: [] });
    const events = broadcast.mock.calls.map(([event]) => event);
    expect(events.filter(event => event.type === 'post.created')).toEqual([{ type: 'post.created', data: post }]);
    expect(events.map(event => event.type)).not.toContain('notifications.updated');
    expect(events.map(event => event.type)).not.toContain('attention.count');
    const runs = server.db.prepare('SELECT * FROM autonomous_runs').all();
    const memory = server.db.prepare('SELECT * FROM autonomous_memory').all();
    expect(runs).toMatchObject([{ id: last.id, post_id: post.id }]);
    expect(memory).toMatchObject([{ run_id: last.id, post_id: post.id }]);
    checkPrivacy([post.body, post.evidence, runs, memory, last, events.filter(event => event.type !== 'post.created')]);
    expect(JSON.stringify([post, events, last])).not.toContain('demo-key');
    expect(run).toHaveBeenCalledOnce();
    expect({ agent: agents.get(id), turns: agents.turns(id), runs: agents.runs(id) }).toEqual(previous);
  } finally {
    rmSync(workspacePath, { recursive: true, force: true });
  }
});

const article: DiscoveredArticle = {
  id: 'c1', language: 'en', url: enUrl, title, canonicalUrl: 'https://journal.example/parks',
  contentHash: 'a'.repeat(64), excerpt: enText.repeat(3), sourceLabel: 'Journal',
};

const linkedDraft = { action: 'explore', topic: '城市绿荫', body: explore.body, sourceUrl: enUrl, sourceTitle: title };

it.each(['trust_workspace', 'full_access'] as const)(
  'uses bounded work context and publishes a validated agent source silently in %s', async permissionMode => {
    const workspacePath = mkdtempSync(join(process.cwd(), '.test-moments-'));
    onTestFinished(() => rmSync(workspacePath, { recursive: true, force: true }));
    writeFileSync(join(workspacePath, 'keep.txt'), 'original');
    let draft = reply(linkedDraft);
    const isolated = vi.fn(async (_request: IsolatedRunRequest) => draft);
    const discover = vi.fn(async (_request: DiscoveryRequest) => ({ articles: [], webFetches: 0, errors: [] }));
    const server = await setup({ adapters: adapter(isolated), autonomousOptions: { discover } });
    const { db, services: { agents, notifications, feed } } = server;
    const agent = addAgent(server, { permissionMode }, {
      permissionMode: 'safe_approval', workspacePath, sessionRef: 'session-private',
      systemPrompt: 'system-context' + 'x'.repeat(1500) + 'system-tail',
      adapterConfig: { lastSummary: 'latest-summary' + 'x'.repeat(800) + 'latest-tail' },
    });
    const { id } = agent;
    db.prepare('UPDATE agents SET segment_index=2, rollover_summary=? WHERE id=?').run('rollover-context', id);
    const current = agents.get(id);
    for (let i = 1; i <= 5; i++) recordTurn(db, current, 'user', 'work-turn-' + i + 'x'.repeat(200) + 'turn-tail', null);
    recordTurn(db, agent, 'assistant', 'old-segment', null);
    recordTurn(db, addAgent(server), 'assistant', 'other-agent', null);
    const post = feed.createHumanPost({ body: 'past work' });
    const run = insertQueuedRun(db, { agentId: id, postId: post.id, triggerType: 'comment', promptText: 'old' });
    db.prepare("UPDATE agent_runs SET status='succeeded' WHERE id=?").run(run.id);
    db.prepare('UPDATE posts SET is_archived=1 WHERE id=?').run(post.id);
    recordTurn(db, current, 'assistant', 'archived-work', run.id);
    const before = { agent: agents.get(id), turns: agents.turns(id), runs: agents.runs(id) };

    const published = await runOnce(server, id);
    expect(published).toMatchObject({ status: 'published', mode: 'explore', sourceUrl: enUrl, sourceTitle: title });
    const [request] = isolated.mock.calls[0]!;
    expect(request).toMatchObject({ cwd: workspacePath, permissionMode });
    for (const marker of ['system-context', 'rollover-context', 'latest-summary', 'work-turn-2', 'work-turn-5', 'sourceUrl']) {
      expect(request.prompt).toContain(marker);
    }
    expect(JSON.stringify(request)).not.toMatch(/session-private|work-turn-1|old-segment|other-agent|archived-work|system-tail|latest-tail|turn-tail/);
    expect(JSON.stringify(discover.mock.calls)).not.toMatch(/work-turn|system-context|latest-summary|rollover-context/);
    expect(feed.getPost(published.postId!)).toMatchObject({
      source: 'autonomous', body: explore.body, needsAttention: false, evidence: { links: [{ url: enUrl, title }] },
    });
    expect(db.prepare('SELECT canonical_url FROM autonomous_memory').all()).toEqual([{ canonical_url: article.canonicalUrl }]);
    draft = reply({ ...linkedDraft, sourceUrl: article.canonicalUrl + '#map', topic: '不同话题', body: '不同正文' });
    expect((await runOnce(server, id)).status).toBe('silent');
    draft = thought('A local idea', 'I just read an article online and compared it with notes.txt.');
    expect(await runOnce(server, id)).toMatchObject({ status: 'published', mode: 'thought', sourceUrl: null });
    expect(notifications.list('all')).toMatchObject({ unreadCount: 0, items: [] });
    expect(feed.getAttentionCount()).toBe(0);
    expect(agents.activeRuns()).toEqual([]);
    expect({ agent: agents.get(id), turns: agents.turns(id), runs: agents.runs(id) }).toEqual(before);
    expect(readdirSync(workspacePath)).toEqual(['keep.txt']);
  },
);

it('resolves a relative workspace once for both the CLI working directory and its directory flag', async () => {
  const isolated = vi.fn(async (_request: IsolatedRunRequest) => silent());
  const server = await setup({ adapters: adapter(isolated) });
  const { id } = addAgent(server, { permissionMode: 'trust_workspace' }, { workspacePath: 'src' });
  expect((await runOnce(server, id)).status).toBe('silent');
  expect(isolated.mock.calls[0]![0].cwd).toBe(join(process.cwd(), 'src'));
});

it('prefers an enabled worktree and never removes it on an adapter error', async () => {
  const worktreePath = mkdtempSync(join(process.cwd(), '.test-moments-tree-'));
  onTestFinished(() => rmSync(worktreePath, { recursive: true, force: true }));
  const isolated = vi.fn(async (_request: IsolatedRunRequest) => { throw new Error('provider error'); });
  const server = await setup({ adapters: adapter(isolated) });
  const { id } = addAgent(server, { permissionMode: 'trust_workspace' });
  server.db.prepare('UPDATE agents SET worktree_enabled=1, worktree_path=? WHERE id=?').run(worktreePath, id);
  expect((await runOnce(server, id)).status).toBe('failed');
  expect(isolated.mock.calls[0]![0].cwd).toBe(worktreePath);
  expect(existsSync(worktreePath)).toBe(true);
});

it.each([
  ['safe_approval', linkedDraft],
  ['trust_workspace', { ...linkedDraft, sourceUrl: 'file:///private' }],
  ['full_access', { ...linkedDraft, sourceUrl: 'javascript:alert(1)' }],
  ['trust_workspace', { ...linkedDraft, sourceTitle: '  ' }],
  ['trust_workspace', { ...linkedDraft, sourceUrl: 'https://user@example.org/article' }],
  ['full_access', { ...linkedDraft, sourceUrl: 'http://localhost/notes' }],
  ['trust_workspace', { ...linkedDraft, sourceUrl: 'http://192.168.1.2/private' }],
  ['full_access', { ...linkedDraft, candidateId: 'c1' }],
  ['full_access', { ...explore, candidateId: 'invented' }],
] as const)('rejects disallowed or ambiguous exploration evidence in %s (%#)', async (permissionMode, draft) => {
  const server = await setup({ adapters: adapter(async () => reply(draft)), autonomousOptions: {
    discover: async () => ({ articles: [article], webFetches: 1, errors: [] }),
  } });
  const { id } = addAgent(server, { permissionMode });
  expect((await runOnce(server, id)).postId).toBeNull();
  expect(server.services.feed.list().items).toEqual([]);
  expect(server.db.prepare('SELECT id FROM autonomous_memory').all()).toEqual([]);
});

it('checks canonical URLs and content hashes even if discovery returns previously published material', async () => {
  let candidate = article;
  let draft = { ...explore, candidateId: 'c1' };
  const discover = vi.fn(async (_request: DiscoveryRequest) => ({ articles: [candidate], webFetches: 1, errors: [] }));
  const server = await setup({ adapters: adapter(async () => reply(draft)), autonomousOptions: { discover } });
  server.services.settings.updateAutonomousSettings({ minPostIntervalMinutes: 0 });
  const { id } = addAgent(server);
  const first = await runOnce(server, id);
  expect(first.status).toBe('published');
  candidate = { ...article, url: article.canonicalUrl + '?ref=other', contentHash: 'b'.repeat(64) };
  draft = { ...draft, topic: '长椅', body: '步道沿线多几把长椅，就多了几次停下来听鸟鸣的机会。' };
  expect((await runOnce(server, id)).status).toBe('silent');
  candidate = { ...article, url: 'https://mirror.example/story', canonicalUrl: 'https://mirror.example/story' };
  draft = { ...draft, topic: '河岸', body: '沿岸的浅滩上常常能看到水鸟在石头旁边觅食。' };
  expect((await runOnce(server, id)).status).toBe('silent');
  expect(discover).toHaveBeenCalledTimes(3);
  for (const [request] of discover.mock.calls.slice(1)) {
    expect(request.seenCanonicalUrls.has(article.canonicalUrl)).toBe(true);
    expect(request.seenContentHashes.has(article.contentHash)).toBe(true);
  }
  expect(server.services.feed.list().items).toMatchObject([{ id: first.postId }]);
  expect(server.db.prepare('SELECT canonical_url, content_hash FROM autonomous_memory').all()).toEqual([
    { canonical_url: article.canonicalUrl, content_hash: article.contentHash },
  ]);
});

it.each([
  { reason: 'unknown candidate', articles: [article], draft: reply({ ...explore, candidateId: 'invented' }) },
  { reason: 'offline exploration', articles: [], draft: reply({ ...explore, candidateId: 'c1' }) },
  { reason: 'invented thought URL', articles: [], draft: thought('散步', '来这里散步吧 https://invented.example/park') },
  { reason: 'invented exploration URL', articles: [article], draft: reply({ ...explore, candidateId: 'c1',
    body: '公园地图见 https://invented.example/map' }) },
  { reason: 'blank exploration', articles: [article], draft: reply({ ...explore, candidateId: 'c1', body: '  ' }) },
  { reason: 'invented browsing', articles: [], draft: thought('散步', '我刚刚读了一篇网页，讲的是城市散步。') },
  { reason: 'invented English browsing', articles: [], draft: thought('Parks', 'I just read an article online about parks.') },
  { reason: 'blank thought', articles: [], draft: thought('散步', '   ') },
])('stays silent on $reason without publishing evidence or memory', async ({ articles, draft }) => {
  const discover = async () => ({ articles, webFetches: 1, errors: articles.length ? [] : ['offline'] });
  const server = await setup({ adapters: adapter(async () => draft), autonomousOptions: { discover } });
  const { id } = addAgent(server, { permissionMode: 'safe_approval' });
  expect(await runOnce(server, id)).toMatchObject({ status: 'silent', postId: null, modelCalls: 1 });
  expect(server.services.feed.list().items).toEqual([]);
  expect(server.db.prepare('SELECT id FROM autonomous_memory').all()).toEqual([]);
});

it('allows an offline thought without a link and rejects normalized body and topic duplicates independently', async () => {
  const discover = vi.fn(async () => ({ articles: [], webFetches: 2, errors: ['offline'] }));
  let draft = thought('City walks', 'A little shade makes a long walk feel short.');
  const server = await setup({ adapters: adapter(async () => draft), autonomousOptions: { discover } });
  server.services.settings.updateAutonomousSettings({ minPostIntervalMinutes: 0 });
  const { id } = addAgent(server);
  const published = await runOnce(server, id);
  expect(published).toMatchObject({ status: 'published', mode: 'thought', sourceUrl: null, sourceTitle: null, webFetches: 2 });
  const post = server.services.feed.getPost(published.postId!);
  expect(post.body).toBe('A little shade makes a long walk feel short.');
  expect(post.evidence.links ?? []).toEqual([]);
  draft = thought('Afternoon shade', 'a little   SHADE makes a long walk feel short.');
  expect((await runOnce(server, id)).status).toBe('silent');
  draft = thought('CITY   walks', 'One narrow bridge connects the river paths on opposite banks.');
  expect((await runOnce(server, id)).status).toBe('silent');
  expect(discover).toHaveBeenCalledTimes(3);
  expect(server.services.feed.list().items).toHaveLength(1);
  expect(server.db.prepare('SELECT kind FROM autonomous_memory').all()).toEqual([{ kind: 'thought' }]);
});

it.each([
  ['direct_message', 'safe_approval'], ['human_post_mention', 'safe_approval'],
  ['direct_message', 'trust_workspace'], ['human_post_mention', 'full_access'],
] as const)(
  'preempts on %s in %s before dispatch even if the isolated model never acknowledges abort',
  async (triggerType, permissionMode) => {
    const model = blockedModel();
    const server = await setup({ adapters: adapter(model.runIsolated) });
    const { agents, autonomous, chat, feed, orchestrator } = server.services;
    const { id, handle } = addAgent(server, { permissionMode });
    try {
      expect((await manual(server, id)).statusCode).toBe(202);
      const request = await model.request;
      expect(request.signal.aborted).toBe(false);
      if (triggerType === 'direct_message') chat.send(id, { body: '先回我这条私信' });
      else feed.createHumanPost({ body: '@' + handle + ' 帮忙看一下' });
      expect(request.signal.aborted).toBe(true);
      await orchestrator.waitForIdle();
      expect(agents.runs(id)).toMatchObject([{ triggerType, status: 'succeeded' }]);
      expect(agents.turns(id).at(-1)).toMatchObject({ role: 'assistant', content: '收到' });
    } finally {
      model.release();
    }
    await autonomous.waitForIdle();
    expect((await status(server, id)).lastRun).toMatchObject({ status: 'preempted', postId: null });
    expect(feed.list({ authorType: 'agent' }).items).toEqual([]);
    expect(server.db.prepare('SELECT id FROM autonomous_memory').all()).toEqual([]);
    expect(existsSync((await model.request).cwd)).toBe(permissionMode !== 'safe_approval');
  },
);

it('preempts a workspace run when the agent is moved, and keeps the old directory', async () => {
  const model = blockedModel();
  const server = await setup({ adapters: adapter(model.runIsolated) });
  const { id } = addAgent(server, { permissionMode: 'trust_workspace' });
  try {
    await server.services.autonomous.triggerManual(id);
    const request = await model.request;
    server.services.agents.update(id, { workspacePath: join(process.cwd(), 'src') });
    expect(request.signal.aborted).toBe(true);
  } finally {
    model.release();
  }
  await server.services.autonomous.waitForIdle();
  expect((await status(server, id)).lastRun?.status).toBe('preempted');
  expect(existsSync((await model.request).cwd)).toBe(true);
});

it.each(['disable', 'archive', 'pause', 'downgrade'])('aborts on %s and ignores the isolated adapter’s late result', async change => {
  const model = blockedModel();
  const server = await setup({ adapters: adapter(model.runIsolated) });
  const { id } = addAgent(server);
  const url = '/api/agents/' + id;
  try {
    expect((await manual(server, id)).statusCode).toBe(202);
    const { signal } = await model.request;
    const response = change === 'archive'
      ? await server.app.inject({ method: 'POST', url: url + '/lifecycle', payload: { status: 'archived' } })
      : await server.app.inject({ method: 'PATCH', url: change === 'pause' ? '/api/settings' : url,
        payload: { autonomous: change === 'pause' ? { paused: true }
          : change === 'downgrade' ? { permissionMode: 'trust_workspace' } : { enabled: false } } });
    expect(response.statusCode).toBe(200);
    expect(signal.aborted).toBe(true);
  } finally {
    model.release();
  }
  await server.services.autonomous.waitForIdle();
  expect((await status(server, id)).lastRun).toMatchObject({ status: 'preempted', postId: null });
  expect(server.services.feed.list().items).toEqual([]);
  expect(server.db.prepare('SELECT id FROM autonomous_memory').all()).toEqual([]);
});

it('keeps each agent’s name and avatar on bookmarks for an autonomous post and its reply', async () => {
  const server = await setup({ adapters: adapter(async () => thought()) });
  const { bookmarks, feed } = server.services;
  const author = addAgent(server, { allowWeb: false }, { avatar: '🌳' });
  const responder = addAgent(server, {}, { displayName: '邻居', avatar: '🐦' });
  const { postId } = await runOnce(server, author.id);
  const comment = feed.createAgentComment(responder.id, postId!, { body: '我也看到了。' });
  bookmarks.create({ targetType: 'post', targetId: postId! });
  bookmarks.create({ targetType: 'comment', targetId: comment.id });

  const items = bookmarks.list('all');
  expect(items.find(item => item.targetType === 'post')).toMatchObject({
    post: { id: postId, source: 'autonomous', authorAgent: { id: author.id, displayName: '林间', avatar: '🌳' } },
  });
  expect(items.find(item => item.targetType === 'comment')).toMatchObject({
    comment: { id: comment.id, authorAgent: { id: responder.id, displayName: '邻居', avatar: '🐦' } },
  });
});

it('dispatches an ordinary comment to the autonomous author and marks only the reply unread', async () => {
  const discover = vi.fn<typeof discoverPublicArticles>();
  const run = vi.fn<AgentAdapter['run']>(async () => ({ replyText: '那是一棵银杏。' }));
  const server = await setup({ adapters: adapter(async () => thought(), run), autonomousOptions: { discover } });
  const { agents, feed, orchestrator, notifications } = server.services;
  const { id } = addAgent(server, { allowWeb: false }, { systemPrompt: 'private-reply-canary' });
  const published = await runOnce(server, id);
  expect(discover).not.toHaveBeenCalled();
  expect(published).toMatchObject({ status: 'published', webFetches: 0 });
  const post = feed.getPost(published.postId!);
  expect(post.needsAttention).toBe(false);
  expect(agents.turns(id)).toEqual([]);
  expect(agents.runs(id)).toEqual([]);
  expect(notifications.list('all')).toMatchObject({ unreadCount: 0, items: [] });
  const body = '那是什么树？';
  const response = await server.app.inject({ method: 'POST', url: '/api/posts/' + post.id + '/comments', payload: { body } });
  expect(response.statusCode).toBe(201);
  await orchestrator.waitForIdle();
  expect(run).toHaveBeenCalledOnce();
  const [context] = run.mock.calls[0]!;
  expect(context.run).toMatchObject({ agentId: id, triggerType: 'comment', postId: post.id, triggerCommentId: response.json().id });
  expect(context.prompt).toContain(post.body);
  expect(context.prompt).toContain(body);
  const thread = feed.getPost(post.id);
  expect(thread.comments).toMatchObject([
    { authorType: 'human', body },
    { authorAgentId: id, parentCommentId: response.json().id, body: '那是一棵银杏。', runId: context.run.id },
  ]);
  const content = [thread, ...thread.comments].map(({ body, evidence }) => ({ body, evidence }));
  expect(JSON.stringify(content)).not.toContain('private-reply-canary');
  const answer = thread.comments[1]!;
  expect(answer.unreadKey).toBe('comment:' + answer.id);
  expect(thread.needsAttention).toBe(true);
  expect(thread).not.toHaveProperty('unreadKey');
  expect(notifications.list('all')).toMatchObject({
    unreadCount: 1, items: [{ kind: 'comment', commentId: answer.id, postId: post.id, read: false }],
  });
});

const morning = new Date(2026, 5, 10, 8);
const minute = 60_000;
const allDay = { activeStart: '00:00', activeEnd: '00:00', allowWeb: false };
const ordinaryRun = async () => ({ replyText: '日常工作进展' });
const freshThought = (n: number) => ({
  replyText: JSON.stringify({ action: 'thought', topic: '新问题 ' + n, body: '新想法 ' + n }),
});

async function clockApp(runIsolated: NonNullable<AgentAdapter['runIsolated']>) {
  let time = morning.getTime();
  const server = await setup({ enableAutonomous: true, adapters: { codex_cli: { run: ordinaryRun, runIsolated } },
    autonomousOptions: { now: () => new Date(time), random: () => 0.5 } });
  const { db, services: { autonomous } } = server;
  function due(...ids: string[]) {
    for (const id of ids) db.prepare('UPDATE agent_autonomous_configs SET next_wakeup_at=? WHERE agent_id=?')
      .run(new Date(time).toISOString(), id);
    return autonomous.runScheduledTick();
  }
  return { server, autonomous, db, due, advance: (minutes: number) => { time += minutes * minute; } };
}

it('does not start a manual or scheduled run during a worktree change', async () => {
  const { server, db, due, autonomous } = await clockApp(async () => silent());
  const { id } = addAgent(server, allDay);
  await withWorkspaceChange(db, id, async () => {
    await due(id);
    expect(autonomous.status(id).lastRun).toBeNull();
    expect((await manual(server, id)).statusCode).toBe(409);
  });
  expect((await runOnce(server, id)).status).toBe('silent');
});

it('leaves existing agents opted out over a full day and dispatches their usual cron task', async () => {
  const dataDir = mkdtempSync(join(process.cwd(), '.test-autonomous-upgrade-'));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'old.sqlite');
  const old = new DatabaseSync(dbPath);
  const id = 'existing';
  try {
    runMigrations(old, 12);
    old.prepare(`INSERT INTO agents (id, handle, display_name, avatar, category, adapter_type, workspace_path,
      cron_enabled, cron_expr, cron_catch_up_enabled, created_at, updated_at)
      VALUES (?, 'existing', '原有 Agent', '🌳', 'work', 'codex_cli', ?, 1, '0 12 * * *', 0, ?, ?)`)
      .run(id, process.cwd(), morning.toISOString(), morning.toISOString());
  } finally {
    old.close();
  }
  const isolated = vi.fn(async () => freshThought(1));
  const server = await setup({ dbPath, deferStart: true, enableCron: true, providerOptions: noLocalProviders,
    autonomousOptions: { now: () => new Date() }, adapters: adapter(isolated, ordinaryRun) });
  const { agents, autonomous, orchestrator, feed } = server.services;
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(morning);
  server.startRuntime();
  await vi.advanceTimersByTimeAsync(24 * 60 * minute);
  await orchestrator.waitForIdle();
  await autonomous.waitForIdle();
  expect(agents.get(id).autonomous.enabled).toBe(false);
  expect(autonomous.status(id)).toMatchObject({ nextWakeupAt: null, todayWakeups: 0, lastRun: null });
  expect(isolated).not.toHaveBeenCalled();
  expect(agents.runs(id)).toMatchObject([{ triggerType: 'cron', status: 'succeeded' }]);
  expect(feed.list().items).toMatchObject([{ source: 'cron', body: '日常工作进展' }]);
});

it('recovers stale rows, keeps same-day counters and skips missed wakeups after restart or sleep', async () => {
  const isolated = vi.fn(async () => freshThought(1));
  const { server, autonomous, db, advance } = await clockApp(isolated);
  const { id } = addAgent(server, allDay);
  await autonomous.stop();
  const before = new Date(morning.getTime() - minute).toISOString();
  db.prepare(`INSERT INTO autonomous_runs (id, agent_id, trigger, local_day, status, started_at)
    VALUES ('stale', ?, 'scheduled', '2026-06-10', 'running', ?)`).run(id, before);
  db.prepare('UPDATE agent_autonomous_configs SET next_wakeup_at=?').run(before);
  autonomous.start();
  const status = autonomous.status(id);
  expect(status).toMatchObject({ todayWakeups: 1, todayPosts: 0, running: false, lastRun: {
    status: 'failed', errorMessage: '服务重启，上次自主活动已中断', finishedAt: morning.toISOString(),
  } });
  expect(Date.parse(status.nextWakeupAt!)).toBeGreaterThan(morning.getTime());
  advance(24 * 60);
  await autonomous.runScheduledTick();
  expect(Date.parse(autonomous.status(id).nextWakeupAt!)).toBeGreaterThan(morning.getTime() + 24 * 60 * minute);
  expect(autonomous.status(id)).toMatchObject({ todayWakeups: 0, lastRun: { id: 'stale' } });
  expect(isolated).not.toHaveBeenCalled();
});

it('charges malformed output, exceptions and silence as wakeups, including across restarts', async () => {
  const isolated = vi.fn().mockResolvedValueOnce({ replyText: 'bad json' })
    .mockRejectedValueOnce(new Error('adapter down'))
    .mockResolvedValueOnce({ replyText: '{"action":"silent","reason":"无新意"}' });
  const { server, autonomous, due } = await clockApp(isolated);
  const { id } = addAgent(server, { ...allDay, maxWakeupsPerDay: 3 });
  for (const [i, status] of ['failed', 'failed', 'silent'].entries()) {
    await due(id);
    expect(autonomous.status(id)).toMatchObject({ todayWakeups: i + 1, todayPosts: 0, lastRun: {
      status, trigger: 'scheduled', modelCalls: 1, webFetches: 0, finishedAt: morning.toISOString(),
    } });
  }
  await autonomous.stop();
  autonomous.start();
  await due(id);
  expect(isolated).toHaveBeenCalledTimes(3);
  expect(autonomous.status(id)).toMatchObject({ todayWakeups: 3, lastRun: { mode: 'silent' } });
});

it.each(['safe_approval', 'trust_workspace', 'full_access'] as const)(
  'checks the window, pause, queue, per-agent limit, global budget and cooldown in %s', async permissionMode => {
    let calls = 0;
    const { server, autonomous, db, due, advance } = await clockApp(async () => freshThought(++calls));
    const { settings, agents } = server.services;
    const { id } = addAgent(server, { ...allDay, permissionMode, activeStart: '09:00', activeEnd: '17:00' });
    const other = addAgent(server, { ...allDay, permissionMode }, { displayName: '另一位' }).id;
    await due(id);
    advance(60);
    settings.updateAutonomousSettings({ paused: true });
    await due(id);
    settings.updateAutonomousSettings({ paused: false, dailyPostLimit: 2, minPostIntervalMinutes: 60 });
    const queued = insertQueuedRun(db, { agentId: id, triggerType: 'progress_report', promptText: '进度' });
    await due(id);
    expect(autonomous.status(id)).toMatchObject({ lastRun: null, todayWakeups: 0 });
    db.prepare("UPDATE agent_runs SET status='cancelled' WHERE id=?").run(queued.id);
    await due(id);
    advance(59);
    await due(id);
    expect(autonomous.status(id)).toMatchObject({ todayPosts: 1, todayWakeups: 1 });
    advance(1);
    await due(id);
    expect(autonomous.status(id)).toMatchObject({ todayPosts: 2, globalTodayPosts: 2 });
    await autonomous.stop();
    autonomous.start();
    advance(60);
    await due(other);
    expect(autonomous.status(other)).toMatchObject({ todayPosts: 0, todayWakeups: 0, globalTodayPosts: 2 });
    settings.updateAutonomousSettings({ dailyPostLimit: 3 });
    await due(id);
    expect(calls).toBe(2);
    agents.update(id, { autonomous: { maxPostsPerDay: 3, minPostIntervalMinutes: 120 } });
    await due(id);
    expect(calls).toBe(2);
    agents.update(id, { autonomous: { minPostIntervalMinutes: 0 } });
    await due(id);
    expect(autonomous.status(id)).toMatchObject({ todayPosts: 3, todayWakeups: 3 });
  },
);

it('serializes two simultaneous publications against the last global slot and emits only after commit', async () => {
  const both = deferred<void>();
  let calls = 0;
  const { server, autonomous, db, due } = await clockApp(async () => {
    if (++calls === 2) both.resolve();
    await both.promise;
    return freshThought(1);
  });
  server.services.settings.updateAutonomousSettings({ dailyPostLimit: 1 });
  const first = addAgent(server, allDay).id;
  const second = addAgent(server, { ...allDay, permissionMode: 'trust_workspace' }, { displayName: '另一位' }).id;
  const events: string[] = [];
  vi.spyOn(server.services.sse, 'broadcast').mockImplementation(event => {
    if (event.type === 'post.created') events.push(db.isTransaction ? 'uncommitted' : event.data.id);
  });
  await due(first, second);
  const statuses = [first, second].map(id => autonomous.status(id));
  expect(statuses.map(s => s.lastRun?.status).sort()).toEqual(['published', 'skipped']);
  expect(statuses.map(s => s.todayWakeups).sort()).toEqual([0, 1]);
  expect(db.prepare('SELECT post_id FROM autonomous_memory').all()).toEqual([{ post_id: events[0] }]);
  expect(events).toEqual([server.services.feed.list().items[0]!.id]);
});

it.each(['terminal', 'queued', 'running', 'cooldown', 'agent limit', 'rollback'] as const)(
  'guards the publication transaction after the model starts (%s)', async change => {
    const started = deferred<void>();
    const release = deferred<void>();
    const { server, autonomous, db, due } = await clockApp(async () => {
      started.resolve();
      await release.promise;
      return freshThought(1);
    });
    const { id } = addAgent(server, { ...allDay, maxPostsPerDay: change === 'cooldown' ? 2 : 1 });
    const events = vi.spyOn(server.services.sse, 'broadcast');
    const tick = due(id);
    await started.promise;
    const runId = autonomous.status(id).lastRun!.id;
    if (change === 'terminal') {
      db.prepare("UPDATE autonomous_runs SET status='silent', mode='silent', finished_at=? WHERE id=?")
        .run(morning.toISOString(), runId);
    } else if (change === 'queued' || change === 'running') {
      const user = insertQueuedRun(db, { agentId: id, triggerType: 'progress_report', promptText: '进度' });
      db.prepare('UPDATE agent_runs SET status=? WHERE id=?').run(change, user.id);
    } else if (change === 'rollback') {
      db.exec(`CREATE TRIGGER fail_memory BEFORE INSERT ON autonomous_memory
        BEGIN SELECT RAISE(ABORT, 'memory unavailable'); END`);
    } else {
      const at = new Date(morning.getTime() - minute).toISOString();
      db.prepare(`INSERT INTO autonomous_runs (id, agent_id, trigger, local_day, status, started_at, finished_at)
        VALUES ('other', ?, 'scheduled', ?, 'published', ?, ?)`)
        .run(id, '2026-06-10', at, at);
      if (change === 'agent limit') server.services.settings.updateAutonomousSettings({ minPostIntervalMinutes: 0 });
    }
    release.resolve();
    await tick;
    const run = db.prepare('SELECT status, model_calls FROM autonomous_runs WHERE id=?').get(runId);
    expect(run).toEqual(change === 'terminal' ? { status: 'silent', model_calls: 0 }
      : { status: change === 'rollback' ? 'failed' : 'skipped', model_calls: 1 });
    expect(db.prepare('SELECT * FROM posts').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM autonomous_memory').all()).toEqual([]);
    expect(events.mock.calls.some(([event]) => event.type === 'post.created')).toBe(false);
  },
);

it('uses the local calendar, staggers future wakeups and handles overnight, tiny and all-day windows', () => {
  const late = new Date(2026, 11, 31, 23, 59, 55);
  expect(localDay(late)).toBe('2026-12-31');
  expect(localDay(new Date(2027, 0, 1, 0, 1))).toBe('2027-01-01');
  expect(isWithinActiveWindow(late, '22:00', '02:00')).toBe(true);
  expect(isWithinActiveWindow(new Date(2027, 0, 1, 1), '22:00', '02:00')).toBe(true);
  expect(isWithinActiveWindow(morning, '22:00', '02:00')).toBe(false);
  expect(isWithinActiveWindow(morning, '08:00', '23:30')).toBe(true);
  expect(isWithinActiveWindow(late, '08:00', '23:30')).toBe(false);
  expect(isWithinActiveWindow(late, '00:00', '00:00')).toBe(true);
  for (const [activeStart, activeEnd] of [['08:00', '23:30'], ['22:00', '02:00'], ['00:00', '00:00'],
    ['09:00', '09:01']] as const) {
    const config = { ...defaultAutonomousAgentConfig(), activeStart, activeEnd };
    for (const now of [morning, late]) {
      const next = computeNextWakeup(now, config, () => 0.5);
      expect(next.getTime()).toBeGreaterThan(now.getTime());
      expect(isWithinActiveWindow(next, activeStart, activeEnd)).toBe(true);
      if (activeEnd !== '09:01') expect(next.getTime() - now.getTime()).toBeGreaterThanOrEqual(15 * minute);
    }
  }
  const config = defaultAutonomousAgentConfig();
  const early = computeNextWakeup(morning, config, () => 0);
  expect(early.getTime()).toBeLessThan(computeNextWakeup(morning, config, () => 0.9).getTime());
  expect(computeNextWakeup(morning, { ...config, maxWakeupsPerDay: 2 }, () => 0).getTime()).toBeGreaterThan(early.getTime());
});

it.each([
  { lateMs: 2_000, wakeups: 1 },
  { lateMs: 2 * minute, wakeups: 1 },
  { lateMs: 2 * minute + 1, wakeups: 0 },
  { lateMs: 10 * minute, wakeups: 0 },
])('applies the two-minute grace window when the timer fires $lateMs ms late', async ({ lateMs, wakeups }) => {
  const isolated = vi.fn(async () => silent());
  const { server, autonomous, advance } = await clockApp(isolated);
  const { id } = addAgent(server, allDay);
  const now = Date.parse(autonomous.status(id).nextWakeupAt!) + lateMs;
  advance((now - morning.getTime()) / minute);

  await autonomous.runScheduledTick();
  const next = autonomous.status(id).nextWakeupAt!;
  expect(Date.parse(next)).toBeGreaterThan(now);
  await autonomous.runScheduledTick();
  expect(isolated).toHaveBeenCalledTimes(wakeups);
  expect(autonomous.status(id)).toMatchObject({
    nextWakeupAt: next, todayWakeups: wakeups,
    lastRun: wakeups ? { trigger: 'scheduled', status: 'silent' } : null,
  });
});

it('arms a single timer, skips a suspended interval and drives the next due agent exactly once', async () => {
  const isolated = vi.fn(async () => freshThought(1));
  const { server, autonomous, advance } = await clockApp(isolated);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = addAgent(server, { ...allDay, maxWakeupsPerDay: 24 }).id;
  const second = addAgent(server, allDay, { displayName: '另一位' }).id;
  expect(vi.getTimerCount()).toBe(1);
  advance(24 * 60);
  await vi.advanceTimersByTimeAsync(minute);
  expect(isolated).not.toHaveBeenCalled();
  const until = Date.parse(autonomous.status(first).nextWakeupAt!) - (morning.getTime() + 24 * 60 * minute);
  expect(until).toBeGreaterThan(0);
  advance(until / minute);
  await vi.advanceTimersByTimeAsync(minute);
  await autonomous.waitForIdle();
  expect(autonomous.status(first)).toMatchObject({ todayPosts: 1, todayWakeups: 1 });
  expect(autonomous.status(second).lastRun).toBeNull();
  server.services.agents.setLifecycle(first, 'archived');
  expect(autonomous.status(first).nextWakeupAt).toBeNull();
  await autonomous.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps discovery and model history bounded to this agent and budgets each call', async () => {
  const discover = vi.fn(async (_request: DiscoveryRequest) => ({ articles: [], webFetches: 8, errors: [] }));
  const isolated = vi.fn(async (_request: IsolatedRunRequest) => silent());
  const server = await setup({ adapters: adapter(isolated), autonomousOptions: { discover } });
  const { id } = addAgent(server, { language: 'en', permissionMode: 'safe_approval' });
  const other = addAgent(server, {}, { displayName: '邻居' });
  const insert = server.db.prepare(`INSERT INTO autonomous_memory
    (id,agent_id,kind,topic,summary,canonical_url,content_hash,created_at) VALUES (?,?,'explore',?,?,?,?,?)`);
  for (let i = 0; i <= 101; i++) {
    insert.run('item-' + i, i === 101 ? other.id : id, 'topic-' + i, 'summary-' + i, 'https://example.org/' + i,
      'hash-' + i, morning.toISOString());
  }
  expect(await runOnce(server, id)).toMatchObject({ status: 'silent', webFetches: 8, modelCalls: 1 });
  const [request] = discover.mock.calls[0]!;
  expect(request).toMatchObject({ language: 'en', maxArticles: 3, maxFetches: 8 });
  expect(request.seenCanonicalUrls.size).toBe(100);
  expect(request.seenContentHashes.size).toBe(100);
  expect(request.seenCanonicalUrls.has('https://example.org/0')).toBe(false);
  expect(request.seenContentHashes.has('hash-101')).toBe(false);
  expect(request.seenCanonicalUrls.has('https://example.org/100')).toBe(true);
  expect(request.seenContentHashes.has('hash-1')).toBe(true);
  const { prompt, signal } = isolated.mock.calls[0]![0];
  expect(signal).toBe(request.signal);
  expect(prompt).toContain('summary-100');
  expect(prompt).toContain('summary-86');
  expect(prompt).not.toMatch(/summary-(?:85|101)|hash-|example\.org/);
  expect(prompt).toMatch(/英文|English/);
  expect(prompt).toMatch(/禁止 explore|do not explore/i);
});

it('fails closed when an adapter cannot isolate a run and never falls back to a work session', async () => {
  const run = vi.fn(ordinaryRun);
  const server = await setup({ adapters: { codex_cli: { run } } });
  const { id } = addAgent(server);
  expect(await runOnce(server, id)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('隔离'),
    modelCalls: 0, webFetches: 0 });
  expect(run).not.toHaveBeenCalled();
  expect(server.services.feed.list().items).toHaveLength(0);
  expect((await server.app.inject('/api/agents/missing/autonomous/status')).statusCode).toBe(404);
  expect((await manual(server, 'missing')).statusCode).toBe(404);
});

it('aborts discovery on shutdown, drains late work and never starts the model', async () => {
  const started = deferred<AbortSignal>();
  const release = deferred<void>();
  const isolated = vi.fn(async () => thought());
  const server = await setup({ adapters: adapter(isolated), autonomousOptions: {
    discover: async request => {
      started.resolve(request.signal);
      await release.promise;
      return { articles: [article], webFetches: 2, errors: [] };
    },
  } });
  const { autonomous } = server.services;
  const { id } = addAgent(server);
  const events = vi.spyOn(server.services.sse, 'broadcast');
  let drained = false;
  try {
    await autonomous.triggerManual(id);
    const signal = await started.promise;
    const stopped = autonomous.stop().then(() => { drained = true; });
    expect(signal.aborted).toBe(true);
    await Promise.resolve();
    expect(drained).toBe(false);
    release.resolve();
    await stopped;
  } finally {
    release.resolve();
  }
  expect(isolated).not.toHaveBeenCalled();
  expect(autonomous.status(id)).toMatchObject({ running: false, todayWakeups: 1, todayPosts: 0,
    lastRun: { status: 'preempted', modelCalls: 0, webFetches: 2 } });
  expect(events.mock.calls.map(([event]) => event)).toMatchObject([
    { type: 'autonomous.status', data: { running: true, lastRun: { status: 'running' } } },
    { type: 'autonomous.status', data: { running: false, lastRun: { status: 'preempted' } } },
  ]);
});

it('honors a lower wakeup cap while a scheduled model call is in flight', async () => {
  const model = blockedModel();
  let first = true;
  const { server, autonomous, due } = await clockApp(async request => {
    if (!first) return model.runIsolated(request);
    first = false;
    return silent();
  });
  const { id } = addAgent(server, { ...allDay, maxPostsPerDay: 1, maxWakeupsPerDay: 2 });
  await due(id);
  const tick = due(id);
  try {
    await model.request;
    server.services.agents.update(id, { autonomous: { maxWakeupsPerDay: 1 } });
  } finally {
    model.release();
  }
  await tick;
  expect(autonomous.status(id)).toMatchObject({ todayWakeups: 1, todayPosts: 0, lastRun: { status: 'skipped' } });
  expect(server.services.feed.list().items).toEqual([]);
});

it('applies pause, time windows and publication limits to automatic wakeups while keeping manual runs available', async () => {
  let calls = 0;
  const { server, autonomous, due } = await clockApp(async () => freshThought(++calls));
  const { id } = addAgent(server, { ...allDay, activeStart: '14:00', activeEnd: '15:00',
    maxWakeupsPerDay: 1, maxPostsPerDay: 1 });
  server.services.settings.updateAutonomousSettings({ paused: true, dailyPostLimit: 0 });
  await due(id);
  expect(autonomous.status(id).lastRun).toBeNull();
  expect((await runOnce(server, id)).status).toBe('published');
  expect((await runOnce(server, id)).status).toBe('published');
  expect(autonomous.status(id)).toMatchObject({ todayPosts: 2, globalTodayPosts: 2, todayWakeups: 2 });
});

it('keeps autonomous content out of the first cron briefing and preempts a new draft on dispatch', async () => {
  const model = blockedModel();
  let first = true;
  const run = vi.fn<AgentAdapter['run']>(ordinaryRun);
  const server = await setup({ adapters: adapter(async request => {
    if (!first) return model.runIsolated(request);
    first = false;
    return thought('散步', '这不是工作简报');
  }, run) });
  const { id } = addAgent(server, allDay, { cronEnabled: true, cronExpr: '0 8 * * *' });
  const { autonomous, cron, orchestrator, agents } = server.services;
  expect((await runOnce(server, id)).status).toBe('published');
  try {
    await autonomous.triggerManual(id);
    const request = await model.request;
    cron.start(morning);
    cron.stop();
    expect(request.signal.aborted).toBe(true);
    await orchestrator.waitForIdle();
  } finally {
    model.release();
  }
  await autonomous.waitForIdle();
  expect(autonomous.status(id).lastRun?.status).toBe('preempted');
  expect(agents.runs(id)).toMatchObject([{ triggerType: 'cron_catch_up', status: 'succeeded' }]);
  expect(run.mock.calls[0]![0].prompt).not.toContain('这不是工作简报');
});

it('preempts an autonomous draft for a rollover and remains busy until the rollover finishes', async () => {
  const model = blockedModel();
  const resume = deferred<void>();
  const server = await setup({ adapters: { ...adapter(model.runIsolated),
    acp: { run: ordinaryRun, disposeAgent: () => resume.promise } } });
  const { id } = addAgent(server, allDay);
  const { orchestrator, autonomous } = server.services;
  try {
    await autonomous.triggerManual(id);
    const { signal } = await model.request;
    const rollover = orchestrator.rollover(id);
    expect(signal.aborted).toBe(true);
    model.release();
    await autonomous.waitForIdle();
    expect(orchestrator.isBusy(id)).toBe(true);
    expect((await manual(server, id)).statusCode).toBe(409);
    resume.resolve();
    await rollover;
    expect(orchestrator.isBusy(id)).toBe(false);
    expect(autonomous.status(id).lastRun?.status).toBe('preempted');
  } finally {
    resume.resolve();
    model.release();
  }
});

it('rejects a recycled exploration body even if the next post changes its topic and mode', async () => {
  let draft = reply({ ...explore, candidateId: 'c1' });
  const server = await setup({ adapters: adapter(async () => draft), autonomousOptions: {
    discover: async () => ({ articles: [article], webFetches: 1, errors: [] }),
  } });
  const { id } = addAgent(server);
  expect((await runOnce(server, id)).status).toBe('published');
  draft = thought('散步随想', explore.body);
  expect((await runOnce(server, id)).status).toBe('silent');
  expect(server.services.feed.list().items).toHaveLength(1);
});

it.each(['safe_approval', 'trust_workspace', 'full_access'] as const)(
  'cleans up fresh temporary directories on success and failure in %s when isolation or a missing workspace requires one', async permissionMode => {
    const root = mkdtempSync(join(process.cwd(), '.test-isolated-directories-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, 'new-data');
    const dirs: string[] = [];
    const server = await setup({ dataDir, adapters: adapter(async ({ cwd }) => {
      dirs.push(cwd);
      expect(readdirSync(cwd)).toEqual([]);
      writeFileSync(join(cwd, 'output'), 'temporary');
      if (dirs.length === 1) throw new Error('private model diagnostic');
      return silent();
    }) });
    const { id } = addAgent(server, { ...allDay, permissionMode }, {
      workspacePath: permissionMode === 'safe_approval' ? root : join(root, 'missing'),
    });
    const first = await runOnce(server, id);
    expect(first).toMatchObject({ status: 'failed', modelCalls: 1 });
    expect(first.errorMessage).not.toContain('private model diagnostic');
    expect((await runOnce(server, id)).status).toBe('silent');
    expect(new Set(dirs).size).toBe(2);
    for (const dir of dirs) {
      expect(dir.startsWith(join(dataDir, 'autonomous-run-'))).toBe(true);
      expect(existsSync(dir)).toBe(false);
    }
  },
);
