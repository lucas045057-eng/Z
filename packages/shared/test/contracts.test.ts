import { describe, expect, it } from 'vitest';
import {
  PermissionModeSchema, permissionRank, defaultAutonomousAgentConfig,
  extractHashtags, CreateAgentListInputSchema, UpdateAgentListInputSchema, CreateBookmarkInputSchema,
  NotificationsResponseSchema, TrendingTagSchema, DetectedProviderSchema, ProviderIdSchema, inferProviderId,
  AdapterTypeSchema, AgentSchema, AppSettingsPublicSchema, ApprovalDecisionInputSchema,
  ChatDetailSchema, ChatSummarySchema, CreateAgentInputSchema, CreateCommentInputSchema,
  CreateDirectMessageInputSchema, CreatePostInputSchema, EvidenceBundleSchema,
  FeedTabSchema, HumanProfileSchema, RunTriggerTypeSchema, LifecycleStatusSchema, ModelCatalogSchema,
  RunStatusSchema, SendDirectMessageResultSchema, SseEventSchema,
  CreateSkillInputSchema, InspectedSkillSchema, InspectSkillPathInputSchema, SkillSchema, UpdateSkillInputSchema,
  UpdateAgentInputSchema, WorktreeCleanupInputSchema, WorktreeStatusSchema,
} from '../src/index.js';

const now = '2026-02-03T00:00:00.000Z';
it('indexes complete hashtags outside Markdown code, headings and URL fragments', () => {
  expect(extractHashtags('记录一下#宣传片 #DemoProject-002 #demoproject-002 #A_B #42 #foo.bar #宣传片'))
    .toEqual(['宣传片', 'demoproject-002', 'a_b', '42', 'foo']);
  expect(extractHashtags('# 标题\n## 副标题\nfoo#bar https://x.com/a#frag /#skip `#inline` \n~~~js\n#code\n~~~\n```\n#also\n``` #ok')).toEqual(['ok']);
  expect(extractHashtags('#' + '长'.repeat(41) + ' #' + 'A'.repeat(40))).toEqual(['a'.repeat(40)]);
});

it('validates X-style feed contracts and defaults new agents to general', () => {
  expect(CreateAgentInputSchema.parse({ displayName: '助手', adapterType: 'codex_cli', workspacePath: '/repo' }).category).toBe('general');
  expect(FeedTabSchema.options).toEqual(['all', 'agents']);
  for (const tab of ['attention', 'work', 'info']) expect(FeedTabSchema.safeParse(tab).success).toBe(false);
  expect(CreateAgentListInputSchema.parse({ name: '  收藏 ', agentIds: ['a', 'a'] })).toEqual({ name: '收藏', agentIds: ['a'] });
  expect(UpdateAgentListInputSchema.safeParse({ pinOrder: -1 }).success).toBe(false);
  expect(CreateBookmarkInputSchema.safeParse({ targetType: 'run', targetId: 'a' }).success).toBe(false);
  expect(TrendingTagSchema.safeParse({ tag: '好', count: 1, lastUsedAt: now }).success).toBe(true);
  expect(NotificationsResponseSchema.safeParse({ items: [], unreadCount: -1, pendingApprovalCount: 0 }).success).toBe(false);
});

const config = { providerId: 'codex', model: 'demo' };
const agent = {
  id: 'a', displayName: '开发', handle: 'dev', avatar: '🌿', bio: '', category: 'work',
  adapterType: 'codex_cli', lifecycleStatus: 'active', runtimeStatus: 'idle',
  workspacePath: '/repo', permissionMode: 'safe_approval', sessionRef: null,
  worktreeEnabled: false, worktreePath: null, worktreeBranch: null, worktreeBaseRef: null,
  segmentIndex: 1, rolloverSummary: '', systemPrompt: '', adapterConfig: config,
  cronExpr: null, cronPrompt: null,
  cronEnabled: false, cronCatchUpEnabled: true, lastScheduledSlot: null, createdAt: now, updatedAt: now,
};

describe('skill packs', () => {
  it('validates stored skills, change events and path previews', () => {
    const skill = { id: 's', name: '审阅', slug: 'review', description: '', sourceMode: 'linked',
      sourcePath: '/repo/SKILL.md', sourceMissing: true, content: '', agentIds: ['a'], createdAt: now, updatedAt: now };
    expect(SkillSchema.parse(skill)).toEqual(skill);
    expect(SseEventSchema.parse({ type: 'skills.updated', data: [skill] }).data).toEqual([skill]);
    expect(SkillSchema.safeParse({ ...skill, agentIds: [''] }).success).toBe(false);
    expect(InspectSkillPathInputSchema.parse({ path: ' /repo ' })).toEqual({ path: '/repo' });
    expect(InspectSkillPathInputSchema.safeParse({ path: '  ' }).success).toBe(false);
    const preview = { resolvedPath: '/repo/SKILL.md', name: '审阅', slug: 'review', description: '', content: '步骤', truncated: false };
    expect(InspectedSkillSchema.parse(preview)).toEqual(preview);
  });

  it('requires inline content or a linked path and rejects managed fields', () => {
    const name = '审阅';
    expect(CreateSkillInputSchema.parse({ name, content: '步骤' }))
      .toEqual({ name, content: '步骤', description: '', sourceMode: 'inline' });
    expect(CreateSkillInputSchema.parse({ name, sourceMode: 'linked', sourcePath: ' /repo ' }))
      .toEqual({ name, sourceMode: 'linked', sourcePath: '/repo', description: '', content: '' });
    for (const input of [
      {}, { content: ' ' }, { content: '步骤', sourcePath: '/repo' }, { sourceMode: 'linked' },
      { name: '\0审阅', content: '步骤' }, { content: '检查\0步骤' }, { description: 'x\0y', content: '步骤' },
      { sourceMode: 'linked', sourcePath: null }, { content: '步骤', id: 's' }, { content: 'x'.repeat(200_001) },
    ]) expect(CreateSkillInputSchema.safeParse({ name, ...input }).success).toBe(false);
  });

  it('leaves omitted patch fields alone and rejects contradictory source fields', () => {
    expect(UpdateSkillInputSchema.parse({ slug: ' Review ' })).toEqual({ slug: 'review' });
    expect(UpdateSkillInputSchema.parse({ sourcePath: '/repo' })).toEqual({ sourcePath: '/repo' });
    for (const patch of [
      { sourceMode: 'inline', sourcePath: '/repo' }, { sourceMode: 'inline', content: ' ' },
      { sourceMode: 'linked', sourcePath: null }, { agentIds: [] }, { description: 'x'.repeat(301) },
    ]) expect(UpdateSkillInputSchema.safeParse(patch).success).toBe(false);
  });
});

describe('agent contracts', () => {
  it('defaults legacy skills and deduplicates equipped IDs without reordering them', () => {
    expect(AgentSchema.parse(agent).skillIds).toEqual([]);
    const skillIds = ['b', 'a', 'b'];
    const input = { displayName: '助手', adapterType: 'codex_cli', workspacePath: '/repo', skillIds };
    expect(CreateAgentInputSchema.parse(input).skillIds).toEqual(['b', 'a']);
    expect(UpdateAgentInputSchema.parse({ skillIds })).toEqual({ skillIds: ['b', 'a'] });
    expect(UpdateAgentInputSchema.safeParse({ skillIds: [''] }).success).toBe(false);
  });

  it('accepts six local providers and infers legacy bindings from adapter and executable name', () => {
    expect(ProviderIdSchema.options).toEqual(['claude_code', 'codex', 'antigravity', 'kimi_code', 'codebuddy', 'pi']);
    expect(inferProviderId({ adapterType: 'codex_cli' })).toBe('codex');
    expect(inferProviderId({ adapterType: 'claude_code' })).toBe('claude_code');
    expect(inferProviderId({ adapterType: 'pi_rpc' })).toBe('pi');
    const acp = (command: string) => inferProviderId({ adapterType: 'acp', adapterConfig: { command } });
    expect(acp('C:\\Tools\\AGY.EXE')).toBe('antigravity');
    expect(acp('/home/user/bin/kimi')).toBe('kimi_code');
    expect(acp('codebuddy.cmd')).toBe('codebuddy');
    expect(acp('other-kimi')).toBeUndefined();
    expect(inferProviderId({ adapterType: 'acp', adapterConfig: { providerId: 'kimi_code', command: 'agy' } }))
      .toBe('kimi_code');
  });

  it('permits exactly the manifest-backed ACP bindings to omit a command', () => {
    const input = { displayName: '助手', adapterType: 'acp', workspacePath: '/home/user/proj' };
    for (const providerId of ProviderIdSchema.options) {
      const ok = ['antigravity', 'kimi_code', 'codebuddy'].includes(providerId);
      const adapterConfig = { providerId, wslDistro: 'Ubuntu-24.04' };
      expect(CreateAgentInputSchema.safeParse({ ...input, adapterConfig }).success).toBe(ok);
      expect(AgentSchema.safeParse({ ...agent, ...input, adapterConfig }).success).toBe(ok);
    }
  });

  it('keeps WSL bindings public and rejects unsafe distro names before launch', () => {
    const input = { displayName: '助手', adapterType: 'pi_rpc', workspacePath: '/home/user/proj' };
    const adapterConfig = { providerId: 'pi', wslDistro: ' Ubuntu-24.04 ' };
    const normalized = { providerId: 'pi', wslDistro: 'Ubuntu-24.04' };
    expect(CreateAgentInputSchema.parse({ ...input, adapterConfig }).adapterConfig).toEqual(normalized);
    expect(AgentSchema.parse({ ...agent, ...input, adapterConfig }).adapterConfig).toEqual(normalized);
    for (const wslDistro of ['', ' ', '-d', '..', 'a..b', 'a/b', 'a\\b', 'a\0', '\tUbuntu', 'a\n', 'x\x7f', 'a'.repeat(121)]) {
      expect(UpdateAgentInputSchema.safeParse({ adapterConfig: { wslDistro } }).success).toBe(false);
    }
  });

  it('validates discovery results and provider-scoped live model catalogs', () => {
    const binding = { adapterType: 'pi_rpc', providerId: 'pi', wslDistro: 'Ubuntu' };
    const provider = { ...binding, key: 'wsl:Ubuntu:pi', name: 'Pi · WSL Ubuntu', avatar: 'π', description: '',
      runtimeEnv: 'wsl', status: 'ready', summary: '已就绪', modelCount: 42, supportsWorktree: true,
      supportsSessionImport: false, supportsReasoningEffort: true, supportsServiceTier: false };
    expect(DetectedProviderSchema.parse(provider)).toEqual(provider);
    expect(DetectedProviderSchema.safeParse({ ...provider, modelCount: -1 }).success).toBe(false);
    const catalog = { ...binding, source: 'live_probe', models: [{ id: 'p/m', name: 'M' }] };
    expect(ModelCatalogSchema.parse(catalog)).toEqual(catalog);
  });

  it('normalizes model IDs and keeps valid effort and tier overrides public', () => {
    const input = { displayName: '助手', adapterType: 'codex_cli', workspacePath: 'E:/项目' };
    const adapterConfig = { model: '  provider/model:8b ', reasoningEffort: 'ultra', serviceTier: 'fast' };
    const normalized = { ...adapterConfig, model: 'provider/model:8b' };
    expect(CreateAgentInputSchema.parse({ ...input, adapterConfig }).adapterConfig).toEqual(normalized);
    expect(AgentSchema.parse({ ...agent, ...input, adapterConfig }).adapterConfig).toEqual(normalized);
    for (const invalid of [
      { model: ' -config' }, { model: 'a\nb' }, { model: 'a\rb' }, { model: 'a\0b' },
      { model: ' ' }, { model: 'x'.repeat(201) }, { reasoningEffort: 'fast' }, { serviceTier: 'high' },
    ]) {
      expect(CreateAgentInputSchema.safeParse({ ...input, adapterConfig: invalid }).success).toBe(false);
      expect(UpdateAgentInputSchema.safeParse({ adapterConfig: invalid }).success).toBe(false);
      expect(AgentSchema.safeParse({ ...agent, adapterConfig: invalid }).success).toBe(false);
    }
  });

  it.each([null, ''])('only permits model override removal via patch with %j', clear => {
    for (const key of ['model', 'reasoningEffort', 'serviceTier']) {
      const patch = { adapterConfig: { [key]: clear } };
      expect(UpdateAgentInputSchema.parse(patch)).toEqual(patch);
      expect(CreateAgentInputSchema.safeParse({ ...patch, displayName: 'Bot', adapterType: 'codex_cli', workspacePath: '/repo' }).success).toBe(false);
      expect(AgentSchema.safeParse({ ...agent, ...patch }).success).toBe(false);
    }
  });

  it('validates model capabilities and CLI defaults', () => {
    const catalog = { adapterType: 'codex_cli', defaultModel: 'm', defaultEffort: 'persistent',
      defaultServiceTier: 'default', source: 'local_cache', models: [{ id: 'm', name: 'M', supportsFast: true,
        efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] }] };
    expect(ModelCatalogSchema.parse(catalog)).toEqual(catalog);
    expect(ModelCatalogSchema.safeParse({ ...catalog, defaultEffort: 'unknown' }).success).toBe(false);
  });

  it('restricts creation to workspace adapters and rejects obsolete config on edits', () => {
    expect(AdapterTypeSchema.options).toEqual(['claude_code', 'codex_cli', 'acp', 'pi_rpc']);
    const input = { displayName: '助手', adapterType: 'codex_cli', workspacePath: '/repo' };
    for (const key of ['baseUrl', 'apiKey', 'webhookUrl', 'webhookSecret', 'ptyIdleMs', 'hasApiKey', 'hasWebhookSecret']) {
      const adapterConfig = { [key]: key === 'ptyIdleMs' ? 500 : 'https://example.com' };
      expect(CreateAgentInputSchema.safeParse({ ...input, adapterConfig }).success).toBe(false);
      expect(UpdateAgentInputSchema.safeParse({ adapterConfig }).success).toBe(false);
      expect(AgentSchema.parse({ ...agent, adapterConfig }).adapterConfig).toEqual({});
    }
    expect(RunTriggerTypeSchema.safeParse('external_inbox').success).toBe(false);
    expect(ModelCatalogSchema.safeParse({ adapterType: 'codex_cli', source: 'remote', models: [] }).success).toBe(false);
  });

  it('requires a workspace and command for acp and supports isolated sessions', () => {
    const adapterType = 'acp';
    const input = { displayName: '开发助手', adapterType, workspacePath: 'E:/项目', worktreeEnabled: true };
    const adapterConfig = { command: 'node', args: ['entry.js', 'with spaces'] };
    const valid = { ...input, adapterConfig };
    expect(CreateAgentInputSchema.parse(valid)).toEqual({ ...valid, category: 'general' });
    expect(UpdateAgentInputSchema.parse({ adapterType, adapterConfig: { args: [] } }))
      .toEqual({ adapterType, adapterConfig: { args: [] } });
    expect(AgentSchema.parse({ ...agent, ...valid, sessionRef: 'live' }).adapterConfig).toEqual(adapterConfig);
    expect(CreateAgentInputSchema.safeParse({ ...valid, sessionRef: 'import' }).success).toBe(false);
    expect(CreateAgentInputSchema.safeParse(input).success).toBe(false);
    for (const workspacePath of [null, undefined, ' ']) {
      expect(CreateAgentInputSchema.safeParse({ ...valid, workspacePath }).success).toBe(false);
      expect(AgentSchema.safeParse({ ...agent, ...valid, workspacePath }).success).toBe(false);
    }
    for (const command of [undefined, '', '   ', 'a\nb', 'a\r', '\0cmd', 'x'.repeat(301)]) {
      const invalid = { ...input, adapterConfig: { command } };
      expect(CreateAgentInputSchema.safeParse(invalid).success).toBe(false);
      expect(UpdateAgentInputSchema.safeParse(invalid).success).toBe(false);
      expect(AgentSchema.safeParse({ ...agent, ...invalid }).success).toBe(false);
    }
  });

  it('bounds legacy ACP command arguments on input and output', () => {
    const input = { displayName: '助手', adapterType: 'acp', workspacePath: 'E:/项目' };
    const max = { command: '  node  ', args: Array(50).fill('x'.repeat(1000)) };
    expect(CreateAgentInputSchema.parse({ ...input, adapterConfig: max }).adapterConfig?.command).toBe('node');
    for (const bad of [
      { args: ['a\nb'] }, { args: ['a\rb'] }, { args: ['\0'] }, { args: ['x'.repeat(1001)] },
      { args: Array(51).fill('x') },
    ]) {
      const invalid = { ...input, adapterConfig: { command: 'node', ...bad } };
      expect(CreateAgentInputSchema.safeParse(invalid).success).toBe(false);
      expect(AgentSchema.safeParse({ ...agent, ...invalid }).success).toBe(false);
    }
  });

  it.each(['codex_cli', 'claude_code', 'pi_rpc'])('requires a working directory for %s', (adapterType) => {
    const input = { displayName: '开发助手', adapterType };
    for (const workspacePath of [undefined, null, '', '  ']) {
      expect(CreateAgentInputSchema.safeParse({ ...input, workspacePath }).success).toBe(false);
    }
    expect(CreateAgentInputSchema.parse({ ...input, workspacePath: 'E:\\项目' }).workspacePath)
      .toBe('E:\\项目');
  });

  it('does not reset omitted fields on patch', () => {
    expect(UpdateAgentInputSchema.parse({ bio: '简介' })).toEqual({ bio: '简介' });
    expect(UpdateAgentInputSchema.safeParse({ adapterType: 'codex_cli', workspacePath: null }).success)
      .toBe(false);
  });

  it('does not let clients set managed state, unsupported values, or invalid handles', () => {
    const input = { displayName: '助手', adapterType: 'codex_cli', workspacePath: '/repo' };
    for (const patch of [
      { runtimeStatus: 'running' }, { externalTokenHash: 'hack' }, { adapterType: 'auto' },
      { handle: 'foo bar' }, { displayName: '  ' }, { permissionMode: 'allow_all' },
      { adapterConfig: { webhookUrl: 'javascript:void(0)' } },
    ]) {
      expect(CreateAgentInputSchema.safeParse({ ...input, ...patch }).success).toBe(false);
      expect(UpdateAgentInputSchema.safeParse(patch).success).toBe(false);
    }
    expect(LifecycleStatusSchema.safeParse('paused').success).toBe(false);
  });
});

describe('isolated CLI worktrees', () => {
  const cli = { displayName: '开发助手', adapterType: 'codex_cli', workspacePath: 'E:/项目', worktreeEnabled: true };

  it('normalizes optional Git branches and rejects invalid names on create and update', () => {
    for (const worktreeBranch of ['  z/task-2  ', 'feature/新功能', 'a'.repeat(120), null]) {
      const input = { ...cli, worktreeBranch };
      expect(CreateAgentInputSchema.parse(input).worktreeBranch).toBe(worktreeBranch?.trim() ?? null);
      expect(UpdateAgentInputSchema.parse({ worktreeBranch }).worktreeBranch).toBe(worktreeBranch?.trim() ?? null);
    }
    for (const worktreeBranch of [
      '', '   ', 'a'.repeat(121), '-option', 'a/', 'a.', 'a.lock', 'a..b', 'a@{0}', 'a b', 'a\tb',
      'a\x00b', 'a\x7fb', 'a~', 'a^', 'a:', 'a?', 'a*', 'a[', 'a\\b', '/a', '.a', 'a//b', 'a.lock/b',
    ]) {
      expect(CreateAgentInputSchema.safeParse({ ...cli, worktreeBranch }).success).toBe(false);
      expect(UpdateAgentInputSchema.safeParse({ worktreeBranch }).success).toBe(false);
    }
  });

  it('only enables isolation for local CLI agents starting without an imported session', () => {
    for (const adapterType of ['openai_compat', 'external', 'pty']) {
      expect(CreateAgentInputSchema.safeParse({ ...cli, adapterType }).success).toBe(false);
      expect(UpdateAgentInputSchema.safeParse({ adapterType, worktreeEnabled: true }).success).toBe(false);
      expect(AgentSchema.safeParse({ ...agent, adapterType, worktreeEnabled: true }).success).toBe(false);
    }
    expect(CreateAgentInputSchema.safeParse({ ...cli, sessionRef: 'import' }).success).toBe(false);
    expect(CreateAgentInputSchema.parse({ ...cli, adapterType: 'claude_code', sessionRef: null }).worktreeEnabled).toBe(true);
    expect(UpdateAgentInputSchema.parse({ worktreeEnabled: true })).toEqual({ worktreeEnabled: true });
    for (const key of ['worktreePath', 'worktreeBaseRef']) {
      expect(CreateAgentInputSchema.safeParse({ ...cli, [key]: 'injected' }).success).toBe(false);
      expect(UpdateAgentInputSchema.safeParse({ [key]: null }).success).toBe(false);
    }
  });

  it('requires explicit cleanup flags and a complete status', () => {
    expect(WorktreeCleanupInputSchema.parse({})).toEqual({ force: false, deleteBranch: false });
    expect(WorktreeCleanupInputSchema.safeParse({ path: 'other' }).success).toBe(false);
    const status = { enabled: false, repoPath: null, worktreePath: null, executionPath: null, branch: null,
      baseRef: null, exists: false, dirtyFilesCount: 0, aheadCount: 0, merged: false, diffStat: '', diff: '' };
    expect(WorktreeStatusSchema.parse(status)).toEqual(status);
    expect(WorktreeStatusSchema.safeParse({ ...status, aheadCount: -1 }).success).toBe(false);
  });
});

describe('feed data', () => {
  it('supports file-only messages and rejects empty content or injected author identity', () => {
    for (const schema of [CreatePostInputSchema, CreateCommentInputSchema, CreateDirectMessageInputSchema]) {
      expect(schema.safeParse({ body: '\n', attachmentIds: [] }).success).toBe(false);
      expect(schema.safeParse({ body: '', attachmentIds: ['file'] }).success).toBe(true);
      expect(schema.safeParse({ body: 'hello', authorAgentId: 'other' }).success).toBe(false);
      expect(schema.safeParse({ body: 'hello', attachmentIds: [''] }).success).toBe(false);
    }
    expect(CreateCommentInputSchema.parse({ body: 'ok', parentCommentId: 'c' }).parentCommentId)
      .toBe('c');
  });

  it('preserves structured and string evidence, including tool details', () => {
    const evidence = {
      links: [{ title: 'PR', url: 'https://example.org' }, 'https://example.net'],
      filesChanged: ['需求.md', { path: 'notes.md', additions: 3 }],
      artifacts: [{ name: 'demo.zip', path: 'build/demo.zip' }],
      logs: ['done'], toolCalls: [{ name: 'build', args: ['--prod'] }], gitDiff: '+1', error: '',
    };
    expect(EvidenceBundleSchema.parse(evidence)).toEqual(evidence);
    expect(EvidenceBundleSchema.safeParse({ links: [42] }).success).toBe(false);
    expect(FeedTabSchema.safeParse('memo').success).toBe(false);
  });

  it('accepts only genuine decision fields and supports skipped runs', () => {
    expect(ApprovalDecisionInputSchema.parse({})).toEqual({});
    expect(ApprovalDecisionInputSchema.safeParse({ status: 'approved' }).success).toBe(false);
    expect(RunStatusSchema.parse('skipped_no_update')).toBe('skipped_no_update');
  });
});

describe('direct messages', () => {
  const turn = {
    isBookmarked: false, id: 't', agentId: 'a', segmentIndex: 1, role: 'user', content: '私聊', meta: {}, runId: 'r', createdAt: now,
    attachments: [{ id: 'f', ownerType: 'turn', ownerId: 't', originalName: 'file.txt', storedRelPath: 'file.txt',
      localSourcePath: null, mimeType: 'text/plain', sizeBytes: 1, isImage: false, createdAt: now, url: '/files/f' }],
  };
  const run = {
    id: 'r', agentId: 'a', triggerType: 'direct_message', postId: null, triggerCommentId: null, promptText: '私聊',
    status: 'queued', currentStep: '', logTail: '', errorMessage: null, permissionOverride: null, startedAt: null,
    finishedAt: null, createdAt: now,
  };

  it('limits input to text and uploads and returns a turn with its run', () => {
    expect(CreateDirectMessageInputSchema.safeParse({ body: 'hello', evidence: {} }).success).toBe(false);
    expect(SendDirectMessageResultSchema.parse({ turn, run })).toEqual({ turn, run });
    expect(SendDirectMessageResultSchema.safeParse({ turn, run: null }).success).toBe(false);
  });

  it('accepts turn events, nullable last turns and private approvals without exposing agent secrets', () => {
    expect(SseEventSchema.parse({ type: 'turn.created', data: turn }).data).toEqual(turn);
    const summary = { agent, lastTurn: null, activeRuns: [run], pendingApprovals: 0, unreadOrPending: true };
    expect(ChatSummarySchema.parse(summary)).toEqual({ ...summary, agent: AgentSchema.parse(agent) });
    expect(ChatSummarySchema.parse({ ...summary, unreadRunId: 'done' }).unreadRunId).toBe('done');
    const receipt = { type: 'chat.unread', data: { agentId: 'a', runId: 'done', unread: true } };
    expect(SseEventSchema.parse(receipt)).toEqual(receipt);
    expect(SseEventSchema.safeParse({ ...receipt, data: { ...receipt.data, runId: '' } }).success).toBe(false);
    expect(ChatSummarySchema.safeParse({ ...summary, pendingApprovals: -1 }).success).toBe(false);
    const approval = { id: 'q', agentId: 'a', postId: null, commentId: null, runId: 'r', title: '写入',
      planSummary: '新增文件', proposedActions: [], status: 'pending', decisionNote: null, createdAt: now, decidedAt: null };
    const detail = { agent, turns: [turn], activeRuns: [run], approvals: [approval] };
    expect(ChatDetailSchema.parse(detail)).toEqual({ ...detail, agent: AgentSchema.parse(agent) });
  });
});

describe('public events', () => {
  const autonomous = {
    paused: false, dailyPostLimit: 5, minPostIntervalMinutes: 180,
    searchProvider: 'none', searchBaseUrl: '', hasSearchApiKey: false,
  };

  it('keeps legacy profiles valid and validates optional profile fields in settings events', () => {
    const legacy = { displayName: '我', avatar: '🌱' };
    expect(HumanProfileSchema.parse(legacy)).toEqual(legacy);
    const humanProfile = { ...legacy, handle: '  garden ', bio: '第一行\n第二行', location: ' 上海  ' };
    const data = { humanProfile, lanEnabled: false, serverPort: 4310 };
    expect(SseEventSchema.parse({ type: 'settings.updated', data }).data)
      .toEqual({ ...data, autonomous, humanProfile: { ...humanProfile, handle: 'garden', location: '上海' } });
    for (const bad of [{ handle: 'a'.repeat(41) }, { bio: 'a'.repeat(301) }, { location: 'a'.repeat(61) }]) {
      expect(HumanProfileSchema.safeParse({ ...legacy, ...bad }).success).toBe(false);
    }
  });

  it('matches the payload to its event name and strips nested author secrets', () => {
    const post = {
      id: 'p', body: '进度', category: 'work', source: 'progress_report',
      authorType: 'agent', authorAgentId: 'a', authorAgent: { ...agent, adapterConfig: { ...config, apiKey: 'old' }, externalTokenHash: 'old' },
      evidence: {}, needsAttention: true,
      isBookmarked: false, isArchived: false, mentionedAgentIds: [], attachments: [], approvalRequests: [],
      activeRuns: [], comments: [], createdAt: now, updatedAt: now,
    };
    const event = SseEventSchema.parse({ type: 'post.created', data: post });
    expect(event.data).not.toHaveProperty('authorAgent.adapterConfig.apiKey');
    expect(event.data).not.toHaveProperty('authorAgent.externalTokenHash');
    expect(SseEventSchema.safeParse({ type: 'run.status', data: post }).success).toBe(false);
    expect(SseEventSchema.safeParse({ type: 'post.deleted', data: post }).success).toBe(false);
    expect(SseEventSchema.safeParse({ type: 'attention.count', data: { count: 0 } }).success).toBe(true);
    expect(SseEventSchema.safeParse({ type: 'attention.count', data: { count: -1 } }).success).toBe(false);
  });

  it('keeps a leading zero in a local PIN and strips internal settings', () => {
    const settings = {
      humanProfile: { avatar: '🌿', displayName: '我' }, lanEnabled: true, serverPort: 4310,
      lanPinPlain: '012345',
    };
    expect(AppSettingsPublicSchema.parse({ ...settings, sessionSecret: 'hidden' })).toEqual({ ...settings, autonomous });
    expect(AppSettingsPublicSchema.safeParse({ ...settings, lanPinPlain: '12345' }).success).toBe(false);
  });

  it('excludes local pairing credentials from broadcasts to other devices', () => {
    const data = {
      humanProfile: { avatar: '🌿', displayName: '我' }, lanEnabled: true, serverPort: 4310,
      lanPinPlain: '123456', lanPairToken: 'private', autonomous: { ...autonomous, searchApiKey: 'secret' },
    };
    const broadcast = SseEventSchema.parse({ type: 'settings.updated', data });
    expect(broadcast.data).toEqual({
      autonomous,
      humanProfile: { avatar: '🌿', displayName: '我' }, lanEnabled: true, serverPort: 4310,
    });
  });
});

describe('autonomous activity', () => {
  it('uses the same ordered permissions for work and autonomous runs', () => {
    expect(PermissionModeSchema.options).toEqual(['safe_approval', 'trust_workspace', 'full_access']);
    expect(PermissionModeSchema.options.map(permissionRank)).toEqual([0, 1, 2]);
    expect(defaultAutonomousAgentConfig().permissionMode).toBe('full_access');
    for (const permissionMode of PermissionModeSchema.options) {
      const patch = { permissionMode, autonomous: { permissionMode } };
      expect(UpdateAgentInputSchema.parse(patch)).toEqual(patch);
    }
    expect(UpdateAgentInputSchema.safeParse({ autonomous: { permissionMode: 'allow_all' } }).success).toBe(false);
  });

  it('defaults legacy agents but keeps patches partial and deduplicates trimmed inputs', () => {
    expect(AgentSchema.parse(agent).autonomous).toEqual({
      enabled: false, permissionMode: 'full_access', persona: '', interests: [], sources: [], language: 'both', allowWeb: true,
      activeStart: '08:00', activeEnd: '23:30', frequencyPreset: 'normal',
      maxWakeupsPerDay: 4, maxPostsPerDay: 2, minPostIntervalMinutes: null,
    });
    const autonomous = { interests: [' 科技 ', '生活', '科技'], sources: [' https://example.org ', 'https://example.org'] };
    expect(UpdateAgentInputSchema.parse({ autonomous })).toEqual({
      autonomous: { interests: ['科技', '生活'], sources: ['https://example.org'] },
    });
    expect(UpdateAgentInputSchema.parse({ autonomous: { maxPostsPerDay: 8 } }))
      .toEqual({ autonomous: { maxPostsPerDay: 8 } });
  });

  it('rejects invalid sources, schedules, unknown fields and contradictory quotas', () => {
    for (const autonomous of [
      { persona: 'a\0b' }, { interests: ['  '] }, { activeStart: '24:00' }, { activeEnd: '7:00' },
      { sources: ['file:///tmp/local'] }, { sources: ['https://example.org/\ntest'] }, { sources: ['\thttps://example.org'] },
      { maxPostsPerDay: 3, maxWakeupsPerDay: 2 }, { maxWakeupsPerDay: 25 }, { minPostIntervalMinutes: 1441 },
      { nextWakeupAt: now },
    ]) expect(UpdateAgentInputSchema.safeParse({ autonomous }).success).toBe(false);
  });

  it('accepts autonomous status events with a run and validates their counters and dates', () => {
    const lastRun = {
      id: 'r', agentId: 'a', trigger: 'manual', localDay: '2026-02-03', mode: 'silent', status: 'silent',
      postId: null, sourceUrl: null, sourceTitle: null, topicSummary: null, modelCalls: 1, webFetches: 0,
      errorMessage: null, startedAt: now, finishedAt: now,
    };
    const data = {
      agentId: 'a', enabled: true, paused: false, nextWakeupAt: null, running: false, todayWakeups: 1,
      maxWakeupsPerDay: 4, todayPosts: 0, maxPostsPerDay: 2, globalTodayPosts: 0, globalDailyPostLimit: 5, lastRun,
    };
    expect(SseEventSchema.parse({ type: 'autonomous.status', data }).data).toEqual(data);
    for (const patch of [{ webFetches: -1 }, { localDay: now }, { status: 'queued' }]) {
      expect(SseEventSchema.safeParse({ type: 'autonomous.status', data: { ...data, lastRun: { ...lastRun, ...patch } } }).success)
        .toBe(false);
    }
  });
});
