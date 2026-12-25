import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/server.js';
import { noLocalProviders } from './noLocalProviders.js';

let server: Awaited<ReturnType<typeof createApp>>;
afterEach(async () => {
  await server?.close();
  vi.useRealTimers();
});

const noon = new Date(2026, 11, 19, 12, 0, 0);
const daily = { adapterType: 'codex_cli', workspacePath: process.cwd(), cronEnabled: true, cronExpr: '0 12 * * *' } as const;

it('propagates a failed catch-up at production startup after binding the real listener', async () => {
  server = await createApp({ dbPath: ':memory:', enableCron: true, deferStart: true });
  server.services.agents.create({ ...daily, displayName: 'startup', cronExpr: '* * * * *' });
  server.db.exec(`CREATE TRIGGER no_dispatch BEFORE INSERT ON agent_runs
    BEGIN SELECT RAISE(ABORT, 'startup unavailable'); END`);
  await server.app.listen({ port: 0, host: '127.0.0.1' });
  expect(() => server.startRuntime()).toThrow('startup unavailable');
});

it('keeps the previous briefing as the cron baseline after an unrelated human follow-up', async () => {
  server = await createApp({ dbPath: ':memory:', adapters: { codex_cli: {
    run: async ctx => ({ replyText: ctx.run.triggerType === 'comment' ? '评论答复' : '上期简报' }),
  } } });
  const { agents, feed, cron, orchestrator } = server.services;
  const { agent } = agents.create({ ...daily, displayName: 'brief' });
  cron.start(noon);
  cron.stop();
  await orchestrator.waitForIdle();
  feed.createHumanComment(feed.list().items[0]!.id, { body: '另一个问题' });
  await orchestrator.waitForIdle();
  cron.start(new Date(2026, 11, 20, 12));
  cron.stop();
  await orchestrator.waitForIdle();
  const prompt = agents.runs(agent.id)[0]!.promptText;
  expect(prompt).toContain('上期简报');
  expect(prompt).not.toContain('评论答复');
});

it('catches up only the most recent slot, including an exact match, once across database reopens', async () => {
  const dataDir = mkdtempSync(join(process.cwd(), '.test-cron-'));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(noon);
  const adapters = { codex_cli: { run: async () => ({ replyText: '今日摘要' }) } };
  server = await createApp({ dataDir, enableCron: false, adapters, providerOptions: noLocalProviders });
  const { agent } = server.services.agents.create({ ...daily, displayName: 'brief', cronExpr: '*/5 * * * *' });
  for (let i = 0; i < 2; i++) {
    await server.close();
    server = await createApp({ dataDir, adapters, enableCron: true, providerOptions: noLocalProviders });
    await server.services.orchestrator.waitForIdle();
    const runs = server.services.agents.runs(agent.id);
    expect(runs).toMatchObject([{ triggerType: 'cron_catch_up', status: 'succeeded' }]);
    expect(server.db.prepare('SELECT * FROM cron_dispatches').all()).toMatchObject([{
      agent_id: agent.id, is_catch_up: 1, scheduled_slot: noon.toISOString(), run_id: runs[0]!.id,
    }]);
    expect(server.services.agents.get(agent.id).lastScheduledSlot).toBe(noon.toISOString());
    expect(server.services.feed.list().items).toMatchObject([{ source: 'cron', body: '今日摘要' }]);
  }
});

it('applies the 12-hour cutoff, ignores invalid, archived and disabled schedules, and allows muted agents', async () => {
  server = await createApp({
    dbPath: ':memory:', enableCron: false,
    adapters: { codex_cli: { run: async () => ({ replyText: '[NO_UPDATE]' }) } },
  });
  const { agents, cron, orchestrator } = server.services;
  agents.create({ ...daily, displayName: 'disabled', cronEnabled: false });
  agents.create({ ...daily, displayName: 'noCatchUp', cronCatchUpEnabled: false });
  agents.create({ ...daily, displayName: 'outOfWindow', cronExpr: '59 23 * * *' });
  agents.create({ ...daily, displayName: 'invalid', cronExpr: 'not cron' });
  agents.setLifecycle(agents.create({ ...daily, displayName: 'archived' }).agent.id, 'archived');
  const { agent } = agents.create({ ...daily, displayName: 'muted', cronExpr: '0 0 * * *' });
  agents.setLifecycle(agent.id, 'muted');
  cron.start(noon);
  cron.stop();
  await orchestrator.waitForIdle();
  expect(server.db.prepare('SELECT agent_id, status FROM agent_runs').all()).toEqual([
    { agent_id: agent.id, status: 'skipped_no_update' },
  ]);
  expect(server.services.feed.list().items).toEqual([]);
});

it('rolls back the slot and agent timestamp if the corresponding queue insert fails', async () => {
  server = await createApp({
    dbPath: ':memory:', enableCron: false,
    adapters: { codex_cli: { run: async () => ({ replyText: '恢复' }) } },
  });
  const { db, services: { agents, cron, orchestrator } } = server;
  const { agent } = agents.create({ ...daily, displayName: 'brief' });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(noon);
  db.exec(`CREATE TRIGGER block_run BEFORE INSERT ON agent_runs
    BEGIN SELECT RAISE(ABORT, 'queue unavailable'); END`);
  expect(() => cron.start(noon)).toThrow('queue unavailable');
  expect(agents.get(agent.id).lastScheduledSlot).toBeNull();
  expect(db.prepare('SELECT id FROM cron_dispatches').all()).toEqual([]);
  db.exec('DROP TRIGGER block_run');
  await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
  expect(agents.runs(agent.id)).toEqual([]);
  cron.start();
  cron.stop();
  await orchestrator.waitForIdle();
  expect(agents.runs(agent.id)).toMatchObject([{ status: 'succeeded' }]);
});

it('reschedules edited agents, refreshes the previous summary, stays silent on no change and stops archived jobs', async () => {
  const prompts: string[] = [];
  server = await createApp({
    dbPath: ':memory:', enableCron: true,
    adapters: { codex_cli: { async run({ prompt }) {
      prompts.push(prompt);
      return { replyText: prompts.length === 1 ? '上线了新功能' : ' [NO_UPDATE]\n' };
    } } },
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(noon.getTime() - 1000);
  const { agents, feed, orchestrator } = server.services;
  const { agent } = agents.create({
    ...daily, displayName: 'brief', cronPrompt: '检查发布', adapterConfig: { lastSummary: '开发中' },
  });
  await vi.advanceTimersByTimeAsync(1000);
  await orchestrator.waitForIdle();
  expect(prompts).toHaveLength(1);
  for (const part of ['检查发布', '开发中', '[NO_UPDATE]']) expect(prompts[0]).toContain(part);
  agents.update(agent.id, { cronExpr: '* * * * *' });
  await vi.advanceTimersByTimeAsync(60_000);
  await orchestrator.waitForIdle();
  expect(prompts[1]).toContain('上线了新功能');
  expect(agents.runs(agent.id)).toMatchObject([
    { triggerType: 'cron', status: 'skipped_no_update' }, { triggerType: 'cron', status: 'succeeded' },
  ]);
  expect(agents.get(agent.id)).toMatchObject({ runtimeStatus: 'idle', adapterConfig: { lastSummary: '上线了新功能' } });
  expect(feed.list().items).toMatchObject([{ source: 'cron', body: '上线了新功能', comments: [] }]);
  agents.setLifecycle(agent.id, 'archived');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(agents.runs(agent.id)).toHaveLength(2);
});
