import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Cron } from 'croner';
import type { Agent } from '@z/shared';
import { transaction } from '../db/database.js';
import type { AgentService } from './agentService.js';
import type { RunOrchestrator } from './runOrchestrator.js';
import { insertQueuedRun } from './runQueue.js';

const catchUpWindow = 12 * 60 * 60 * 1000;

function latestSlot(job: Cron, now: Date) {
  // previousRuns is exclusive. Adding 1 ms includes a slot exactly at startup.
  return job.previousRuns(1, new Date(now.getTime() + 1))[0];
}

export class CronService {
  private readonly jobs = new Map<string, Cron>();
  private started = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly agents: AgentService,
    private readonly orchestrator: RunOrchestrator,
  ) {}

  start(now = new Date()) {
    this.stop();
    this.started = true;
    try {
      for (const agent of this.agents.list()) {
        const job = this.rebuild(agent);
        if (!job || !agent.cronCatchUpEnabled) continue;
        const slot = latestSlot(job, now);
        if (slot && now.getTime() - slot.getTime() <= catchUpWindow) this.dispatch(agent, slot, true);
      }
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  rebuild(agent: Agent) {
    this.jobs.get(agent.id)?.stop();
    this.jobs.delete(agent.id);
    if (!this.started || agent.lifecycleStatus === 'archived' || !agent.cronEnabled || !agent.cronExpr) return;
    if (!Cron.validate(agent.cronExpr).valid) return;
    const job = new Cron(agent.cronExpr, { unref: true, catch: error => console.error('定时任务失败', error) }, self => {
      const slot = latestSlot(self, new Date());
      if (slot) this.dispatch(this.agents.get(agent.id), slot, false);
    });
    this.jobs.set(agent.id, job);
    return job;
  }

  stop() {
    this.started = false;
    for (const job of this.jobs.values()) job.stop();
    this.jobs.clear();
  }

  private prompt(agent: Agent) {
    const last = agent.adapterConfig.lastSummary?.slice(0, 500) || this.db.prepare(`SELECT substr(body, 1, 500) AS excerpt
      FROM posts WHERE author_agent_id = ? AND source<>'autonomous'
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(agent.id)?.excerpt;
    return [
      agent.cronPrompt || '请汇报最新进展。',
      '上次更新摘要：' + (last || '暂无'),
      '请与上次更新对比，只汇报实质变化。如果没有实质变化，请仅输出 [NO_UPDATE]。',
    ].join('\n\n');
  }

  private dispatch(agent: Agent, slot: Date, isCatchUp: boolean) {
    if (!agent.cronEnabled || agent.lifecycleStatus === 'archived') return;
    const scheduledSlot = slot.toISOString();
    const createdAt = new Date().toISOString();
    const dispatchId = randomUUID();
    const result = transaction(this.db, () => {
      const inserted = this.db.prepare(`INSERT INTO cron_dispatches
        (id, agent_id, scheduled_slot, is_catch_up, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(agent_id, scheduled_slot) DO NOTHING`)
        .run(dispatchId, agent.id, scheduledSlot, Number(isCatchUp), createdAt);
      if (!inserted.changes) return;
      this.db.prepare('UPDATE agents SET last_scheduled_slot = ? WHERE id = ?').run(scheduledSlot, agent.id);
      const promptText = this.prompt(agent);
      const run = insertQueuedRun(this.db, {
        agentId: agent.id, triggerType: isCatchUp ? 'cron_catch_up' : 'cron', promptText,
      });
      this.db.prepare('UPDATE cron_dispatches SET run_id = ? WHERE id = ?').run(run.id, dispatchId);
      return run;
    });
    if (result) this.orchestrator.notifyQueued(result);
  }
}
