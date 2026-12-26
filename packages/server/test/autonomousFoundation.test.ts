import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server.js';
import { insertQueuedRun } from '../src/services/runQueue.js';

let server: Awaited<ReturnType<typeof createApp>>;
beforeEach(async () => { server = await createApp({ dbPath: ':memory:', deferStart: true }); });
afterEach(async () => { await server.close(); });

const agentInput = {
  displayName: '助手', adapterType: 'codex_cli', workspacePath: process.cwd(), sessionRef: 'keep-me',
} as const;

it('persists partial autonomous edits during queued and running tasks without resetting the session', async () => {
  const { app, db, services: { agents } } = server;
  const created = await app.inject({ method: 'POST', url: '/api/agents', payload: {
    ...agentInput, autonomous: { enabled: true, persona: '作家', maxWakeupsPerDay: 8, interests: [' 设计 ', '设计'] },
  } });
  expect(created.statusCode).toBe(201);
  const { id } = created.json().agent;
  const url = '/api/agents/' + id;
  expect(agents.get(id).autonomous).toMatchObject({
    enabled: true, persona: '作家', interests: ['设计'], maxWakeupsPerDay: 8, maxPostsPerDay: 2,
  });
  const run = insertQueuedRun(db, { agentId: id, triggerType: 'progress_report', promptText: '进度' });
  const patch = (payload: object) => app.inject({ method: 'PATCH', url, payload });
  const wakeup = () => db.prepare('SELECT next_wakeup_at FROM agent_autonomous_configs WHERE agent_id=?').get(id);
  db.prepare('UPDATE agent_autonomous_configs SET next_wakeup_at=? WHERE agent_id=?').run('later', id);
  expect((await patch({ bio: '简介' })).statusCode).toBe(200);
  expect(wakeup()).toEqual({ next_wakeup_at: 'later' });
  expect((await patch({ autonomous: { maxPostsPerDay: 6 } })).statusCode).toBe(200);
  expect(wakeup()).toEqual({ next_wakeup_at: null });
  db.prepare("UPDATE agent_runs SET status='running' WHERE id=?").run(run.id);
  expect((await patch({ displayName: '新名字', autonomous: { allowWeb: false } })).statusCode).toBe(200);
  expect((await app.inject(url)).json()).toMatchObject({
    displayName: '新名字', sessionRef: 'keep-me', bio: '简介',
    autonomous: { enabled: true, persona: '作家', allowWeb: false, maxWakeupsPerDay: 8, maxPostsPerDay: 6 },
  });
  expect((await patch({ sessionRef: 'different' })).statusCode).toBe(409);
});

it('validates quotas after applying defaults or merging with stored limits and rolls back invalid changes', async () => {
  const { app, services: { agents } } = server;
  const invalid = await app.inject({ method: 'POST', url: '/api/agents', payload: {
    ...agentInput, autonomous: { maxWakeupsPerDay: 1 },
  } });
  expect(invalid.statusCode).toBe(400);
  expect(agents.list()).toEqual([]);
  const { agent } = agents.create(agentInput);
  const url = '/api/agents/' + agent.id;
  const patch = (autonomous: object) => app.inject({ method: 'PATCH', url, payload: { bio: '修改', autonomous } });
  expect((await patch({ maxPostsPerDay: 5 })).statusCode).toBe(400);
  expect(agents.get(agent.id)).toEqual(agent);
  expect((await patch({ maxWakeupsPerDay: 6, maxPostsPerDay: 5 })).statusCode).toBe(200);
  const rejected = await patch({ maxWakeupsPerDay: 4 });
  expect(rejected.statusCode).toBe(400);
  expect(rejected.json().issues).toContainEqual({ path: ['maxPostsPerDay'], message: '每日发帖上限不能超过每日唤醒上限' });
  expect(agents.list()[0]!.autonomous).toMatchObject({ maxWakeupsPerDay: 6, maxPostsPerDay: 5 });
});

const settingsUrl = '/api/settings';
const patchSettings = (payload: object) => server.app.inject({ method: 'PATCH', url: settingsUrl, payload });

it('validates search requirements before saving either part of a settings patch', async () => {
  const { app, services: { sse } } = server;
  const broadcast = vi.spyOn(sse, 'broadcast');
  const before = (await app.inject(settingsUrl)).json();
  expect(before.autonomous).toEqual({
    paused: false, dailyPostLimit: 5, minPostIntervalMinutes: 180,
    searchProvider: 'none', searchBaseUrl: '', hasSearchApiKey: false,
  });
  expect((await patchSettings({})).statusCode).toBe(400);
  for (const searchProvider of ['searxng', 'tavily', 'brave']) {
    const response = await patchSettings({ humanProfile: { displayName: '新名字' }, autonomous: { searchProvider } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe(searchProvider === 'searxng' ? '使用 SearXNG 时请填写服务地址' : '请填写搜索服务的 API Key');
  }
  for (const autonomous of [{ searchBaseUrl: 'file:///local' }, { dailyPostLimit: 101 }, { hasSearchApiKey: true }]) {
    expect((await patchSettings({ autonomous })).statusCode).toBe(400);
  }
  expect((await app.inject(settingsUrl)).json()).toEqual(before);
  expect(broadcast).not.toHaveBeenCalled();
  const response = await patchSettings({
    humanProfile: { displayName: '新名字' }, autonomous: { searchProvider: 'searxng', searchBaseUrl: ' https://search.test ' },
  });
  expect(response.statusCode).toBe(200);
  expect(broadcast).toHaveBeenCalledExactlyOnceWith({
    type: 'settings.updated', data: server.services.settings.publicSettings(false),
  });
  expect(response.json()).toMatchObject({
    humanProfile: { displayName: '新名字' }, autonomous: { searchProvider: 'searxng', searchBaseUrl: 'https://search.test' },
  });
});

it('preserves and clears search keys without exposing them in local responses or settings events', async () => {
  const { app, services: { settings, sse } } = server;
  const broadcast = vi.spyOn(sse, 'broadcast');
  const patch = (autonomous: object) => patchSettings({ autonomous });
  for (const clear of [null, '']) {
    const saved = await patch({ searchProvider: 'tavily', searchApiKey: ' private-key ' });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().autonomous.hasSearchApiKey).toBe(true);
    expect(saved.body).not.toMatch(/searchApiKey|private-key/);
    expect((await patch({ paused: true, minPostIntervalMinutes: 0, dailyPostLimit: 0 })).statusCode).toBe(200);
    expect(settings.autonomousSettings()).toMatchObject({
      paused: true, dailyPostLimit: 0, minPostIntervalMinutes: 0, searchApiKey: 'private-key',
    });
    expect((await patch({ searchApiKey: clear })).statusCode).toBe(400);
    expect((await app.inject(settingsUrl)).body).not.toMatch(/searchApiKey|private-key/);
    expect(broadcast).toHaveBeenLastCalledWith({ type: 'settings.updated', data: settings.publicSettings(false) });
    expect(JSON.stringify(broadcast.mock.calls)).not.toMatch(/searchApiKey|private-key/);
    expect((await patch({ searchProvider: 'none', searchApiKey: clear })).json().autonomous.hasSearchApiKey).toBe(false);
    expect(settings.autonomousSettings()).not.toHaveProperty('searchApiKey');
  }
});

it('lets paired clients pause activity but reserves search configuration for loopback', async () => {
  const { app, services: { settings } } = server;
  await server.setLanEnabled(true);
  const remoteAddress = '192.168.5.6';
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress,
    payload: { pairToken: settings.publicSettings(true).lanPairToken } });
  expect(login.statusCode).toBe(200);
  const headers = { cookie: String(login.headers['set-cookie']).split(';')[0]!, 'x-forwarded-for': '127.0.0.1' };
  const request = { url: settingsUrl, remoteAddress, headers };
  const patch = (autonomous: object) => app.inject({ ...request, method: 'PATCH', payload: { autonomous } });
  expect((await patchSettings({ autonomous: { searchProvider: 'brave', searchApiKey: 'secret-key' } })).statusCode).toBe(200);
  const result = await patch({ paused: true });
  expect(result.statusCode).toBe(200);
  expect(result.json().autonomous).toMatchObject({ paused: true, hasSearchApiKey: true });
  expect(result.body).not.toMatch(/secret-key|searchApiKey|lanPairToken|lanPinPlain/);
  for (const field of [{ searchProvider: 'none' }, { searchBaseUrl: '' }, { searchApiKey: null }]) {
    const denied = await patch(field);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe('仅本机可修改搜索服务与密钥');
  }
  expect(settings.autonomousSettings().searchApiKey).toBe('secret-key');
  expect((await app.inject(request)).body).not.toMatch(/secret-key|searchApiKey/);
});
