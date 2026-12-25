import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { discoverCliSessions } from '../src/services/cliSessionDiscovery.js';

let home: string;
beforeEach(async () => { home = await mkdtemp(join(process.cwd(), '.test-sessions-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const earlier = '2026-01-01T00:00:00.000Z';
const later = '2026-01-02T00:00:00.000Z';
const lines = (...objects: unknown[]) => objects.map(item => JSON.stringify(item)).join('\r\n');

it('returns empty lists for missing CLI histories', async () => {
  expect(await discoverCliSessions('codex_cli', home)).toEqual([]);
  expect(await discoverCliSessions('claude_code', home)).toEqual([]);
});

it('deduplicates the Codex index by timestamp and tolerates corrupt or unfinished records', async () => {
  const dir = join(home, '.codex');
  await mkdir(dir);
  await writeFile(join(dir, 'session_index.jsonl'), 'invalid\n' + lines(
    { id: 'a', thread_name: '新标题', updated_at: later, cwd: home },
    { id: 'b', title: '其他项目', updated_at: earlier },
    { id: 'a', thread_name: '旧标题', updated_at: earlier }, null, {},
  ) + '\n{"id":');
  expect(await discoverCliSessions('codex_cli', home)).toEqual([
    { id: 'a', title: '新标题', updatedAt: later, cwd: home },
    { id: 'b', title: '其他项目', updatedAt: earlier },
  ]);
});

it('reads nested Claude sessions, preferring explicit titles over user text and ignoring subagents', async () => {
  const dir = join(home, '.claude', 'projects', 'demo', 'nested');
  await mkdir(dir, { recursive: true });
  const a = randomUUID();
  const b = randomUUID();
  const user = { type: 'user', cwd: home, timestamp: earlier, message: {
    role: 'user', content: [{ type: 'text', text: '第一行\n说明' }],
  } };
  await writeFile(join(dir, a + '.jsonl'), lines(user,
    { type: 'custom-title', customTitle: '项目计划', timestamp: later }));
  await writeFile(join(dir, b + '.jsonl'), lines(
    { type: 'user', isMeta: true, message: { content: '不可见' } }, user));
  await writeFile(join(dir, 'agent-background.jsonl'), lines(user));
  expect(await discoverCliSessions('claude_code', home)).toEqual([
    { id: a, title: '项目计划', cwd: home, updatedAt: later },
    { id: b, title: '第一行 说明', cwd: home, updatedAt: earlier },
  ]);
});

it('serves only the selected CLI history and rejects other adapter types', async () => {
  const { createApp } = await import('../src/server.js');
  const service = await createApp({ dbPath: ':memory:', cliHome: home });
  try {
    await mkdir(join(home, '.codex'));
    await writeFile(join(home, '.codex', 'session_index.jsonl'), lines(
      { id: 'a', title: '旧标题', updated_at: earlier, cwd: home },
      { id: 'a', title: '更新', updated_at: later },
    ));
    const get = (type: string) => service.app.inject('/api/cli-sessions?type=' + type);
    expect((await get('codex_cli')).json()).toEqual([{ id: 'a', title: '更新', updatedAt: later, cwd: home }]);
    expect((await get('claude_code')).json()).toEqual([]);
    expect((await get('pi_rpc')).statusCode).toBe(400);
  } finally {
    await service.close();
  }
});
