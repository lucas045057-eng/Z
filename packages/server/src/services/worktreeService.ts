import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  CreateAgentInputSchema, type Agent, type CreateAgentInput, type UpdateAgentInput,
  type WorktreeCleanupInput, type WorktreeStatus,
} from '@z/shared';
import { HttpError } from '../utils/errors.js';
import { worktreeWorkspace } from '../utils/paths.js';
import { ensureWorktree, inspectWorktree, provisionWorktree, removeWorktree } from '../utils/gitWorktree.js';
import { targetRuntime, type AgentService, type WorktreeBinding } from './agentService.js';
import { assertWorkspaceAvailable, withWorkspaceChange } from './runQueue.js';

const safeRemoval = { force: false, deleteBranch: false };

export class WorktreeService {
  constructor(private readonly db: DatabaseSync, private readonly agents: AgentService, private readonly dataDir: string,
    private readonly releaseWorkspace?: (id: string) => Promise<void> | undefined) {}

  private async provision(agentId: string, input: CreateAgentInput): Promise<WorktreeBinding> {
    const { worktreePath, worktreeBranch, worktreeBaseRef } = await provisionWorktree({
      dataDir: this.dataDir, agentId, displayName: input.displayName, handle: input.handle,
      workspacePath: worktreeWorkspace(input), branch: input.worktreeBranch,
    });
    return { worktreePath, worktreeBranch, worktreeBaseRef };
  }

  private async provisionAndSave<T>(id: string, input: CreateAgentInput, save: (tree: WorktreeBinding) => T) {
    const tree = await this.provision(id, input);
    try {
      return save(tree);
    } catch (error) {
      await removeWorktree({
        dataDir: this.dataDir, agentId: id, repoOrWorkspacePath: worktreeWorkspace(input),
        worktreePath: tree.worktreePath, branch: tree.worktreeBranch, force: true, deleteBranch: true,
      });
      throw error;
    }
  }

  async create(input: CreateAgentInput) {
    if (!input.worktreeEnabled) return this.agents.create(input);
    const id = randomUUID();
    return this.provisionAndSave(id, input, tree => this.agents.create(input, id, tree));
  }

  private checkout(agent: Agent) {
    const { id, workspacePath, worktreePath, worktreeBranch, worktreeBaseRef } = agent;
    if (!workspacePath || !worktreePath || !worktreeBranch || !worktreeBaseRef) {
      throw new HttpError(409, 'Worktree 配置不完整，请检查工作目录和分支');
    }
    return { dataDir: this.dataDir, agentId: id, workspacePath: worktreeWorkspace(agent),
      worktreePath, branch: worktreeBranch, baseRef: worktreeBaseRef };
  }

  ensureReady(agent: Agent, signal: AbortSignal) {
    return ensureWorktree(this.checkout(agent), signal);
  }

  async inspect(id: string): Promise<WorktreeStatus> {
    assertWorkspaceAvailable(this.db, id);
    const agent = this.agents.get(id);
    if (agent.worktreeEnabled) return inspectWorktree(this.checkout(agent));
    return {
      enabled: false, repoPath: null, worktreePath: null, executionPath: agent.workspacePath, branch: null, baseRef: null,
      exists: false, dirtyFilesCount: 0, aheadCount: 0, merged: false, diffStat: '', diff: '',
    };
  }

  private async remove(agent: Agent, options: WorktreeCleanupInput) {
    const checkout = this.checkout(agent);
    const status = await inspectWorktree(checkout);
    if (status.exists && (status.dirtyFilesCount > 0 || !status.merged) && !options.force) {
      throw new HttpError(409, 'Worktree 还有未提交改动或未合并提交，请先合并，或确认强制清理', 'WORKTREE_UNSAFE');
    }
    // On Windows a live process can keep its working directory locked.
    await this.releaseWorkspace?.(agent.id);
    try {
      await removeWorktree({ ...checkout, repoOrWorkspacePath: checkout.workspacePath, ...options });
    } catch (error) {
      // branch -d checks the current HEAD or upstream, which can differ from
      // the original base. Keep the binding usable if Git refuses that step.
      if (status.exists && !existsSync(checkout.worktreePath)) await ensureWorktree(checkout);
      throw error;
    }
    return status.exists;
  }

  async cleanup(id: string, options: WorktreeCleanupInput) {
    return withWorkspaceChange(this.db, id, async () => {
      const agent = this.agents.get(id);
      this.agents.assertIdle(id);
      if (!agent.worktreeEnabled) return agent;
      await this.remove(agent, options);
      return this.agents.update(id, { worktreeEnabled: false }, null);
    });
  }

  async update(id: string, changes: UpdateAgentInput) {
    assertWorkspaceAvailable(this.db, id);
    const old = this.agents.get(id);
    const { adapterType, wslDistro, resetConfig } = targetRuntime(old, changes);
    const previous = resetConfig ? undefined : old.adapterConfig;
    const workspacePath = changes.workspacePath ?? old.workspacePath;
    const enabled = changes.worktreeEnabled ?? old.worktreeEnabled;
    if (enabled) worktreeWorkspace({ workspacePath, adapterConfig: { wslDistro } });
    const moved = adapterType !== old.adapterType || workspacePath !== old.workspacePath;
    if (old.worktreeEnabled && changes.worktreeBranch != null && changes.worktreeBranch !== old.worktreeBranch) {
      throw new HttpError(409, '只能在启用独立 Worktree 时指定新分支');
    }
    if (enabled === old.worktreeEnabled && !(enabled && moved)) return this.agents.update(id, changes);

    return withWorkspaceChange(this.db, id, async () => {
      this.agents.assertIdle(id);
      const target = CreateAgentInputSchema.parse({
        displayName: changes.displayName ?? old.displayName, handle: changes.handle ?? old.handle,
        adapterType, workspacePath, worktreeEnabled: enabled, sessionRef: changes.sessionRef,
        adapterConfig: { command: changes.adapterConfig?.command ?? previous?.command,
          providerId: changes.adapterConfig?.providerId ?? previous?.providerId, wslDistro },
        worktreeBranch: old.worktreeEnabled ? undefined : changes.worktreeBranch,
      });
      const restore = old.worktreeEnabled && await this.remove(old, safeRemoval);
      try {
        if (!enabled) return this.agents.update(id, changes, null);
        return await this.provisionAndSave(id, target, tree => this.agents.update(id, changes, tree));
      } catch (error) {
        if (restore) await ensureWorktree(this.checkout(old));
        throw error;
      }
    });
  }
}
