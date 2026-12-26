import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { isNoUpdateResponse, type AdapterType, type Agent, type AgentRun, type Attachment, type RunStatus } from '@z/shared';
import type { AdapterRunResult, AgentAdapter } from '../adapters/agentAdapter.js';
import { broadcastNotifications } from './notificationService.js';
import { transaction } from '../db/database.js';
import type { McpServer, ScheduledDraft } from '../mcp/server.js';
import { HttpError } from '../utils/errors.js';
import { mergeEvidence } from '../utils/evidence.js';
import { snapshotGit, collectGitEvidence } from '../utils/gitEvidence.js';
import { hostWorkspacePath, resolveUploadPath } from '../utils/paths.js';
import { type AgentService, runFromRow, turnFromRow, turnsFromRows } from './agentService.js';
import { documentExcerpts, referencedDocuments } from './documentText.js';
import { type ApprovalService, PlanSchema } from './approvalService.js';
import type { FeedService } from './feedService.js';
import { runLog } from './runLog.js';
import { insertQueuedRun, isDirectMessageRun, isWorkspaceChanging, recordTurn, type QueuedRunInput } from './runQueue.js';
import type { SkillService } from './skillService.js';
import type { SseHub } from './sseHub.js';
import type { WorktreeService } from './worktreeService.js';

const structuredPlan = z.object({ needsApproval: PlanSchema, replyText: z.string().optional() });
function parsePlan(result: AdapterRunResult): AdapterRunResult {
  if (result.needsApproval || !result.replyText.trimStart().startsWith('{')) return result;
  try {
    const plan = structuredPlan.parse(JSON.parse(result.replyText));
    return { ...result, needsApproval: plan.needsApproval, replyText: plan.replyText || plan.needsApproval.planSummary };
  } catch {
    return result;
  }
}

interface ActiveRun {
  id: string;
  controller: AbortController;
  done: Promise<void>;
}

export class RunOrchestrator {
  private readonly active = new Map<string, ActiveRun>();
  private readonly rollovers = new Map<string, Promise<Agent>>();
  private readonly shutdown = new AbortController();
  private pending?: NodeJS.Immediate;
  private started = false;

  constructor(
    private readonly db: DatabaseSync, private readonly agents: AgentService, private readonly feed: FeedService,
    private readonly approvals: ApprovalService, private readonly sse: SseHub, private readonly mcp: McpServer,
    private readonly adapters: Record<AdapterType, AgentAdapter>, private readonly uploadsRoot: string,
    private readonly worktrees: WorktreeService, private readonly skills: SkillService,
    private readonly onUserActivity?: (agentId: string) => void,
  ) {}

  start() {
    if (this.started) return;
    const recovered = transaction(this.db, () => {
      this.db.exec(`UPDATE agents SET runtime_status='idle' WHERE id IN
        (SELECT agent_id FROM agent_runs WHERE status='running')`);
      const stale = this.db.prepare(`UPDATE agent_runs SET status='failed', finished_at=?, error_message=?
        WHERE status='running' RETURNING id`).all(new Date().toISOString(), '服务重启，上次运行已中断');
      for (const row of stale) this.approvals.expire(String(row.id));
      this.db.prepare(`UPDATE agent_runs SET finished_at=?
        WHERE status='awaiting_approval' AND finished_at IS NULL`).run(new Date().toISOString());
      return stale.length;
    });
    if (recovered) broadcastNotifications(this.db, this.sse);
    this.started = true;
    this.wake();
  }

  isBusy(agentId: string): boolean {
    return this.active.has(agentId) || this.rollovers.has(agentId) || isWorkspaceChanging(this.db, agentId) ||
      Boolean(this.db.prepare("SELECT 1 FROM agent_runs WHERE agent_id=? AND status IN ('queued','running') LIMIT 1").get(agentId));
  }

  enqueueRun(input: QueuedRunInput): AgentRun {
    this.agents.requireTriggerable(input.agentId);
    const run = insertQueuedRun(this.db, input);
    this.notifyQueued(run);
    return run;
  }

  notifyQueued(run: AgentRun) {
    this.onUserActivity?.(run.agentId);
    this.sse.broadcast({ type: 'run.status', data: run });
    this.wake();
  }

  assertSegmentReady(agentId: string) {
    if (this.rollovers.has(agentId)) throw new HttpError(409, '对话正在切段，请稍后重试');
  }

  wake() {
    if (!this.started || this.pending || this.shutdown.signal.aborted) return;
    this.pending = setImmediate(() => {
      this.pending = undefined;
      const queued = this.db.prepare(`SELECT agent_id FROM agent_runs WHERE status='queued'
        GROUP BY agent_id ORDER BY min(rowid)`).all();
      for (const row of queued) {
        const id = String(row.agent_id);
        if (!this.active.has(id) && !this.rollovers.has(id)) this.startNext(id);
      }
    });
  }

  private startNext(agentId: string) {
    const agent = this.agents.get(agentId);
    if (agent.lifecycleStatus === 'archived') {
      this.cancelQueued(agentId);
      return;
    }
    const run = transaction(this.db, () => {
      const row = this.db.prepare(`UPDATE agent_runs SET status='running', started_at=?
        WHERE id=(SELECT id FROM agent_runs WHERE agent_id=? AND status='queued' ORDER BY created_at,rowid LIMIT 1)
        AND status='queued' RETURNING *`).get(new Date().toISOString(), agentId);
      if (!row) return;
      this.db.prepare("UPDATE agents SET runtime_status='running' WHERE id=?").run(agentId);
      return runFromRow(row);
    });
    if (!run) return;
    this.onUserActivity?.(agentId);
    const controller = new AbortController();
    const done = Promise.resolve().then(() => this.execute(run, controller.signal)).finally(() => {
      this.active.delete(agentId);
      this.wake();
    });
    this.active.set(agentId, { id: run.id, controller, done });
    this.broadcastStatus(run);
  }

  private broadcastStatus(run: AgentRun) {
    this.sse.broadcast({ type: 'run.status', data: run });
    this.sse.broadcast({ type: 'agent.status', data: this.agents.get(run.agentId) });
  }

  private context(run: AgentRun) {
    if (run.triggerType === 'direct_message') {
      const row = this.db.prepare(`SELECT * FROM conversation_turns
        WHERE agent_id=? AND run_id=? AND role='user'`).get(run.agentId, run.id);
      if (!row) throw new Error('私聊消息不存在，无法回复');
      const turn = turnFromRow(this.db, row);
      return { attachments: turn.attachments, prompt: turn.content };
    }
    if (isDirectMessageRun(run)) return { attachments: [], prompt: run.promptText };
    const attachments: Attachment[] = [];
    let prompt = run.promptText;
    if (run.postId) {
      const post = this.feed.getPost(run.postId);
      attachments.push(...post.attachments);
      if (run.triggerCommentId) {
        const trigger = post.comments.find(comment => comment.id === run.triggerCommentId);
        if (trigger) attachments.push(...trigger.attachments);
      }
      if (run.triggerType !== 'human_post_mention') prompt = '原动态：\n' + post.body + '\n\n用户留言：\n' + prompt;
    } else if (['comment', 'human_post_mention'].includes(run.triggerType)) {
      throw new Error('原动态不存在，无法回复');
    }
    return { attachments, prompt };
  }

  private history(agent: Agent, run?: AgentRun) {
    const direct = !!run && isDirectMessageRun(run);
    const rows = this.db.prepare(`SELECT t.* FROM conversation_turns t
      WHERE t.agent_id=? AND t.segment_index=? AND NOT EXISTS (
        SELECT 1 FROM agent_runs r WHERE r.id=t.run_id
          AND (r.trigger_type='direct_message' OR (r.trigger_type='approval_followup' AND r.post_id IS NULL))
          AND (?=0 OR r.started_at IS NULL OR r.id=?)
      ) ORDER BY t.created_at, t.rowid`).all(agent.id, agent.segmentIndex, Number(direct), run?.id ?? null);
    const turns = turnsFromRows(this.db, rows);
    return direct ? turns : turns.filter(turn => !turn.meta.directMessage);
  }

  private async execute(run: AgentRun, signal: AbortSignal) {
    const log = runLog(this.db, this.sse, run);
    let status: RunStatus = 'failed';
    let error: string | null = null;
    try {
      const agent = this.agents.get(run.agentId);
      if (agent.lifecycleStatus === 'archived') {
        status = 'cancelled';
        return;
      }
      signal.throwIfAborted();
      const { attachments, prompt } = this.context(run);
      const turns = this.history(agent, run);
      const files = run.triggerType === 'direct_message' && !attachments.length
        ? referencedDocuments(prompt, turns) : attachments;
      const resolved = files.map(file => ({
        ...file, localSourcePath: resolveUploadPath(this.uploadsRoot, file.storedRelPath),
      }));
      const documents = run.triggerType === 'direct_message'
        ? await documentExcerpts(resolved, signal, log.onStep) : undefined;
      signal.throwIfAborted();
      const skills = this.skills.resolveForRun(agent, run.promptText);
      if (run.triggerType !== 'direct_message') {
        const turn = recordTurn(this.db, agent, 'user', prompt, run.id, attachments);
        this.sse.broadcast({ type: 'turn.created', data: turn });
      }
      const permissionMode = run.permissionOverride ?? agent.permissionMode;
      const executionCwd = agent.worktreeEnabled ? await this.worktrees.ensureReady(agent, signal) : agent.workspacePath;
      const { wslDistro } = agent.adapterConfig;
      const gitCwd = hostWorkspacePath(executionCwd, wslDistro);
      const captureGit = agent.adapterType === 'acp' || agent.worktreeEnabled || permissionMode !== 'safe_approval';
      const before = captureGit && gitCwd ? await snapshotGit(gitCwd, signal) : undefined;
      signal.throwIfAborted();
      const adapter = this.adapters[agent.adapterType];
      const runtime = { ...agent, workspacePath: executionCwd };
      const mcp = !wslDistro && agent.adapterType !== 'pi_rpc'
        ? this.mcp.open(run, signal) : undefined;
      let result: AdapterRunResult;
      let draft: ScheduledDraft | undefined;
      let sessionRef = agent.sessionRef;
      const onSessionRef = (ref: string | null) => {
        if ((signal.aborted && ref !== null) || sessionRef === ref) return;
        this.db.prepare('UPDATE agents SET session_ref=?, updated_at=? WHERE id=?')
          .run(ref, new Date().toISOString(), agent.id);
        sessionRef = ref;
        this.sse.broadcast({ type: 'agent.updated', data: this.agents.get(agent.id) });
      };
      try {
        result = await adapter.run({
          agent: runtime, run, prompt, turns, signal, permissionMode, mcp, onSessionRef,
          requestApproval: (plan, requestSignal) => {
            requestSignal.throwIfAborted();
            if (isDirectMessageRun(run)) {
              return this.approvals.createLiveApproval(run, null, null, plan, requestSignal);
            }
            const postId = run.postId ?? this.approvals.forRun(run.id)?.postId ??
              this.feed.createAgentPost(agent.id, { body: plan.planSummary,
                source: run.triggerType === 'progress_report' ? 'progress_report' : 'system' }, mcp?.scheduledPostId).id;
            const decision = this.approvals.createLiveApproval(run, postId, run.triggerCommentId, plan, requestSignal);
            if (postId && run.postId && agent.lifecycleStatus === 'active') this.feed.setPostAttention(postId, true);
            return decision;
          },
          onSessionDiscarded: ref => { if (!agent.sessionRef && sessionRef === ref) onSessionRef(null); },
          onStep: log.onStep, onLog: log.onLog,
          attachments: resolved, documents, skills,
        });
      } finally {
        if (mcp) draft = this.mcp.revoke(mcp.token);
      }
      signal.throwIfAborted();
      if (result.sessionRef !== undefined) onSessionRef(result.sessionRef);
      const cron = run.triggerType === 'cron' || run.triggerType === 'cron_catch_up';
      if (cron && isNoUpdateResponse(result.replyText)) {
        if (draft && this.approvals.forRun(run.id)?.postId === draft.postId) {
          this.feed.finishScheduledApproval(agent.id, draft.postId);
        }
        status = 'skipped_no_update';
        return;
      }
      if (permissionMode === 'safe_approval') result = parsePlan(result);
      else result = { ...result, needsApproval: undefined };
      if (before) {
        const git = await collectGitEvidence(gitCwd, before, signal);
        signal.throwIfAborted();
        result.evidence = mergeEvidence(result.evidence, git);
      }
      status = this.publish(agent, run, result, draft);
    } catch (err) {
      if (signal.aborted) status = 'cancelled';
      else error = err instanceof Error ? err.message : String(err);
    } finally {
      log.close();
      this.finish(run, status, error);
    }
  }

  private publish(agent: Agent, run: AgentRun, result: AdapterRunResult, draft?: ScheduledDraft): RunStatus {
    let approval = this.approvals.forRun(run.id);
    const plan = draft?.approval?.plan ?? result.needsApproval;
    const direct = isDirectMessageRun(run);
    const update = draft?.update?.body;
    const reply = result.replyText.trim();
    const body = (direct ? reply || update : update || reply) || plan?.planSummary || approval?.planSummary;
    if (!body) throw new Error('Agent 未返回正文');
    const evidence = result.evidence;
    if (direct) {
      const merged = mergeEvidence(draft?.update?.evidence, evidence);
      const meta = Object.keys(merged).length ? { ...result.meta, evidence: merged } : result.meta;
      const turn = recordTurn(this.db, agent, 'assistant', body, run.id, [], meta);
      this.sse.broadcast({ type: 'turn.created', data: turn });
      if (plan && approval?.status !== 'pending') {
        approval = this.approvals.create(run, null, null, plan, draft?.approval?.id);
      }
      return approval?.status === 'pending' ? 'awaiting_approval' : 'succeeded';
    }
    let postId = run.postId ?? approval?.postId;
    let commentId: string | null = null;
    if (draft && postId === draft.postId) {
      this.feed.finishScheduledApproval(agent.id, postId, {
        ...draft.update, body, evidence: mergeEvidence(draft.update?.evidence, evidence),
      });
    } else if (postId) {
      const comment = this.feed.createAgentComment(agent.id, postId, {
        body, evidence, runId: run.id, parentCommentId: run.triggerCommentId,
      });
      commentId = comment.id;
    } else {
      const source = run.triggerType === 'progress_report' ? 'progress_report' : 'cron';
      postId = this.feed.createAgentPost(agent.id, {
        ...draft?.update, body, evidence: mergeEvidence(draft?.update?.evidence, evidence), source,
      }, draft?.postId).id;
    }
    if (!run.postId) this.db.prepare('UPDATE agent_runs SET post_id=? WHERE id=?').run(postId, run.id);
    const turn = recordTurn(this.db, agent, 'assistant', body, run.id, [], result.meta);
    this.sse.broadcast({ type: 'turn.created', data: turn });
    if (!approval && plan) {
      approval = this.approvals.create(run, postId, commentId, plan, draft?.approval?.id);
    }
    if (approval?.status === 'pending') return 'awaiting_approval';
    if (!commentId) {
      this.db.prepare(`UPDATE agents SET adapter_config_json=json_set(adapter_config_json,'$.lastSummary',?)
        WHERE id=?`).run(body.replace(/\s+/g, ' ').slice(0, 500), agent.id);
    }
    return 'succeeded';
  }

  private finish(run: AgentRun, status: RunStatus, error: string | null) {
    const unread = status === 'succeeded' && isDirectMessageRun(run);
    const { ended, expired } = transaction(this.db, () => {
      const row = this.db.prepare(`UPDATE agent_runs SET status=?, finished_at=?, error_message=?
        WHERE id=? RETURNING *`).get(status, new Date().toISOString(), error, run.id);
      const expired = status === 'awaiting_approval' || status === 'succeeded' ? undefined : this.approvals.expire(run.id);
      const runtime = status === 'failed' ? 'error' : this.approvals.hasPending(run.agentId) ? 'awaiting_approval' : 'idle';
      this.db.prepare('UPDATE agents SET runtime_status=?, updated_at=? WHERE id=?')
        .run(runtime, new Date().toISOString(), run.agentId);
      if (unread) {
        this.db.prepare(`INSERT INTO unread_chat_replies (agent_id, run_id) VALUES (?, ?)
          ON CONFLICT(agent_id) DO UPDATE SET run_id=excluded.run_id`).run(run.agentId, run.id);
      }
      return { ended: runFromRow(row!), expired };
    });
    if (expired) this.sse.broadcast({ type: 'approval.updated', data: expired });
    if (expired || ended.status === 'failed') broadcastNotifications(this.db, this.sse);
    this.broadcastStatus(ended);
    if (unread) this.sse.broadcast({ type: 'chat.unread', data: { agentId: run.agentId, runId: run.id, unread: true } });
  }

  private cancelQueued(agentId: string, runId?: string) {
    const rows = this.db.prepare(`UPDATE agent_runs SET status='cancelled',finished_at=?
      WHERE agent_id=? AND status='queued' AND (? IS NULL OR id=?) RETURNING *`)
      .all(new Date().toISOString(), agentId, runId ?? null, runId ?? null);
    for (const row of rows) this.sse.broadcast({ type: 'run.status', data: runFromRow(row) });
  }

  async stopRun(id: string) {
    const row = this.db.prepare('SELECT * FROM agent_runs WHERE id=?').get(id);
    if (!row) throw new HttpError(404, '运行记录不存在');
    const run = runFromRow(row);
    if (run.status === 'queued') this.cancelQueued(run.agentId, id);
    const current = this.active.get(run.agentId);
    if (current?.id === id) {
      current.controller.abort();
      await Promise.all([current.done, this.adapters.acp.disposeAgent?.(run.agentId)]);
    }
    return runFromRow(this.db.prepare('SELECT * FROM agent_runs WHERE id=?').get(id)!);
  }

  async stopAgent(id: string) {
    this.agents.get(id);
    this.cancelQueued(id);
    const current = this.active.get(id);
    current?.controller.abort();
    await Promise.all([current?.done, this.adapters.acp.disposeAgent?.(id)]);
    return this.agents.get(id);
  }

  async rollover(id: string) {
    const agent = this.agents.get(id);
    if (agent.runtimeStatus === 'running' || this.active.has(id) || this.rollovers.has(id)) {
      throw new HttpError(409, '运行中无法切段');
    }
    if (this.db.prepare(`SELECT 1 FROM agent_runs WHERE agent_id=? AND status='queued'
      AND trigger_type='direct_message'`).get(id)) throw new HttpError(409, '私聊消息排队中，暂时无法切段');
    this.onUserActivity?.(id);
    const turns = this.history(agent);
    const content = turns.length
      ? turns.slice(-12).map(t => t.role + '：' + t.content.replace(/\s+/g, ' ').trim().slice(0, 150)).join('\n')
      : agent.rolloverSummary || '此前暂无对话记录。';
    const work = (async () => {
      await this.adapters.acp.disposeAgent?.(id);
      this.shutdown.signal.throwIfAborted();
      const turn = transaction(this.db, () => {
        this.db.prepare(`UPDATE agents SET rollover_summary=?, session_ref=NULL, segment_index=segment_index+1,
          updated_at=? WHERE id=?`).run(content, new Date().toISOString(), id);
        return recordTurn(this.db, this.agents.get(id), 'system', content, null, [], { rollover: true });
      });
      this.sse.broadcast({ type: 'turn.created', data: turn });
      const updated = this.agents.get(id);
      this.sse.broadcast({ type: 'agent.updated', data: updated });
      return updated;
    })().finally(() => {
      this.rollovers.delete(id);
      this.wake();
    });
    this.rollovers.set(id, work);
    return work;
  }

  async waitForIdle() {
    while (this.pending || this.active.size || this.rollovers.size) {
      if (this.pending) await new Promise<void>(resolve => setImmediate(resolve));
      await Promise.all([...this.active.values()].map(run => run.done).concat(
        [...this.rollovers.values()].map(work => work.then(() => {}, () => {})),
      ));
    }
  }

  async close() {
    this.shutdown.abort();
    clearImmediate(this.pending);
    this.pending = undefined;
    for (const run of this.active.values()) run.controller.abort();
    await this.waitForIdle();
    await this.adapters.acp.closeAll?.();
  }
}
