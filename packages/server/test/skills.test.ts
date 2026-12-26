import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InspectedSkillSchema, SkillSchema } from '@z/shared';
import type { AdapterRunContext } from '../src/adapters/agentAdapter.js';
import { cliInput } from '../src/adapters/cliInput.js';
import { createApp } from '../src/server.js';

let server: Awaited<ReturnType<typeof createApp>>;
let dir: string;
const seen: AdapterRunContext[] = [];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'z-skills-'));
  server = await createApp({
    dbPath: ':memory:', dataDir: dir, deferStart: true,
    adapters: { codex_cli: { run: async ctx => {
      seen.push(ctx);
      return { replyText: '收到' };
    } } },
  });
});
afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
  seen.length = 0;
});

const url = '/api/skills';
const inspect = (path: string) => server.app.inject({ method: 'POST', url: url + '/inspect-path', payload: { path } });
const create = (payload: object) => server.app.inject({ method: 'POST', url, payload });
const patch = (id: string, payload: object) => server.app.inject({ method: 'PATCH', url: url + '/' + id, payload });

it('creates unique inline slugs, rejects conflicting edits and broadcasts the current list', async () => {
  const { app, services: { sse } } = server;
  const events = vi.spyOn(sse, 'broadcast');
  const input = { name: 'Review PR', content: '检查变更' };
  const response = await create(input);
  expect(response.statusCode).toBe(201);
  const first = SkillSchema.parse(response.json());
  expect(first).toMatchObject({ ...input, slug: 'review-pr', sourceMode: 'inline', sourcePath: null, agentIds: [] });
  expect(events).toHaveBeenCalledWith({ type: 'skills.updated', data: [first] });
  expect((await create(input)).json().slug).toBe('review-pr-2');
  const custom = SkillSchema.parse((await create({ ...input, slug: 'Quick' })).json());
  expect(custom.slug).toBe('quick');
  expect((await create({ ...input, slug: 'QUICK' })).statusCode).toBe(409);
  expect((await patch(custom.id, { slug: first.slug })).statusCode).toBe(409);
  expect((await patch(custom.id, { content: ' ' })).statusCode).toBe(400);
  const changes = { name: '速审', slug: 'quick', content: '请快速检查' };
  expect((await patch(custom.id, changes)).json()).toMatchObject(changes);
  expect((await app.inject(url)).json()[0]).toMatchObject(changes);
  const remove = () => app.inject({ method: 'DELETE', url: url + '/' + custom.id });
  expect((await remove()).json()).toEqual({ ok: true });
  expect((await remove()).statusCode).toBe(404);
  expect((await patch(custom.id, changes)).statusCode).toBe(404);
  expect((await app.inject(url)).json()).toMatchObject([{ slug: 'review-pr-2' }, first]);
});

it('previews a file or folder without importing it and limits only the preview to 200,000 characters', async () => {
  const path = join(dir, 'SKILL.md');
  writeFileSync(path, '\uFEFF---\r\nname: "Review PR"\r\ndescription: 代码审查\r\n---\r\n检查变更');
  await create({ name: 'Review PR', content: '另一个技能' });
  for (const input of [dir, path]) {
    const preview = InspectedSkillSchema.parse((await inspect(input)).json());
    expect(preview).toEqual({
      resolvedPath: path, name: 'Review PR', slug: 'review-pr-2', description: '代码审查', content: '检查变更', truncated: false,
    });
  }
  const large = join(dir, 'outline.markdown');
  writeFileSync(large, 'x'.repeat(200_001));
  const preview = InspectedSkillSchema.parse((await inspect(large)).json());
  expect(preview).toMatchObject({ name: 'outline', truncated: true });
  expect(preview.content).toHaveLength(200_000);
  expect(server.services.skills.list()).toHaveLength(1);
});

it('rejects missing, unsupported, oversized, binary and malformed UTF-8 files', async () => {
  expect((await inspect(dir)).json().error).toBe('该文件夹中未找到 SKILL.md');
  expect((await inspect(join(dir, 'missing.md'))).json().error).toBe('找不到指定的文件或文件夹');
  mkdirSync(join(dir, 'SKILL.md'));
  expect((await inspect(dir)).statusCode).toBe(400);
  for (const [name, content] of [
    ['code.js', 'text'], ['big.md', '字'.repeat(90_000)], ['binary.txt', 'a\0b'], ['invalid.md', Buffer.from([0xff])],
  ] as const) {
    const path = join(dir, name);
    writeFileSync(path, content);
    expect((await inspect(path)).statusCode, name).toBe(400);
    expect((await create({ name, sourceMode: 'linked', sourcePath: path })).statusCode, name).toBe(400);
  }
});

it('accepts an explicitly linked directory junction and the exact file size limit', async () => {
  const target = join(dir, 'package');
  const link = join(dir, 'installed');
  mkdirSync(target);
  writeFileSync(join(target, 'SKILL.md'), 'x'.repeat(256 * 1024));
  symlinkSync(target, link, 'junction');
  expect((await inspect(link)).json()).toMatchObject({
    resolvedPath: join(link, 'SKILL.md'), name: 'installed', truncated: true,
  });
});

it('rereads linked skills, fails before launching on missing sources and can switch to a copy', async () => {
  const { agents, skills, chat, orchestrator } = server.services;
  const events = vi.spyOn(server.services.sse, 'broadcast');
  const sourcePath = join(dir, 'SKILL.md');
  writeFileSync(sourcePath, '第一版');
  const response = await create({ name: '指南', sourceMode: 'linked', sourcePath: dir, content: '忽略' });
  expect(response.statusCode).toBe(201);
  const skill = SkillSchema.parse(response.json());
  expect(skill).toMatchObject({ sourcePath, content: '' });
  expect(events).toHaveBeenCalledWith({ type: 'skills.updated', data: [skill] });
  const { agent } = agents.create({ displayName: 'Jun', adapterType: 'codex_cli', workspacePath: dir, skillIds: [skill.id] });
  expect(skills.resolveForRun(agent, '')).toMatchObject([{ content: '第一版' }]);
  writeFileSync(sourcePath, '---\nname: 标题\n---\n第二版');
  expect(skills.resolveForRun(agent, '')).toMatchObject([{ content: '第二版' }]);
  expect((await patch(skill.id, { sourcePath: null })).statusCode).toBe(400);
  unlinkSync(sourcePath);
  expect(skills.list()).toMatchObject([{ id: skill.id, sourceMissing: true }]);
  chat.send(agent.id, { body: '继续' });
  server.startRuntime();
  await orchestrator.waitForIdle();
  const [run] = agents.runs(agent.id);
  expect(run).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('指南') });
  expect(run!.errorMessage).toContain(sourcePath);
  expect(seen).toEqual([]);
  expect((await patch(skill.id, { sourceMode: 'inline' })).statusCode).toBe(400);
  const copy = { sourceMode: 'inline', content: '本地副本' };
  expect((await patch(skill.id, copy)).json()).toMatchObject({ ...copy, sourcePath: null });
  expect(skills.resolveForRun(agent, '')).toMatchObject([{ content: copy.content }]);
  expect((await patch(skill.id, { sourceMode: 'linked', sourcePath })).statusCode).toBe(400);
  writeFileSync(sourcePath, '恢复');
  expect((await patch(skill.id, { sourceMode: 'linked', sourcePath })).json()).toMatchObject({ sourcePath, content: '' });
  expect(skills.resolveForRun(agent, '')).toMatchObject([{ content: '恢复' }]);
});

it('allows paired LAN clients to manage inline skills but blocks local file inspection and linking', async () => {
  const { app, services: { settings, skills } } = server;
  const sourcePath = join(dir, 'local.txt');
  writeFileSync(sourcePath, '本机内容');
  const linked = skills.create({ name: '本机', sourceMode: 'linked', sourcePath });
  await server.setLanEnabled(true);
  const remoteAddress = '192.168.5.6';
  expect((await app.inject({ method: 'POST', url: url + '/inspect-path', remoteAddress })).statusCode).toBe(403);
  const login = await app.inject({
    method: 'POST', url: '/api/auth/login', remoteAddress, payload: { pairToken: settings.publicSettings(true).lanPairToken },
  });
  expect(login.statusCode).toBe(200);
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const lan = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) =>
    app.inject({ method, url: url + path, remoteAddress, payload, headers: { cookie, 'x-forwarded-for': '127.0.0.1' } });
  expect((await lan('POST', '/inspect-path', { path: sourcePath })).statusCode).toBe(403);
  expect((await lan('POST', '', { name: '关联', sourceMode: 'linked', sourcePath })).statusCode).toBe(403);
  expect((await lan('POST', '', { name: '关联', sourceMode: 'linked' })).statusCode).toBe(403);
  const response = await lan('POST', '', { name: '副本', content: '可编辑' });
  expect(response.statusCode).toBe(201);
  const path = '/' + SkillSchema.parse(response.json()).id;
  expect((await lan('PATCH', path, { sourceMode: 'linked', sourcePath })).statusCode).toBe(403);
  expect((await lan('PATCH', '/' + linked.id, { sourceMode: 'linked' })).statusCode).toBe(403);
  expect((await lan('PATCH', '/' + linked.id, { sourcePath })).statusCode).toBe(403);
  expect((await lan('PATCH', '/' + linked.id, { sourceMode: 'linked', sourcePath: null })).statusCode).toBe(403);
  expect((await lan('PATCH', '/' + linked.id, { sourceMode: 'inline', content: '替换' })).statusCode).toBe(403);
  expect((await lan('PATCH', '/' + linked.id, { description: '可编辑' })).statusCode).toBe(200);
  expect(skills.get(linked.id).sourcePath).toBe(sourcePath);
  expect((await lan('PATCH', path, { content: '已编辑' })).statusCode).toBe(200);
  expect((await lan('GET', '')).json()).toMatchObject([{ content: '已编辑' }, { id: linked.id, content: '' }]);
  expect((await lan('DELETE', path)).json()).toEqual({ ok: true });
});

it('validates ordered agent bindings atomically and preserves queued work, sessions and legacy launches', async () => {
  const { app, db, services: { agents, feed, skills, sse } } = server;
  const a = skills.create({ name: 'A', content: '一' }).id;
  const b = skills.create({ name: 'B', content: '二' }).id;
  const addAgent = (skillIds: string[]) => app.inject({ method: 'POST', url: '/api/agents', payload: {
    displayName: 'Jun', adapterType: 'acp', workspacePath: dir, adapterConfig: { providerId: 'codebuddy' },
    sessionRef: 'keep-me', skillIds,
  } });
  expect((await addAgent([a, 'missing'])).statusCode).toBe(400);
  expect(agents.list()).toEqual([]);
  const { agent } = (await addAgent([b, a, b])).json();
  expect(agent.skillIds).toEqual([b, a]);
  const legacy = JSON.stringify({ command: 'codebuddy.cmd', args: ['--acp'], model: 'x' });
  db.prepare('UPDATE agents SET adapter_config_json=? WHERE id=?').run(legacy, agent.id);
  const post = feed.createHumanPost({ body: '@jun 请整理' });
  const edit = (payload: object) => app.inject({ method: 'PATCH', url: '/api/agents/' + agent.id, payload });
  expect((await edit({ skillIds: [a, 'missing'], bio: '无效' })).statusCode).toBe(400);
  expect(agents.get(agent.id)).toMatchObject({ skillIds: [b, a], bio: '' });
  expect((await edit({ skillIds: [] })).json()).toMatchObject({ sessionRef: 'keep-me', skillIds: [] });
  expect((await edit({ skillIds: [a, b], bio: '简介' })).json()).toMatchObject({ sessionRef: 'keep-me', skillIds: [a, b] });
  expect(db.prepare('SELECT adapter_config_json FROM agents WHERE id=?').get(agent.id)?.adapter_config_json).toBe(legacy);
  expect(agents.runs(agent.id)).toEqual(post.activeRuns);
  const other = agents.create({ displayName: 'Lin', adapterType: 'codex_cli', workspacePath: dir, skillIds: [a] }).agent;
  expect(skills.get(a).agentIds).toEqual([agent.id, other.id]);
  const events = vi.spyOn(sse, 'broadcast');
  skills.delete(a);
  expect(agents.get(agent.id).skillIds).toEqual([b]);
  expect(agents.get(other.id).skillIds).toEqual([]);
  expect(events).toHaveBeenCalledWith({ type: 'skills.updated', data: [skills.get(b)] });
  for (const id of [agent.id, other.id]) expect(events).toHaveBeenCalledWith({ type: 'agent.updated', data: agents.get(id) });
});

it('injects equipped and invoked skills once per active post, comment or DM, ahead of approval instructions', async () => {
  const { agents, feed, skills, chat, orchestrator } = server.services;
  const base = skills.create({ name: '基础', content: '---\nname: 隐藏元数据\n---\n常驻规则' });
  skills.create({ name: 'Review', content: '审查步骤' });
  const { agent } = agents.create({
    displayName: 'Jun', adapterType: 'codex_cli', workspacePath: dir, permissionMode: 'safe_approval',
    systemPrompt: '系统指令', skillIds: [base.id],
  });
  const body = '/Review /基础 /review';
  const post = feed.createHumanPost({ body: '@jun ' + body });
  const comment = feed.createHumanComment(post.id, { body: '@jun 回复 ' + body });
  chat.send(agent.id, { body });
  feed.createHumanComment(post.id, { parentCommentId: comment.id, body: '@jun https://x/review\n```\n/review\n```' });
  server.startRuntime();
  await orchestrator.waitForIdle();
  expect(seen.map(ctx => ctx.run.triggerType)).toEqual(['human_post_mention', 'comment', 'direct_message', 'comment']);
  for (const ctx of seen.slice(0, 3)) {
    const { stdin } = cliInput(ctx);
    expect(stdin.match(/<skill /g)).toHaveLength(2);
    expect(stdin).toContain('<skill name="基础" slug="基础">\n常驻规则\n</skill>\n\n<skill name="Review" slug="review">\n审查步骤\n</skill>');
    expect(stdin).not.toContain('隐藏元数据');
    expect(stdin.startsWith('系统指令')).toBe(true);
    expect(stdin.indexOf('审查步骤')).toBeLessThan(stdin.indexOf('本次仅允许只读分析'));
    expect(stdin.endsWith(ctx.prompt)).toBe(true);
  }
  expect(cliInput(seen[3]!).stdin).toContain('常驻规则');
  expect(cliInput(seen[3]!).stdin).not.toContain('审查步骤');
});

it('counts truncation markers within the per-skill and total run budgets and stops at exhaustion', async () => {
  const { skills, agents, chat, orchestrator } = server.services;
  const skillIds = [25_000, 20_000, 5_000, 100].map((length, i) =>
    skills.create({ name: 'skill-' + i, content: String(i).repeat(length) }).id);
  const { agent } = agents.create({ displayName: 'Jun', adapterType: 'codex_cli', workspacePath: dir, skillIds });
  chat.send(agent.id, { body: '开始' });
  server.startRuntime();
  await orchestrator.waitForIdle();
  const resolved = seen[0]!.skills!;
  expect(resolved.map(skill => skill.content.length)).toEqual([24_000, 20_000, 4_000]);
  expect(resolved.map(skill => !!skill.truncated)).toEqual([true, false, true]);
  expect(cliInput(seen[0]!).stdin.match(/\[内容已截断\]/g)).toHaveLength(2);
});
