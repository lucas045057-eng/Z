import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentRun, Attachment, ConversationTurn } from '@z/shared';
import { HttpError } from '../utils/errors.js';
import { runFromRow, turnFromRow } from './agentService.js';
import { linkAttachments } from './uploadService.js';

export function isDirectMessageRun(run: AgentRun) {
  return run.triggerType === 'direct_message' || (run.triggerType === 'approval_followup' && run.postId === null);
}

export type QueuedRunInput = Pick<AgentRun, 'agentId' | 'triggerType' | 'promptText'>
  & Partial<Pick<AgentRun, 'postId' | 'triggerCommentId' | 'permissionOverride'>>;

const changing = new WeakMap<DatabaseSync, Set<string>>();
export function isWorkspaceChanging(db: DatabaseSync, id: string): boolean {
  return changing.get(db)?.has(id) ?? false;
}

export function assertWorkspaceAvailable(db: DatabaseSync, id: string) {
  if (isWorkspaceChanging(db, id)) throw new HttpError(409, '正在切换 Worktree，请稍后重试');
}

export async function withWorkspaceChange<T>(db: DatabaseSync, id: string, change: () => Promise<T>): Promise<T> {
  assertWorkspaceAvailable(db, id);
  const ids = changing.get(db) ?? new Set<string>();
  changing.set(db, ids);
  ids.add(id);
  try { return await change(); } finally { ids.delete(id); }
}

/** Insert inside the caller's transaction. Wake the worker only after commit. */
export function insertQueuedRun(db: DatabaseSync, input: QueuedRunInput): AgentRun {
  assertWorkspaceAvailable(db, input.agentId);
  const row = db.prepare(`INSERT INTO agent_runs
    (id, agent_id, trigger_type, post_id, trigger_comment_id, prompt_text, permission_override, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?) RETURNING *`).get(
    randomUUID(), input.agentId, input.triggerType, input.postId ?? null, input.triggerCommentId ?? null,
    input.promptText, input.permissionOverride ?? null, new Date().toISOString(),
  );
  return runFromRow(row!);
}

export function recordTurn(db: DatabaseSync, agent: { id: string; segmentIndex: number },
  role: ConversationTurn['role'], content: string, runId: string | null,
  attachments: Attachment[] | { attachmentIds?: string[] } = [], meta: ConversationTurn['meta'] = {}): ConversationTurn {
  const id = randomUUID();
  const row = db.prepare(`INSERT INTO conversation_turns
    (id, agent_id, segment_index, role, content, attachments_json, meta_json, run_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`).get(id, agent.id, agent.segmentIndex, role, content,
    JSON.stringify(Array.isArray(attachments) ? attachments : []), JSON.stringify(meta), runId, new Date().toISOString());
  if (!Array.isArray(attachments)) linkAttachments(db, 'turn', id, attachments.attachmentIds);
  return turnFromRow(db, row!);
}
