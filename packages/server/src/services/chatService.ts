import type { DatabaseSync } from 'node:sqlite';
import type {
  AgentRun, ChatDetail, ChatSummary, CreateDirectMessageInput, SendDirectMessageResult,
} from '@z/shared';
import { transaction } from '../db/database.js';
import { type AgentService, runFromRow, turnsFromRows } from './agentService.js';
import { approvalColumns, approvalFromRow } from './feedReader.js';
import { notifyDispatch, type DispatchHook } from './feedService.js';
import type { RunOrchestrator } from './runOrchestrator.js';
import { insertQueuedRun, recordTurn } from './runQueue.js';
import type { SseHub } from './sseHub.js';

const activeMessages = `SELECT * FROM agent_runs WHERE post_id IS NULL
  AND trigger_type IN ('direct_message','approval_followup')
  AND status IN ('queued','running','awaiting_approval')`;

export class ChatService {
  constructor(private readonly db: DatabaseSync, private readonly agents: AgentService,
    private readonly sse: SseHub, private readonly orchestrator: RunOrchestrator,
    private readonly dispatchHook?: DispatchHook) {}

  list(): ChatSummary[] {
    const agents = this.agents.list().filter(agent => agent.lifecycleStatus !== 'archived');
    const rows = this.db.prepare(`SELECT t.* FROM agents a JOIN conversation_turns t ON t.rowid=(
      SELECT rowid FROM conversation_turns WHERE agent_id=a.id ORDER BY created_at DESC, rowid DESC LIMIT 1
    ) WHERE a.lifecycle_status!='archived'`).all();
    const last = new Map(turnsFromRows(this.db, rows).map(turn => [turn.agentId, turn]));
    const runs = new Map<string, AgentRun[]>();
    for (const row of this.db.prepare(activeMessages + ' ORDER BY created_at, rowid').all()) {
      const run = runFromRow(row);
      if (!runs.has(run.agentId)) runs.set(run.agentId, []);
      runs.get(run.agentId)!.push(run);
    }
    const pending = new Map(this.db.prepare(`SELECT agent_id, count(*) AS total FROM approval_requests
      WHERE post_id IS NULL AND status='pending' GROUP BY agent_id`).all()
      .map(row => [String(row.agent_id), Number(row.total)]));
    const unread = new Map(this.db.prepare('SELECT agent_id, run_id FROM unread_chat_replies').all()
      .map(row => [String(row.agent_id), String(row.run_id)]));
    return agents.map(agent => {
      const activeRuns = runs.get(agent.id) ?? [];
      const pendingApprovals = pending.get(agent.id) ?? 0;
      const unreadRunId = unread.get(agent.id);
      return {
        agent, lastTurn: last.get(agent.id) ?? null, activeRuns, pendingApprovals,
        ...(unreadRunId && { unreadRunId }),
        unreadOrPending: pendingApprovals > 0 || activeRuns.length > 0 || agent.runtimeStatus === 'awaiting_approval',
      };
    }).sort((a, b) => Date.parse(b.lastTurn?.createdAt ?? b.agent.updatedAt)
      - Date.parse(a.lastTurn?.createdAt ?? a.agent.updatedAt));
  }

  markRead(agentId: string, runId: string) {
    const { changes } = this.db.prepare('DELETE FROM unread_chat_replies WHERE agent_id=? AND run_id=?')
      .run(agentId, runId);
    if (changes) this.sse.broadcast({ type: 'chat.unread', data: { agentId, runId, unread: false } });
    return { ok: true };
  }

  detail(id: string): ChatDetail {
    const agent = this.agents.get(id);
    return {
      agent, turns: this.agents.turns(id),
      activeRuns: this.db.prepare(activeMessages + ' AND agent_id=? ORDER BY created_at, rowid').all(id).map(runFromRow),
      approvals: this.db.prepare(`SELECT ${approvalColumns} FROM approval_requests WHERE agent_id=? AND post_id IS NULL
        ORDER BY created_at, rowid`).all(id).map(approvalFromRow),
    };
  }

  send(id: string, input: CreateDirectMessageInput): SendDirectMessageResult {
    if (this.db.isTransaction) throw new Error('Chat writes must own the outer transaction');
    const { turn, run } = transaction(this.db, () => {
      const agent = this.agents.requireTriggerable(id);
      this.orchestrator.assertSegmentReady(id);
      const run = insertQueuedRun(this.db, {
        agentId: id, triggerType: 'direct_message', promptText: input.body, postId: null,
      });
      const turn = recordTurn(this.db, agent, 'user', input.body, run.id, input);
      return { turn, run };
    });
    this.sse.broadcast({ type: 'turn.created', data: turn });
    this.orchestrator.notifyQueued(run);
    notifyDispatch(run, this.dispatchHook);
    return { turn, run };
  }
}
