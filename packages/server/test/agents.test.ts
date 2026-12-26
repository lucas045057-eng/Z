import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentSchema, AgentRunSchema, ConversationTurnSchema } from '@z/shared';
import { AcpAdapter } from '../src/adapters/acpAdapter.js';
import { createApp } from '../src/server.js';

let server: Awaited<ReturnType<typeof createApp>>;
beforeEach(async () => { server = await createApp({ dbPath: ':memory:', deferStart: true }); });
afterEach(async () => { await server.close(); });

it('lists only active runs for visible agents in creation order without prompts or logs', async () => {
  const { app, db, services: { agents, feed } } = server;
  expect((await app.inject('/api/runs/active')).json()).toEqual([]);
  const create = (displayName: string) => agents.create({
    displayName, adapterType: 'codex_cli', workspacePath: process.cwd(),
  }).agent.id;
  const active = create('Editor'), muted = create('Muted'), archived = create('Archived');
  agents.setLifecycle(muted, 'muted');
  agents.setLifecycle(archived, 'archived');
  const postId = feed.createHumanPost({ body: '更新' }).id;
  const early = '2026-12-01T09:00:00.000Z', late = '2026-12-01T09:01:00.000Z';
  const insert = db.prepare(`INSERT INTO agent_runs
    (id, agent_id, status, trigger_type, post_id, current_step, created_at, started_at, finished_at,
     prompt_text, log_tail, error_message)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'private prompt', 'private log', 'private error')`);
  insert.run('current', active, 'running', 'comment', postId, 'cat private-file.txt', late, late, null);
  insert.run('approval', muted, 'awaiting_approval', 'direct_message', null, '', early, early, late);
  insert.run('next', active, 'queued', 'cron', null, '', late, null, null);
  insert.run('old', archived, 'queued', 'cron', null, '', early, null, null);
  for (const status of ['succeeded', 'failed', 'cancelled', 'skipped_no_update']) {
    insert.run(status, active, status, 'cron', null, '', early, early, late);
  }
  const response = await app.inject('/api/runs/active');
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual([
    { id: 'approval', agentId: muted, status: 'awaiting_approval', triggerType: 'direct_message',
      postId: null, currentStep: '', createdAt: early, startedAt: early, finishedAt: late },
    { id: 'current', agentId: active, status: 'running', triggerType: 'comment',
      postId, currentStep: '读取文件', createdAt: late, startedAt: late, finishedAt: null },
    { id: 'next', agentId: active, status: 'queued', triggerType: 'cron',
      postId: null, currentStep: '', createdAt: late, startedAt: null, finishedAt: null },
  ]);
});

it('keeps agents editable when a pre-M9 model string is no longer valid', async () => {
  const { app, db, services } = server;
  const { agent } = services.agents.create({ displayName: 'Legacy', adapterType: 'codex_cli', workspacePath: process.cwd() });
  const raw = JSON.stringify({ model: '', providerId: 'codex', obsolete: 'ignored' });
  db.prepare('UPDATE agents SET adapter_config_json=? WHERE id=?').run(raw, agent.id);
  expect((await app.inject('/api/agents')).json()[0].adapterConfig).toEqual({ providerId: 'codex' });
  expect(db.prepare('SELECT adapter_config_json FROM agents WHERE id=?').get(agent.id)?.adapter_config_json).toBe(raw);
});

it.each([null, ''])('clears individual model overrides with %j without losing other settings', async clear => {
  const { app, services } = server;
  const { agent } = services.agents.create({ displayName: 'Codex', adapterType: 'codex_cli',
    workspacePath: process.cwd(), sessionRef: 'keep-this', adapterConfig: {
      model: 'astra', reasoningEffort: 'ultra', serviceTier: 'fast', lastSummary: 'retained',
    } });
  const patch = (adapterConfig: object) => app.inject({
    method: 'PATCH', url: '/api/agents/' + agent.id, payload: { adapterConfig },
  });
  const first = await patch({ model: clear });
  expect(first.statusCode).toBe(200);
  expect(first.json().adapterConfig).not.toHaveProperty('model');
  expect(first.json().adapterConfig).toMatchObject({ reasoningEffort: 'ultra', serviceTier: 'fast' });
  expect((await patch({ reasoningEffort: clear, serviceTier: clear })).statusCode).toBe(200);
  const saved = services.agents.get(agent.id);
  expect(saved.sessionRef).toBe('keep-this');
  expect(saved.adapterConfig).toEqual({ providerId: 'codex', command: 'codex', args: [], lastSummary: 'retained' });
});

it('keeps a custom local launch and session when settings echo the inferred tool', async () => {
  const { app, services } = server;
  const adapterConfig = { command: '/opt/local/kimi', args: ['--custom'], model: 'legacy' };
  const { agent } = services.agents.create({ displayName: 'Kimi', adapterType: 'acp',
    workspacePath: process.cwd(), sessionRef: 'preserved', adapterConfig });
  const response = await app.inject({ method: 'PATCH', url: '/api/agents/' + agent.id,
    payload: { bio: '调整简介', adapterConfig: { providerId: 'kimi_code' } } });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ bio: '调整简介', sessionRef: 'preserved' });
  expect(services.agents.get(agent.id).adapterConfig).toEqual(adapterConfig);
});

it('derives one launch from a provider on creation and edits, invalidating sessions when the runtime changes', async () => {
  const { app, services } = server;
  const created = await app.inject({ method: 'POST', url: '/api/agents', payload: {
    displayName: 'WSL', workspacePath: '/home/me/proj', sessionRef: 'initial',
    adapterConfig: { providerId: 'antigravity', model: 'a', wslDistro: 'Ubuntu' },
  } });
  expect(created.statusCode, created.body).toBe(201);
  const { agent } = created.json();
  expect(agent).toMatchObject({ adapterType: 'acp', sessionRef: 'initial', adapterConfig: {
    providerId: 'antigravity', command: 'agy', args: ['--model', 'a', 'acp'], wslDistro: 'Ubuntu',
  } });
  const patch = async (adapterConfig: object) => {
    const result = await app.inject({ method: 'PATCH', url: '/api/agents/' + agent.id, payload: { adapterConfig } });
    expect(result.statusCode, result.body).toBe(200);
    return result.json();
  };
  expect(await patch({ model: 'b', command: 'other', args: ['ignored'] })).toMatchObject({
    sessionRef: null, adapterConfig: { command: 'agy', args: ['--model', 'b', 'acp'] },
  });
  expect((await patch({ model: null })).adapterConfig.args).toEqual(['acp']);
  await patch({ model: 'agy-only' });
  expect(await patch({ providerId: 'kimi_code' })).toMatchObject({
    adapterType: 'acp', adapterConfig: { providerId: 'kimi_code', command: 'kimi', args: ['acp'], wslDistro: 'Ubuntu' },
  });
  expect(await patch({ providerId: 'pi' })).toMatchObject({
    adapterType: 'pi_rpc', adapterConfig: { providerId: 'pi', wslDistro: 'Ubuntu', command: 'pi', args: ['--mode', 'rpc', '--no-approve'] },
  });
  services.agents.update(agent.id, { sessionRef: 'linux-file' });
  expect(await patch({ wslDistro: 'Debian' })).toMatchObject({ sessionRef: null, adapterConfig: { wslDistro: 'Debian' } });
  const native = await patch({ wslDistro: null });
  expect(native.adapterConfig).not.toHaveProperty('wslDistro');
  expect(native.adapterConfig.providerId).toBe('pi');
});

it('accepts provider-only service bindings but still rejects unknown adapter types and missing workspaces', async () => {
  const input = { displayName: 'Pi', adapterConfig: { providerId: 'pi' as const } };
  expect((await server.app.inject({ method: 'POST', url: '/api/agents', payload: input })).statusCode).toBe(400);
  const payload = { ...input, workspacePath: process.cwd() };
  expect(server.services.agents.create(payload).agent.adapterType).toBe('pi_rpc');
  const invalid = await server.app.inject({ method: 'POST', url: '/api/agents', payload: { ...payload, adapterType: 'invalid' } });
  expect(invalid.statusCode).toBe(400);
});

it('checks a WSL workspace before provisioning a worktree on create and on partial edits', async () => {
  const { app } = server;
  const payload = { displayName: 'WSL', adapterType: 'acp', adapterConfig: { providerId: 'codebuddy', wslDistro: 'Ubuntu' },
    workspacePath: '/home/user/proj' };
  const post = { method: 'POST', url: '/api/agents' } as const;
  const created = await app.inject({ ...post, payload });
  expect(created.statusCode).toBe(201);
  const url = '/api/agents/' + created.json().agent.id;
  expect(() => server.services.agents.update(created.json().agent.id, { worktreeEnabled: true }))
    .toThrow('WSL 内部路径暂不支持自动 Worktree');
  for (const result of [await app.inject({ ...post, payload: { ...payload, worktreeEnabled: true } }),
    await app.inject({ method: 'PATCH', url, payload: { worktreeEnabled: true } })]) {
    expect(result.statusCode).toBe(400);
    expect(result.json().error).toBe('WSL 内部路径暂不支持自动 Worktree');
  }
  expect((await app.inject(url)).json()).toMatchObject({ worktreeEnabled: false, workspacePath: '/home/user/proj' });
});

it('keeps imported sessions unique within each CLI adapter on create and update', async () => {
  const { app } = server;
  const create = (sessionRef: string | null, adapterType = 'codex_cli') => app.inject({
    method: 'POST', url: '/api/agents',
    payload: { displayName: 'CLI', workspacePath: process.cwd(), adapterType, sessionRef },
  });
  expect((await create('thread-a')).statusCode).toBe(201);
  expect((await create('thread-a')).statusCode).toBe(409);
  expect((await create('thread-a', 'claude_code')).statusCode).toBe(201);
  expect((await create('thread-a', 'pi_rpc')).statusCode).toBe(201);
  expect((await create('thread-a', 'pi_rpc')).statusCode).toBe(409);
  const empty = (await create(null)).json().agent;
  expect((await create(null)).statusCode).toBe(201);
  const url = '/api/agents/' + empty.id;
  expect((await app.inject({ url, method: 'PATCH', payload: { sessionRef: 'thread-a' } })).statusCode).toBe(409);
  expect((await app.inject(url)).json().sessionRef).toBeNull();
});

it('keeps runs out of an agent workspace during a pending Git change and unlocks it on failure', async () => {
  const { agents, worktrees, orchestrator } = server.services;
  const { agent } = agents.create({ displayName: 'Tester', adapterType: 'codex_cli', workspacePath: process.cwd() });
  const input = { agentId: agent.id, triggerType: 'progress_report', promptText: 'check' } as const;
  const changing = worktrees.update(agent.id, { worktreeEnabled: true, workspacePath: 'missing-directory' });
  expect(() => orchestrator.enqueueRun(input)).toThrow(expect.objectContaining({ statusCode: 409 }));
  await expect(worktrees.update(agent.id, { sessionRef: 'import' })).rejects.toMatchObject({ statusCode: 409 });
  await expect(changing).rejects.toMatchObject({ statusCode: 400 });
  expect(agents.get(agent.id)).toMatchObject({ worktreeEnabled: false, sessionRef: null, workspacePath: process.cwd() });
  expect(orchestrator.enqueueRun(input).status).toBe('queued');
  await orchestrator.stopAgent(agent.id);
});

it('enforces local workspaces on creation and partial edits and disambiguates generated handles', async () => {
  const { app } = server;
  for (const adapterType of ['claude_code', 'codex_cli']) {
    const payload = { displayName: 'Work', adapterType };
    const create = { method: 'POST', url: '/api/agents' } as const;
    expect((await app.inject({ ...create, payload })).statusCode).toBe(400);
    const response = await app.inject({ ...create, payload: { ...payload, workspacePath: process.cwd() } });
    expect(response.statusCode).toBe(201);
    const { agent } = response.json();
    expect(AgentSchema.parse(agent)).toMatchObject({
      permissionMode: 'full_access', autonomous: { permissionMode: 'full_access', enabled: false },
    });
    const rename = await app.inject({ method: 'PATCH', url: '/api/agents/' + agent.id,
      payload: { adapterType, displayName: 'Renamed' } });
    expect(rename.json()).toMatchObject({ displayName: 'Renamed', workspacePath: process.cwd(), handleAliases: [agent.handle] });
    expect((await app.inject({ method: 'PATCH', url: '/api/agents/' + agent.id, payload: { workspacePath: null } })).statusCode).toBe(400);
  }
  const agents = server.services.agents.list();
  expect(agents.map(a => a.handle)).toEqual(['renamed', 'renamed_2']);
  expect(agents.map(a => a.handleAliases)).toEqual([['work'], ['work_2']]);
});

it.each([
  ['full_access', 'trust_workspace'],
  ['full_access', 'safe_approval'],
  ['trust_workspace', 'safe_approval'],
] as const)('disposes the ACP session on downgrade from %s to %s, even if a patch echoes the session', (from, to) => {
  const { agents } = server.services;
  const { agent } = agents.create({
    displayName: 'Buddy', adapterType: 'acp', adapterConfig: { command: 'buddy' }, workspacePath: process.cwd(),
    permissionMode: from, sessionRef: 'saved', autonomous: { permissionMode: from },
  });
  const dispose = vi.spyOn(AcpAdapter.prototype, 'disposeAgent');
  try {
    expect(agents.update(agent.id, { autonomous: { permissionMode: to } }).sessionRef).toBe('saved');
    expect(dispose).not.toHaveBeenCalled();
    expect(agents.update(agent.id, { permissionMode: to, sessionRef: 'saved' })).toMatchObject({
      sessionRef: null, permissionMode: to, autonomous: { permissionMode: to },
    });
    expect(dispose).toHaveBeenCalledExactlyOnceWith(agent.id);
    agents.update(agent.id, { permissionMode: from });
    expect(dispose).toHaveBeenCalledOnce();
  } finally {
    dispose.mockRestore();
  }
});

it('honors an explicit session import for a different adapter while revoking ACP access', () => {
  const { agents } = server.services;
  const { agent } = agents.create({ displayName: 'Buddy', adapterType: 'acp', adapterConfig: { command: 'buddy' },
    workspacePath: process.cwd(), sessionRef: 'old-acp-session' });
  expect(agents.update(agent.id, {
    adapterType: 'codex_cli', permissionMode: 'safe_approval', sessionRef: 'new-codex-thread',
  })).toMatchObject({ adapterType: 'codex_cli', sessionRef: 'new-codex-thread' });
});

it('keeps custom handles until the name changes and preserves sessions and queued work across renames', async () => {
  const { app, services: { agents, feed } } = server;
  const { agent } = agents.create({
    displayName: '每日编辑', handle: 'Old_Name', adapterType: 'codex_cli', workspacePath: process.cwd(), sessionRef: 'bound',
  });
  const url = '/api/agents/' + agent.id;
  const patch = async (payload: Record<string, string>) => {
    const response = await app.inject({ url, method: 'PATCH', payload });
    expect(response.statusCode, response.body).toBe(200);
    return AgentSchema.parse(response.json());
  };
  const post = feed.createHumanPost({ body: '@Old_Name 请整理' });
  const unchanged = await patch({ displayName: ' 每日编辑 ', bio: '新的简介' });
  expect(unchanged.handle).toBe('Old_Name');
  expect(unchanged.handleAliases).toBeUndefined();
  expect(await patch({ displayName: '晚间 Editor' })).toMatchObject({
    id: agent.id, handle: '晚间_editor', handleAliases: ['Old_Name'], sessionRef: 'bound',
  });
  const explicit = await patch({ displayName: '晚报', handle: 'Daily' });
  expect(explicit).toMatchObject({ handle: 'Daily', handleAliases: ['Old_Name', '晚间_editor'] });
  expect((await app.inject(url)).json()).toEqual(explicit);
  expect((await app.inject('/api/agents')).json()).toEqual([explicit]);
  expect(await patch({ displayName: '晚间 Editor' })).toMatchObject({
    handle: '晚间_editor', handleAliases: ['Old_Name', 'Daily'], sessionRef: 'bound',
  });
  expect(agents.runs(agent.id)).toEqual(post.activeRuns);
  expect(feed.getPost(post.id)).toMatchObject({ body: post.body, mentionedAgentIds: [agent.id] });
});

it('edits profile fields without reconfiguring a legacy ACP launch or clearing a bound session', async () => {
  const { app, db, services: { agents, feed } } = server;
  const { agent } = agents.create({ displayName: 'Buddy', adapterType: 'acp', workspacePath: process.cwd(),
    adapterConfig: { providerId: 'codebuddy' }, sessionRef: 'keep-me' });
  const legacy = JSON.stringify({ command: 'codebuddy.cmd', args: ['--acp'], model: 'x' });
  db.prepare('UPDATE agents SET adapter_config_json=? WHERE id=?').run(legacy, agent.id);
  const post = feed.createHumanPost({ body: '@buddy 请整理' });
  const response = await app.inject({ method: 'PATCH', url: '/api/agents/' + agent.id,
    payload: { displayName: '设计助手', avatar: '🐼', bio: '整理方案' } });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ handle: '设计助手', handleAliases: ['buddy'], sessionRef: 'keep-me',
    avatar: '🐼', bio: '整理方案' });
  expect(agents.runs(agent.id)).toEqual(post.activeRuns);
  expect(db.prepare('SELECT adapter_config_json FROM agents WHERE id=?').get(agent.id)?.adapter_config_json).toBe(legacy);
  const settings = await app.inject({ method: 'PATCH', url: '/api/agents/' + agent.id,
    payload: { displayName: '排版助手', workspacePath: process.cwd(), adapterConfig: { providerId: 'codebuddy' } } });
  expect(settings.statusCode, settings.body).toBe(200);
  expect(settings.json()).toMatchObject({ handle: '排版助手', sessionRef: 'keep-me', adapterConfig: JSON.parse(legacy) });
});

it('reserves aliases on creation and updates but lets their owner reclaim them', async () => {
  const { app, services: { agents } } = server;
  const input = { displayName: 'Original', adapterType: 'codex_cli', workspacePath: process.cwd() } as const;
  const original = agents.create(input).agent;
  agents.update(original.id, { displayName: 'New' });
  const conflict = await app.inject({ url: '/api/agents', method: 'POST', payload: { ...input, handle: 'original' } });
  expect(conflict.statusCode).toBe(409);
  const other = agents.create(input).agent;
  expect(other.handle).toBe('original_2');
  const url = '/api/agents/' + other.id;
  expect((await app.inject({ url, method: 'PATCH', payload: { displayName: 'Other', handle: 'original' } })).statusCode).toBe(409);
  expect(agents.get(other.id)).toEqual(other);
  expect(agents.update(original.id, { handle: 'original' })).toMatchObject({ handle: 'original', handleAliases: ['new'] });
  expect(agents.update(other.id, { displayName: 'New' })).toMatchObject({ handle: 'new_2', handleAliases: ['original_2'] });
});

it('rejects retired adapters and config on create and edit without modifying the saved agent', async () => {
  const { app, services } = server;
  const input = { displayName: 'Local', handle: 'local', adapterType: 'codex_cli', workspacePath: process.cwd() };
  const create = { method: 'POST', url: '/api/agents' } as const;
  const response = await app.inject({ ...create, payload: input });
  const { agent } = response.json();
  expect(response.json()).toEqual({ agent });
  expect(agent.category).toBe('general');
  expect((await app.inject({ ...create, payload: input })).statusCode).toBe(409);
  for (const changes of [
    { adapterType: 'external' }, { adapterType: 'openai_compat' }, { adapterType: 'pty' },
    { adapterConfig: { apiKey: 'unused' } }, { adapterConfig: { providerId: 'pi', ptyIdleMs: 400 } },
  ]) {
    expect((await app.inject({ ...create, payload: { ...input, handle: 'other', ...changes } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: '/api/agents/' + agent.id, payload: changes })).statusCode).toBe(400);
  }
  expect(services.agents.list()).toEqual([agent]);
  expect((await app.inject('/api/agents/missing')).statusCode).toBe(404);
});

it('changes lifecycle, rejects archived triggers and exposes typed run and turn history', async () => {
  const { app, services, db } = server;
  const { agent } = services.agents.create({ displayName: 'Helper', adapterType: 'codex_cli', workspacePath: process.cwd() });
  const url = '/api/agents/' + agent.id;
  for (const status of ['muted', 'archived', 'active'] as const) {
    const result = await app.inject({ method: 'POST', url: url + '/lifecycle', payload: { status } });
    expect(result.json().lifecycleStatus).toBe(status);
    if (status === 'archived') expect(() => services.agents.requireTriggerable(agent.id)).toThrow();
  }
  services.feed.createHumanPost({ body: '@helper go' });
  db.prepare(`INSERT INTO conversation_turns (id,agent_id,segment_index,role,content,created_at)
    VALUES ('t',?,1,'user','go',?)`).run(agent.id, new Date().toISOString());
  const runs = AgentRunSchema.array().parse((await app.inject(url + '/runs')).json());
  const turns = ConversationTurnSchema.array().parse((await app.inject(url + '/turns')).json());
  expect(runs[0]).toMatchObject({ agentId: agent.id, status: 'queued' });
  expect(turns[0]).toMatchObject({ content: 'go', attachments: [], meta: {} });
});
