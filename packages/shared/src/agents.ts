import { z } from 'zod';
import { AutonomousAgentConfigInputSchema, AutonomousAgentConfigSchema, defaultAutonomousAgentConfig } from './autonomous.js';
import { HandleSchema } from './text.js';

export const LifecycleStatusSchema = z.enum(['active', 'muted', 'archived']);
export const RuntimeStatusSchema = z.enum(['idle', 'running', 'awaiting_approval', 'error']);
export const ProviderIdSchema = z.enum(['claude_code', 'codex', 'antigravity', 'kimi_code', 'codebuddy', 'pi']);
export type ProviderId = z.infer<typeof ProviderIdSchema>;
export const AdapterTypeSchema = z.enum(['claude_code', 'codex_cli', 'acp', 'pi_rpc']);
export const PermissionModeSchema = z.enum(['safe_approval', 'trust_workspace']);
export const AgentCategorySchema = z.enum(['work', 'info', 'general']);
export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
export const ServiceTierSchema = z.enum(['default', 'fast']);
export const ModelNameSchema = z.string().trim().min(1).max(200)
  .refine(s => !/[\r\n\0]/.test(s) && !s.startsWith('-'), '模型名称无效');
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;
export type ServiceTier = z.infer<typeof ServiceTierSchema>;
export type LifecycleStatus = z.infer<typeof LifecycleStatusSchema>;
export type RuntimeStatus = z.infer<typeof RuntimeStatusSchema>;
export type AdapterType = z.infer<typeof AdapterTypeSchema>;
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const providerReasoningEfforts: Record<ProviderId, ReasoningEffort[]> = {
  claude_code: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  pi: ['low', 'medium', 'high', 'xhigh'],
  antigravity: [], kimi_code: [], codebuddy: [],
};

export function inferProviderId(agent: {
  adapterType: AdapterType;
  adapterConfig?: { providerId?: ProviderId; command?: string };
}): ProviderId | undefined {
  if (agent.adapterConfig?.providerId) return agent.adapterConfig.providerId;
  switch (agent.adapterType) {
    case 'claude_code': return 'claude_code';
    case 'codex_cli': return 'codex';
    case 'pi_rpc': return 'pi';
    case 'acp': {
      const bin = agent.adapterConfig?.command?.trim().split(/[\\/]/).pop()?.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
      if (bin === 'agy') return 'antigravity';
      if (bin === 'kimi') return 'kimi_code';
      if (bin === 'codebuddy') return 'codebuddy';
    }
  }
  return undefined;
}

const singleLine = z.string().refine(s => !/[\r\n\0]/.test(s));
export const WslDistroSchema = singleLine.refine(s => !/\p{Cc}/u.test(s), 'WSL 发行版名称无效')
  .trim().min(1).max(120).refine(s => !s.startsWith('-') && !s.includes('..') && !/[\\/]/.test(s), 'WSL 发行版名称无效');
const configFields = {
  providerId: ProviderIdSchema.optional(),
  wslDistro: WslDistroSchema.optional(),
  model: ModelNameSchema.optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  serviceTier: ServiceTierSchema.optional(),
  lastSummary: z.string().optional(),
  command: singleLine.trim().min(1).max(300).optional(),
  args: z.array(singleLine.max(1000)).max(50).optional(),
};

export const AdapterConfigSchema = z.strictObject(configFields);
export type AdapterConfig = z.infer<typeof AdapterConfigSchema>;

// Ignore unrecognized fields from older stored configurations on read.
export const PublicAdapterConfigSchema = z.object(configFields);
export type PublicAdapterConfig = z.infer<typeof PublicAdapterConfigSchema>;

const editable = {
  displayName: z.string().trim().min(1),
  handle: HandleSchema,
  avatar: z.string().trim().min(1),
  bio: z.string(),
  category: AgentCategorySchema,
  adapterType: AdapterTypeSchema,
  workspacePath: z.string().trim().min(1, '请填写工作目录'),
  permissionMode: PermissionModeSchema,
  sessionRef: z.string().trim().min(1).nullable(),
  systemPrompt: z.string(),
  cronExpr: z.string().nullable(),
  cronPrompt: z.string().nullable(),
  cronEnabled: z.boolean(),
  cronCatchUpEnabled: z.boolean(),
};

export const WorktreeBranchSchema = z.string().trim().min(1).max(120).refine(branch =>
  !branch.startsWith('-') && !branch.endsWith('.') && !branch.includes('..') && !branch.includes('@{')
  && !/[\s\p{Cc}~^:?*\[\\]/u.test(branch)
  && branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')),
  '请输入有效的 Git 分支名');

const inputFields = z.strictObject({
  ...editable, adapterConfig: AdapterConfigSchema, autonomous: AutonomousAgentConfigInputSchema,
  skillIds: z.array(z.string().min(1)).transform(ids => [...new Set(ids)]),
  worktreeEnabled: z.boolean(), worktreeBranch: WorktreeBranchSchema.nullable(),
}).partial();
function hasCommand({ adapterType, adapterConfig }: Pick<z.infer<typeof inputFields>, 'adapterType' | 'adapterConfig'>) {
  const provider = adapterConfig?.providerId;
  if (adapterType === 'acp' && (provider === 'antigravity' || provider === 'kimi_code' || provider === 'codebuddy')) return true;
  return adapterType !== 'acp' || Boolean(adapterConfig?.command);
}
const commandIssue = { path: ['adapterConfig', 'command'], message: '请填写启动命令' };
const sessionIssue = { path: ['sessionRef'], message: '导入已有会话需沿用原工作目录' };

export const CreateAgentInputSchema = inputFields.required({ displayName: true, adapterType: true, workspacePath: true })
  .extend({ category: AgentCategorySchema.default('general') })
  .refine(hasCommand, commandIssue)
  .refine(input => !input.worktreeEnabled || !input.sessionRef, sessionIssue);
export type CreateAgentInput = z.input<typeof CreateAgentInputSchema>;

export const UpdateAgentInputSchema = inputFields.extend({
  adapterConfig: AdapterConfigSchema.extend({
    wslDistro: WslDistroSchema.nullish(),
    model: ModelNameSchema.or(z.literal('')).nullish(),
    reasoningEffort: ReasoningEffortSchema.or(z.literal('')).nullish(),
    serviceTier: ServiceTierSchema.or(z.literal('')).nullish(),
  }).optional(),
})
  .refine(({ adapterConfig }) => !adapterConfig || !('command' in adapterConfig) || !!adapterConfig.command, commandIssue)
  .refine(input => !input.worktreeEnabled || !input.sessionRef, sessionIssue);
export type UpdateAgentInput = z.infer<typeof UpdateAgentInputSchema>;

export const AgentSchema = z.object({
  ...editable,
  autonomous: AutonomousAgentConfigSchema.default(defaultAutonomousAgentConfig),
  skillIds: z.array(z.string().min(1)).default([]),
  handleAliases: z.array(HandleSchema).optional(),
  worktreeEnabled: z.boolean(),
  worktreePath: z.string().nullable(),
  worktreeBranch: z.string().nullable(),
  worktreeBaseRef: z.string().nullable(),
  id: z.string().min(1),
  lifecycleStatus: LifecycleStatusSchema,
  runtimeStatus: RuntimeStatusSchema,
  segmentIndex: z.int().positive(),
  rolloverSummary: z.string(),
  adapterConfig: PublicAdapterConfigSchema,
  lastScheduledSlot: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
}).refine(hasCommand, commandIssue);
export type Agent = z.infer<typeof AgentSchema>;

/** Resolve old mentions after renaming. New mentions always use agent.handle. */
export function indexAgentHandles(agents: readonly Agent[]) {
  const index = new Map<string, Agent>();
  for (const agent of agents) {
    index.set(agent.handle, agent);
    for (const alias of agent.handleAliases ?? []) index.set(alias, agent);
  }
  return index;
}

export const WorktreeStatusSchema = z.object({
  enabled: z.boolean(),
  repoPath: z.string().nullable(),
  worktreePath: z.string().nullable(),
  executionPath: z.string().nullable(),
  branch: z.string().nullable(),
  baseRef: z.string().nullable(),
  exists: z.boolean(),
  dirtyFilesCount: z.int().nonnegative(),
  aheadCount: z.int().nonnegative(),
  merged: z.boolean(),
  diffStat: z.string(),
  diff: z.string(),
});
export type WorktreeStatus = z.infer<typeof WorktreeStatusSchema>;

export const WorktreeCleanupInputSchema = z.strictObject({
  force: z.boolean().default(false), deleteBranch: z.boolean().default(false),
});
export type WorktreeCleanupInput = z.infer<typeof WorktreeCleanupInputSchema>;
