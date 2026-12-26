import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  AdapterConfigSchema, AdapterTypeSchema, AgentRunSchema, AgentSchema, ConversationTurnSchema,
  AutonomousAgentConfigSchema, CreateAgentInputSchema, LifecycleStatusSchema, ModelNameSchema, UpdateAgentInputSchema,
  availableAgentHandle, inferProviderId, permissionRank, WorkRunSchema,
  type Agent, type AgentRun, type Attachment, type ConversationTurn, type CreateAgentInput, type LifecycleStatus,
  type AutonomousAgentConfigInput, type UpdateAgentInput,
} from '@z/shared';
import { transaction } from '../db/database.js';
import { HttpError } from '../utils/errors.js';
import { worktreeWorkspace } from '../utils/paths.js';
import type { SseHub } from './sseHub.js';
import { attachmentFromRow } from './uploadService.js';
import { applyProviderDefaults, providerManifests } from './providerRegistry.js';

const providerBinding = z.looseObject({
  adapterType: AdapterTypeSchema.optional(),
  adapterConfig: AdapterConfigSchema.required({ providerId: true }),
});
type ProviderAgentInput = Omit<CreateAgentInput, 'adapterType'> & Pick<z.infer<typeof providerBinding>, 'adapterConfig'>;

const activeRunsSchema = WorkRunSchema.array();

export function parseAgentCreate(input: unknown) {
  const binding = providerBinding.safeParse(input);
  if (binding.success) input = { ...binding.data, adapterType: providerManifests[binding.data.adapterConfig.providerId].adapterType };
  return CreateAgentInputSchema.parse(input);
}

export function targetRuntime(old: Agent, patch: UpdateAgentInput) {
  const id = patch.adapterConfig?.providerId;
  const adapterType = id ? providerManifests[id].adapterType : patch.adapterType ?? old.adapterType;
  const resetConfig = adapterType !== old.adapterType || (id !== undefined && id !== inferProviderId(old));
  const distro = patch.adapterConfig?.wslDistro;
  const wslDistro = distro === undefined ? old.adapterConfig.wslDistro : distro ?? undefined;
  return { adapterType, wslDistro, resetConfig };
}

type Row = Record<string, unknown>;
export interface WorktreeBinding {
  worktreePath: string;
  worktreeBranch: string;
  worktreeBaseRef: string;
}
function config(row: Row) {
  const stored: Record<string, unknown> = JSON.parse(String(row.adapter_config_json));
  // Older clients could save arbitrary model strings. Never forward invalid ones to a CLI.
  if (typeof stored.model === 'string' && !ModelNameSchema.safeParse(stored.model).success) delete stored.model;
  return stored;
}

const selectAgent = `SELECT a.*, (
  SELECT json_group_array(handle ORDER BY rowid) FROM agent_handle_aliases WHERE agent_id=a.id
) AS handle_aliases, (
  SELECT json_group_array(skill_id ORDER BY added_at, rowid) FROM agent_skills WHERE agent_id=a.id
) AS skill_ids, ac.config_json AS autonomous_config_json
FROM agents a LEFT JOIN agent_autonomous_configs ac ON ac.agent_id = a.id`;

function agentFromRow(row: Row): Agent {
  const handleAliases: string[] = JSON.parse(String(row.handle_aliases));
  return AgentSchema.parse({
    id: row.id, handle: row.handle, displayName: row.display_name, avatar: row.avatar, bio: row.bio,
    ...(handleAliases.length && { handleAliases }),
    autonomous: row.autonomous_config_json == null ? undefined : JSON.parse(String(row.autonomous_config_json)),
    category: row.category, adapterType: row.adapter_type, lifecycleStatus: row.lifecycle_status,
    runtimeStatus: row.runtime_status, workspacePath: row.workspace_path, permissionMode: row.permission_mode,
    worktreeEnabled: Boolean(row.worktree_enabled), worktreePath: row.worktree_path,
    worktreeBranch: row.worktree_branch, worktreeBaseRef: row.worktree_base_ref,
    sessionRef: row.session_ref, segmentIndex: row.segment_index, rolloverSummary: row.rollover_summary,
    systemPrompt: row.system_prompt, adapterConfig: config(row), skillIds: JSON.parse(String(row.skill_ids)),
    cronExpr: row.cron_expr, cronPrompt: row.cron_prompt, cronEnabled: Boolean(row.cron_enabled),
    cronCatchUpEnabled: Boolean(row.cron_catch_up_enabled), lastScheduledSlot: row.last_scheduled_slot,
    createdAt: row.created_at, updatedAt: row.updated_at,
  });
}

export function runFromRow(row: Row): AgentRun {
  return AgentRunSchema.parse({
    id: row.id, agentId: row.agent_id, triggerType: row.trigger_type, postId: row.post_id,
    triggerCommentId: row.trigger_comment_id, promptText: row.prompt_text, status: row.status,
    currentStep: row.current_step, logTail: row.log_tail, errorMessage: row.error_message,
    permissionOverride: row.permission_override, startedAt: row.started_at, finishedAt: row.finished_at,
    createdAt: row.created_at,
  });
}

function parseTurn(row: Row, bookmarked: boolean, files?: Attachment[]): ConversationTurn {
  return ConversationTurnSchema.parse({
    id: row.id, agentId: row.agent_id, segmentIndex: row.segment_index, role: row.role,
    isBookmarked: bookmarked, content: row.content, runId: row.run_id, createdAt: row.created_at,
    attachments: files?.length ? files : JSON.parse(String(row.attachments_json)),
    meta: JSON.parse(String(row.meta_json)),
  });
}

export function turnFromRow(db: DatabaseSync, row: Row): ConversationTurn {
  return turnsFromRows(db, [row])[0]!;
}

export function turnsFromRows(db: DatabaseSync, rows: Row[]): ConversationTurn[] {
  if (!rows.length) return [];
  const ids = JSON.stringify(rows.map(row => row.id));
  const bookmarks = new Set(db.prepare(`SELECT target_id FROM bookmarks WHERE target_type='turn'
    AND target_id IN (SELECT value FROM json_each(?))`).all(ids).map(row => String(row.target_id)));
  const files = db.prepare(`SELECT * FROM attachments WHERE owner_type='turn'
    AND owner_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid`)
    .all(ids);
  const byTurn = new Map<string, Attachment[]>();
  for (const file of files) {
    const id = String(file.owner_id);
    if (!byTurn.has(id)) byTurn.set(id, []);
    byTurn.get(id)!.push(attachmentFromRow(file));
  }
  return rows.map(row => parseTurn(row, bookmarks.has(String(row.id)), byTurn.get(String(row.id))));
}

export class AgentService {
  constructor(private readonly db: DatabaseSync, private readonly sse: SseHub,
    private readonly onChange?: (agent: Agent) => void,
    private readonly onExecutionChange?: (id: string) => void) {}

  private row(id: string) {
    const row = this.db.prepare(selectAgent + ' WHERE a.id = ?').get(id);
    if (!row) throw new HttpError(404, 'Agent 不存在');
    return row;
  }

  get(id: string) { return agentFromRow(this.row(id)); }

  list(): Agent[] {
    return this.db.prepare(selectAgent + ' ORDER BY a.created_at, a.rowid').all().map(agentFromRow);
  }

  requireTriggerable(id: string) {
    const agent = this.get(id);
    if (agent.lifecycleStatus === 'archived') throw new HttpError(409, '已归档的 Agent 无法接收任务');
    return agent;
  }

  private handle(id: string, displayName: string, requested?: string) {
    const lookup = this.db.prepare(`SELECT 1 FROM agents WHERE handle=$handle AND id<>$id
      UNION ALL SELECT 1 FROM agent_handle_aliases WHERE handle=$handle AND agent_id<>$id`);
    const taken = (handle: string) => Boolean(lookup.get({ handle, id }));
    if (!requested) return availableAgentHandle(displayName, taken);
    if (taken(requested)) throw new HttpError(409, '该 handle 已被使用');
    return requested;
  }

  private sessionRef({ adapterType, sessionRef }: CreateAgentInput, id: string) {
    if (sessionRef) {
      const bound = this.db.prepare('SELECT 1 FROM agents WHERE adapter_type=? AND session_ref=? AND id<>?')
        .get(adapterType, sessionRef, id);
      if (bound) throw new HttpError(409, '该会话已绑定其他 Agent');
    }
    return sessionRef ?? null;
  }

  assertIdle(id: string) {
    if (this.db.prepare(`SELECT 1 FROM agent_runs WHERE agent_id=? AND status IN ('running','queued','awaiting_approval')`).get(id)) {
      throw new HttpError(409, '请先完成任务或处理审批，再切换适配器、工作目录、Worktree 或会话');
    }
  }

  private saveAutonomousConfig(agentId: string, input: AutonomousAgentConfigInput) {
    const config = AutonomousAgentConfigSchema.parse(input);
    this.db.prepare(`INSERT INTO agent_autonomous_configs(agent_id, config_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET config_json=excluded.config_json,
        next_wakeup_at=NULL, updated_at=excluded.updated_at`)
      .run(agentId, JSON.stringify(config), new Date().toISOString());
  }

  private syncSkills(agentId: string, skillIds: string[]) {
    const ids = JSON.stringify(skillIds);
    const missing = this.db.prepare('SELECT value FROM json_each(?) EXCEPT SELECT id FROM skills').get(ids);
    if (missing) throw new HttpError(400, '包含不存在的技能包');
    this.db.prepare('DELETE FROM agent_skills WHERE agent_id=?').run(agentId);
    this.db.prepare(`INSERT INTO agent_skills(agent_id,skill_id,added_at)
      SELECT ?,value,? FROM json_each(?) ORDER BY key`)
      .run(agentId, new Date().toISOString(), ids);
  }

  notifySkillsChanged(agentIds: string[]) {
    for (const id of agentIds) this.sse.broadcast({ type: 'agent.updated', data: this.get(id) });
  }

  create(input: CreateAgentInput | ProviderAgentInput, id: string = randomUUID(), tree?: WorktreeBinding): { agent: Agent } {
    const a = applyProviderDefaults(parseAgentCreate(input));
    if (a.worktreeEnabled) worktreeWorkspace(a);
    if (Boolean(a.worktreeEnabled) !== Boolean(tree)) throw new HttpError(400, '请先创建独立 Worktree');
    const now = new Date().toISOString();
    transaction(this.db, () => {
      this.db.prepare(`INSERT INTO agents
        (id,handle,display_name,avatar,bio,category,adapter_type,workspace_path,permission_mode,
         session_ref,system_prompt,adapter_config_json,
         cron_expr,cron_prompt,cron_enabled,cron_catch_up_enabled,created_at,updated_at,
         worktree_enabled,worktree_path,worktree_branch,worktree_base_ref)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, this.handle(id, a.displayName, a.handle), a.displayName, a.avatar ?? '🤖', a.bio ?? '', a.category ?? 'general',
        a.adapterType, a.workspacePath, a.permissionMode ?? 'full_access', this.sessionRef(a, id),
        a.systemPrompt ?? '', JSON.stringify(a.adapterConfig),
        a.cronExpr ?? null, a.cronPrompt ?? null, Number(a.cronEnabled ?? false),
        Number(a.cronCatchUpEnabled ?? true), now, now,
        Number(!!tree), tree?.worktreePath ?? null, tree?.worktreeBranch ?? null, tree?.worktreeBaseRef ?? null,
      );
      if (a.autonomous) this.saveAutonomousConfig(id, a.autonomous);
      if (a.skillIds?.length) this.syncSkills(id, a.skillIds);
    });
    const agent = this.get(id);
    this.sse.broadcast({ type: 'agent.created', data: agent });
    this.onChange?.(agent);
    return { agent };
  }

  update(id: string, input: UpdateAgentInput, binding?: WorktreeBinding | null): Agent {
    const executionChanged = transaction(this.db, () => this.updateRow(id, input, binding));
    if (executionChanged) this.onExecutionChange?.(id);
    return this.changed(id);
  }

  private updateRow(id: string, input: UpdateAgentInput, binding?: WorktreeBinding | null) {
    const old = this.get(id);
    const { skillIds, autonomous, ...changes } = UpdateAgentInputSchema.parse(input);
    const displayName = changes.displayName ?? old.displayName;
    const requested = changes.handle ?? (displayName === old.displayName ? old.handle : undefined);
    const handle = this.handle(id, displayName, requested);
    const profileOnly = binding === undefined && Object.keys(changes).every(key =>
      ['displayName', 'handle', 'avatar', 'bio'].includes(key));
    let executionChanged = false;
    if (profileOnly) {
      this.db.prepare('UPDATE agents SET handle=?,display_name=?,avatar=?,bio=?,updated_at=? WHERE id=?')
        .run(handle, displayName, changes.avatar ?? old.avatar, changes.bio ?? old.bio, new Date().toISOString(), id);
    } else {
      executionChanged = this.updateSettings(old, { ...changes, handle }, binding);
    }
    if (autonomous) this.saveAutonomousConfig(id, { ...old.autonomous, ...autonomous });
    if (skillIds !== undefined) this.syncSkills(id, skillIds);
    if (handle !== old.handle) {
      this.db.prepare('DELETE FROM agent_handle_aliases WHERE handle=? AND agent_id=?').run(handle, id);
      this.db.prepare('INSERT INTO agent_handle_aliases (handle, agent_id) VALUES (?, ?)').run(old.handle, id);
    }
    return executionChanged;
  }

  private updateSettings(old: Agent, changes: UpdateAgentInput, binding?: WorktreeBinding | null) {
    const id = old.id;
    const runtime = targetRuntime(old, changes);
    const { adapterType } = runtime;
    const changedAdapter = adapterType !== old.adapterType;
    const moved = changedAdapter || (changes.workspacePath !== undefined && changes.workspacePath !== old.workspacePath);
    const adapterConfig = this.updatedConfig(old, changes, runtime);
    if (binding !== null && (changes.worktreeEnabled ?? old.worktreeEnabled)) {
      worktreeWorkspace({ workspacePath: changes.workspacePath === undefined ? old.workspacePath : changes.workspacePath, adapterConfig });
    }
    const launchChanged = adapterConfig.wslDistro !== old.adapterConfig.wslDistro ||
      (old.adapterType === 'acp' && (
        adapterConfig.command !== old.adapterConfig.command ||
        JSON.stringify(adapterConfig.args ?? []) !== JSON.stringify(old.adapterConfig.args ?? [])));
    const nextMode = changes.permissionMode ?? old.permissionMode;
    const revokedTrust = !changedAdapter && old.adapterType === 'acp'
      && permissionRank(nextMode) < permissionRank(old.permissionMode);
    const executionChanged = moved || launchChanged || revokedTrust || binding !== undefined
      || (changes.sessionRef !== undefined && changes.sessionRef !== old.sessionRef);
    const changedBranch = changes.worktreeBranch !== undefined && changes.worktreeBranch !== old.worktreeBranch;
    const toggled = changes.worktreeEnabled !== undefined && changes.worktreeEnabled !== old.worktreeEnabled;
    if (executionChanged || changedBranch || toggled) this.assertIdle(id);
    if (binding === undefined && (changedBranch || toggled || (old.worktreeEnabled && moved))) {
      throw new HttpError(409, '只能在启用独立 Worktree 时指定新分支');
    }
    const tree = binding === undefined ? (old.worktreeEnabled ? old : null) : binding;
    if (tree && changes.sessionRef) throw new HttpError(400, '导入已有会话需沿用原工作目录');
    const resetSession = changedAdapter || binding !== undefined || launchChanged || (old.adapterType === 'acp' && moved);
    const a = { ...old, ...changes, adapterType, adapterConfig, worktreeEnabled: !!tree };
    // A client echoing the old session must not restore an ACP allow_always grant after a downgrade.
    if (revokedTrust || (resetSession && changes.sessionRef === undefined)) a.sessionRef = null;
    AgentSchema.parse(a);
    this.db.prepare(`UPDATE agents SET handle=?,display_name=?,avatar=?,bio=?,category=?,adapter_type=?,
        workspace_path=?,permission_mode=?,session_ref=?,system_prompt=?,adapter_config_json=?,
        cron_expr=?,cron_prompt=?,cron_enabled=?,cron_catch_up_enabled=?,updated_at=?,
        worktree_enabled=?,worktree_path=?,worktree_branch=?,
        worktree_base_ref=? WHERE id=?`).run(
      a.handle, a.displayName, a.avatar, a.bio, a.category, a.adapterType, a.workspacePath,
      a.permissionMode, this.sessionRef(a, id), a.systemPrompt, JSON.stringify(a.adapterConfig), a.cronExpr,
      a.cronPrompt, Number(a.cronEnabled), Number(a.cronCatchUpEnabled), new Date().toISOString(),
      Number(!!tree), tree?.worktreePath ?? null, tree?.worktreeBranch ?? null, tree?.worktreeBaseRef ?? null, id,
    );
    return executionChanged;
  }

  private updatedConfig(old: Agent, changes: UpdateAgentInput, runtime: ReturnType<typeof targetRuntime>) {
    if (old.adapterType === 'acp' && !runtime.resetConfig && runtime.wslDistro === old.adapterConfig.wslDistro &&
      Object.keys(changes.adapterConfig ?? {}).every(key => key === 'providerId' || key === 'wslDistro')) {
      return old.adapterConfig;
    }
    const previous = runtime.resetConfig ? {} : old.adapterConfig;
    const { model, reasoningEffort, serviceTier, ...next } = changes.adapterConfig ?? {};
    if (!runtime.resetConfig && old.adapterType === 'acp' && !old.adapterConfig.providerId) delete next.providerId;
    const adapterConfig = { ...previous, ...next, wslDistro: runtime.wslDistro };
    if (model !== undefined) adapterConfig.model = model || undefined;
    if (reasoningEffort !== undefined) adapterConfig.reasoningEffort = reasoningEffort || undefined;
    if (serviceTier !== undefined) adapterConfig.serviceTier = serviceTier || undefined;
    return applyProviderDefaults({ adapterType: runtime.adapterType, adapterConfig }).adapterConfig;
  }

  private changed(id: string): Agent {
    const agent = this.get(id);
    this.sse.broadcast({ type: 'agent.updated', data: agent });
    this.onChange?.(agent);
    return agent;
  }

  setLifecycle(id: string, status: LifecycleStatus) {
    this.row(id);
    this.db.prepare('UPDATE agents SET lifecycle_status=?, updated_at=? WHERE id=?')
      .run(LifecycleStatusSchema.parse(status), new Date().toISOString(), id);
    return this.changed(id);
  }

  activeRuns() {
    const rows = this.db.prepare(`SELECT r.id, r.agent_id AS agentId, r.status, r.trigger_type AS triggerType,
        r.post_id AS postId, r.current_step AS currentStep, r.started_at AS startedAt,
        r.created_at AS createdAt, r.finished_at AS finishedAt
      FROM agent_runs r JOIN agents a ON a.id = r.agent_id
      WHERE a.lifecycle_status != 'archived' AND r.status IN ('queued', 'running', 'awaiting_approval')
      ORDER BY r.created_at, r.rowid`).all();
    return activeRunsSchema.parse(rows);
  }

  runs(id: string): AgentRun[] {
    this.row(id);
    return this.db.prepare('SELECT * FROM agent_runs WHERE agent_id=? ORDER BY created_at DESC, rowid DESC')
      .all(id).map(runFromRow);
  }

  turns(id: string): ConversationTurn[] {
    this.row(id);
    const rows = this.db.prepare('SELECT * FROM conversation_turns WHERE agent_id=? ORDER BY created_at, rowid')
      .all(id);
    return turnsFromRows(this.db, rows);
  }
}
