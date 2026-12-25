import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AgentRun, ApprovalRequest } from '@z/shared';
import { broadcastNotifications, clearSeenThreads } from './notificationService.js';
import { transaction } from '../db/database.js';
import { HttpError } from '../utils/errors.js';
import { type AgentService, runFromRow } from './agentService.js';
import { approvalColumns, approvalFromRow } from './feedReader.js';
import { insertQueuedRun, recordTurn } from './runQueue.js';
import type { SseHub } from './sseHub.js';

export const PlanSchema = z.strictObject({
  title: z.string().trim().min(1),
  planSummary: z.string().trim().min(1),
  proposedActions: z.array(z.string()).default([]),
});
type Plan = z.infer<typeof PlanSchema>;
type Decision = 'approved' | 'rejected';

export class ApprovalService {
  private readonly waiters = new Map<string, (decision: Decision) => void>();

  constructor(private readonly db: DatabaseSync, private readonly agents: AgentService,
    private readonly sse: SseHub, private readonly notifyQueued: (run: AgentRun) => void) {}

  forRun(runId: string): ApprovalRequest | undefined {
    const row = this.db.prepare(`SELECT ${approvalColumns} FROM approval_requests WHERE run_id=? ORDER BY rowid DESC LIMIT 1`).get(runId);
    return row && approvalFromRow(row);
  }

  hasPending(agentId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM approval_requests WHERE agent_id=? AND status='pending'").get(agentId));
  }

  /** Called within the transaction that finishes a run. A stopped plan must never elevate a later workspace. */
  expire(runId: string) {
    const row = this.db.prepare(`UPDATE approval_requests SET status='rejected', decision_note=?, decided_at=?
      WHERE run_id=? AND status='pending' RETURNING *`).get('原任务未完成，审批已失效', new Date().toISOString(), runId);
    if (row?.post_id) clearSeenThreads(this.db, [String(row.post_id)]);
    if (row) this.waiters.get(String(row.id))?.('rejected');
    return row && approvalFromRow(row);
  }

  create(run: AgentRun, postId: string | null, commentId: string | null, plan: Plan, id: string = randomUUID()): ApprovalRequest {
    const existing = this.forRun(run.id);
    if (existing && (postId !== null || existing.status === 'pending' ||
      (existing.title === plan.title && existing.planSummary === plan.planSummary
        && JSON.stringify(existing.proposedActions) === JSON.stringify(plan.proposedActions)))) return existing;
    const approval = this.insert(run, postId, commentId, plan, id);
    this.sse.broadcast({ type: 'approval.created', data: approval });
    broadcastNotifications(this.db, this.sse);
    return approval;
  }

  private insert(run: AgentRun, postId: string | null, commentId: string | null, plan: Plan, id: string) {
    const { title, planSummary, proposedActions } = PlanSchema.parse(plan);
    const row = this.db.prepare(`INSERT INTO approval_requests
      (id, agent_id, post_id, comment_id, run_id, title, plan_summary, proposed_actions_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`).get(
      id, run.agentId, postId, postId === null ? null : commentId, run.id, title, planSummary,
      JSON.stringify(proposedActions), new Date().toISOString(),
    );
    return approvalFromRow(row!);
  }

  private waitForDecision(approvalId: string, signal: AbortSignal): Promise<Decision> {
    if (this.waiters.has(approvalId)) throw new Error('此审批已在等待决定');
    const row = this.db.prepare('SELECT status FROM approval_requests WHERE id=?').get(approvalId);
    if (!row) throw new HttpError(404, '审批不存在');
    if (row.status === 'approved' || row.status === 'rejected') return Promise.resolve(row.status);
    return new Promise(resolve => {
      const settle = (status: Decision) => {
        signal.removeEventListener('abort', abort);
        this.waiters.delete(approvalId);
        resolve(status);
      };
      const abort = () => this.resolveDecision(approvalId, 'cancelled', '本次操作已取消');
      this.waiters.set(approvalId, settle);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
  }

  createLiveApproval(run: AgentRun, postId: string | null, commentId: string | null, plan: Plan, signal: AbortSignal) {
    signal.throwIfAborted();
    const { approval, paused } = transaction(this.db, () => {
      if (this.forRun(run.id)?.status === 'pending') throw new HttpError(409, '此任务已有待处理审批');
      const row = this.db.prepare(`UPDATE agent_runs SET status='awaiting_approval', post_id=coalesce(?,post_id)
        WHERE id=? AND agent_id=? AND status='running' AND finished_at IS NULL RETURNING *`)
        .get(postId, run.id, run.agentId);
      if (!row) throw new HttpError(409, '任务已结束');
      this.db.prepare("UPDATE agents SET runtime_status='awaiting_approval', updated_at=? WHERE id=?")
        .run(new Date().toISOString(), run.agentId);
      return { approval: this.insert(run, postId, commentId, plan, randomUUID()), paused: runFromRow(row) };
    });
    const decision = this.waitForDecision(approval.id, signal);
    this.sse.broadcast({ type: 'approval.created', data: approval });
    broadcastNotifications(this.db, this.sse);
    this.sse.broadcast({ type: 'run.status', data: paused });
    this.sse.broadcast({ type: 'agent.status', data: this.agents.get(run.agentId) });
    return decision;
  }

  decide(id: string, status: Decision, decisionNote?: string): ApprovalRequest {
    return this.resolveDecision(id, status, decisionNote);
  }

  private resolveDecision(id: string, decision: Decision | 'cancelled', decisionNote?: string): ApprovalRequest {
    const status = decision === 'cancelled' ? 'rejected' : decision;
    const waiter = this.waiters.get(id);
    const { approval, followup, original, rejection } = transaction(this.db, () => {
      const row = this.db.prepare(`UPDATE approval_requests SET status=?, decision_note=?, decided_at=?
        WHERE id=? AND status='pending' RETURNING *`).get(status, decisionNote ?? null, new Date().toISOString(), id);
      if (!row) {
        if (!this.db.prepare('SELECT 1 FROM approval_requests WHERE id=?').get(id)) throw new HttpError(404, '审批不存在');
        throw new HttpError(409, '此审批已处理');
      }
      const approval = approvalFromRow(row);
      if (approval.postId) clearSeenThreads(this.db, [approval.postId]);
      const agent = this.agents.get(approval.agentId);
      let followup: AgentRun | undefined;
      if (status === 'approved' && agent.lifecycleStatus === 'archived') {
        throw new HttpError(409, '该 Agent 无法执行审批任务');
      }
      if (status === 'approved' && !waiter) {
        const promptText = [
          '用户已批准以下方案。仅执行本次获批的操作。', approval.title, approval.planSummary,
          ...approval.proposedActions.map(action => '- ' + action), decisionNote && '用户备注：' + decisionNote,
        ].filter(Boolean).join('\n');
        followup = insertQueuedRun(this.db, {
          agentId: agent.id, postId: approval.postId, triggerCommentId: approval.postId ? approval.commentId : null,
          triggerType: 'approval_followup', permissionOverride: 'trust_workspace', promptText,
        });
      }
      const rejection = decision === 'rejected'
        ? recordTurn(this.db, agent, 'system', '用户已拒绝方案「' + approval.title + '」' +
          (decisionNote ? '：' + decisionNote : ''), approval.runId)
        : undefined;
      if (waiter) {
        const original = this.db.prepare(`UPDATE agent_runs SET status='running'
          WHERE id=? AND status='awaiting_approval' AND finished_at IS NULL RETURNING *`).get(approval.runId);
        if (original) this.db.prepare("UPDATE agents SET runtime_status='running', updated_at=? WHERE id=?")
          .run(new Date().toISOString(), agent.id);
        return { approval, followup, original, rejection };
      }
      const original = this.db.prepare(`UPDATE agent_runs SET status='succeeded'
        WHERE id=? AND status='awaiting_approval' RETURNING *`).get(approval.runId);
      this.db.prepare(`UPDATE agents SET runtime_status=?, updated_at=?
        WHERE id=? AND runtime_status!='running'`).run(
        this.hasPending(agent.id) ? 'awaiting_approval' : 'idle', new Date().toISOString(), agent.id,
      );
      return { approval, followup, original, rejection };
    });
    waiter?.(status);
    this.sse.broadcast({ type: 'approval.updated', data: approval });
    broadcastNotifications(this.db, this.sse);
    if (rejection) this.sse.broadcast({ type: 'turn.created', data: rejection });
    if (original) this.sse.broadcast({ type: 'run.status', data: runFromRow(original) });
    this.sse.broadcast({ type: 'agent.status', data: this.agents.get(approval.agentId) });
    if (followup) this.notifyQueued(followup);
    return approval;
  }
}
