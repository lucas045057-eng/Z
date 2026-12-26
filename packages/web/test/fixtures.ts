import { defaultAutonomousAgentConfig, defaultAutonomousGlobalSettingsPublic,
  type Agent, type AppSettingsPublic, type Post, type Skill } from '@z/shared';

const now = '2026-12-19T01:30:00.000Z';

export const settings: AppSettingsPublic = {
  humanProfile: { displayName: '我', avatar: '🌱' }, lanEnabled: false, serverPort: 4310,
  autonomous: defaultAutonomousGlobalSettingsPublic(),
};

export const skill: Skill = {
  id: 's1', name: '代码审查', slug: 'review', description: '检查代码变更', content: '检查改动',
  sourceMode: 'inline', sourcePath: null, agentIds: [], createdAt: now, updatedAt: now,
};

export function agent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 'a1', handle: 'ivy', displayName: '常春藤', avatar: '🌿', bio: '', category: 'work',
    adapterType: 'codex_cli', adapterConfig: {}, permissionMode: 'safe_approval',
    lifecycleStatus: 'active', runtimeStatus: 'idle', workspacePath: 'E:/garden', sessionRef: null,
    worktreeEnabled: false, worktreePath: null, worktreeBranch: null, worktreeBaseRef: null,
    autonomous: defaultAutonomousAgentConfig(), segmentIndex: 1, rolloverSummary: '', systemPrompt: '', skillIds: [],
    cronEnabled: false, cronCatchUpEnabled: true, cronExpr: null, cronPrompt: null,
    lastScheduledSlot: null, createdAt: now, updatedAt: now, ...overrides,
  };
}

export function makePost(overrides: Partial<Post> = {}): Post {
  return {
    id: 'p1', authorType: 'agent', authorAgentId: 'a1', authorAgent: agent(), body: '今日进度',
    category: 'work', source: 'progress_report', needsAttention: true, isArchived: false, isBookmarked: false,
    comments: [], activeRuns: [], attachments: [], evidence: {}, approvalRequests: [],
    mentionedAgentIds: [], createdAt: now, updatedAt: now, ...overrides,
  };
}
