import { z } from 'zod';
import { AdapterTypeSchema, AgentSchema, ProviderIdSchema, ReasoningEffortSchema, ServiceTierSchema } from './agents.js';
import { AutonomousGlobalSettingsPublicSchema, AutonomousStatusSchema, defaultAutonomousGlobalSettingsPublic } from './autonomous.js';
import { SkillSlugSchema } from './text.js';
import {
  AgentRunSchema, ApprovalRequestSchema, AttachmentSchema, CommentSchema,
  ConversationTurnSchema, PostSchema,
} from './activity.js';

export const DetectedProviderSchema = z.object({
  key: z.string().min(1),
  providerId: ProviderIdSchema,
  adapterType: AdapterTypeSchema,
  name: z.string().min(1),
  avatar: z.string().min(1),
  description: z.string(),
  runtimeEnv: z.enum(['native', 'wsl']),
  wslDistro: z.string().optional(),
  status: z.enum(['ready', 'needs_login', 'not_installed']),
  version: z.string().optional(),
  binaryPath: z.string().optional(),
  summary: z.string(),
  modelCount: z.int().nonnegative().optional(),
  installCommand: z.string().optional(),
  loginCommand: z.string().optional(),
  supportsWorktree: z.boolean(),
  supportsSessionImport: z.boolean(),
  supportsReasoningEffort: z.boolean(),
  supportsServiceTier: z.boolean(),
});
export type DetectedProvider = z.infer<typeof DetectedProviderSchema>;

export const ModelOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  efforts: z.array(ReasoningEffortSchema).optional(),
  supportsFast: z.boolean().optional(),
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

export const ModelCatalogSchema = z.object({
  adapterType: AdapterTypeSchema,
  providerId: ProviderIdSchema.optional(),
  wslDistro: z.string().optional(),
  defaultModel: z.string().optional(),
  defaultEffort: ReasoningEffortSchema.optional(),
  defaultServiceTier: ServiceTierSchema.optional(),
  source: z.enum(['local_cache', 'builtin', 'live_probe']),
  models: z.array(ModelOptionSchema),
});
export type ModelCatalog = z.infer<typeof ModelCatalogSchema>;

export const HumanProfileSchema = z.strictObject({
  displayName: z.string().trim().min(1),
  avatar: z.string().trim().min(1),
  handle: z.string().trim().max(40).optional(),
  bio: z.string().max(300).optional(),
  location: z.string().trim().max(60).optional(),
  website: z.string().trim().max(300).pipe(z.union([z.literal(''), z.url({ protocol: /^https?$/ })])).optional(),
});
export type HumanProfile = z.infer<typeof HumanProfileSchema>;

const count = z.int().nonnegative();
const id = z.string().min(1);
const timestamp = z.iso.datetime({ offset: true });
const listName = z.string().trim().min(1).max(40);
const description = z.string().max(200);
export const AgentListSchema = z.object({
  id, name: listName, description, agentIds: z.array(id), isPinned: z.boolean(), pinOrder: count,
  createdAt: timestamp, updatedAt: timestamp,
});
export type AgentList = z.infer<typeof AgentListSchema>;
export const CreateAgentListInputSchema = z.strictObject({
  name: listName, description: description.optional(), isPinned: z.boolean().optional(),
  agentIds: z.array(id).transform(ids => [...new Set(ids)]).optional(),
});
export type CreateAgentListInput = z.infer<typeof CreateAgentListInputSchema>;
export const UpdateAgentListInputSchema = CreateAgentListInputSchema.partial().extend({ pinOrder: count.optional() });
export type UpdateAgentListInput = z.infer<typeof UpdateAgentListInputSchema>;
export const TrendingTagSchema = z.object({ tag: z.string(), count, lastUsedAt: timestamp });

export const SkillSourceModeSchema = z.enum(['inline', 'linked']);
export type SkillSourceMode = z.infer<typeof SkillSourceModeSchema>;
export const SkillSchema = z.object({
  id, slug: SkillSlugSchema, name: z.string().trim().min(1).max(60), description: z.string().max(300),
  sourceMode: SkillSourceModeSchema, sourcePath: z.string().nullable(), content: z.string(),
  agentIds: z.array(id), sourceMissing: z.boolean().optional(), createdAt: timestamp, updatedAt: timestamp,
});
export type Skill = z.infer<typeof SkillSchema>;

const skillFields = z.strictObject({
  name: z.string().trim().min(1, '请填写技能名称').max(60),
  slug: SkillSlugSchema.optional(),
  description: SkillSchema.shape.description,
  sourceMode: SkillSourceModeSchema,
  sourcePath: z.string().trim().min(1).max(1000).nullable().optional(),
  content: z.string().max(200_000),
});

function checkSkillInput(input: Partial<z.infer<typeof skillFields>>, ctx: z.RefinementCtx, partial = false) {
  for (const key of ['name', 'description', 'content'] as const) {
    if (input[key]?.includes('\0')) ctx.addIssue({ code: 'custom', path: [key], message: '不能包含空字符' });
  }
  const { sourceMode, sourcePath, content } = input;
  if (sourceMode === 'linked' && !sourcePath && (!partial || sourcePath !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['sourcePath'], message: '请填写本地技能路径' });
  }
  if (sourceMode === 'inline' && sourcePath != null) {
    ctx.addIssue({ code: 'custom', path: ['sourcePath'], message: '内联技能不能关联本地路径' });
  }
  if (sourceMode === 'inline' && content !== undefined && !content.trim()) {
    ctx.addIssue({ code: 'custom', path: ['content'], message: '请填写技能内容' });
  }
}

export const CreateSkillInputSchema = skillFields.extend({
  description: skillFields.shape.description.default(''),
  sourceMode: SkillSourceModeSchema.default('inline'),
  content: skillFields.shape.content.default(''),
}).superRefine(checkSkillInput);
export type CreateSkillInput = z.input<typeof CreateSkillInputSchema>;
export const UpdateSkillInputSchema = skillFields.partial().superRefine((input, ctx) => checkSkillInput(input, ctx, true));
export type UpdateSkillInput = z.infer<typeof UpdateSkillInputSchema>;

export const InspectSkillPathInputSchema = z.strictObject({ path: z.string().trim().min(1, '请输入本地路径').max(1000) });
export const InspectedSkillSchema = z.object({
  resolvedPath: z.string().min(1), name: z.string(), slug: SkillSlugSchema, description: z.string(),
  content: z.string(), truncated: z.boolean(),
});
export type InspectedSkill = z.infer<typeof InspectedSkillSchema>;

const todoText = z.string().trim().min(1).max(200).refine(value => !value.includes('\0'), '待办内容不能包含空字符');
export const TodoSchema = z.object({ id, text: todoText, done: z.boolean() });
export type Todo = z.infer<typeof TodoSchema>;
export const CreateTodoInputSchema = z.strictObject({ text: todoText });
export const UpdateTodoInputSchema = z.strictObject({ text: todoText.optional(), done: z.boolean().optional() })
  .refine(input => input.text !== undefined || input.done !== undefined, '请选择要修改的待办内容');

export const BookmarkTargetTypeSchema = z.enum(['post', 'comment', 'turn']);
export type BookmarkTargetType = z.infer<typeof BookmarkTargetTypeSchema>;
export const CreateBookmarkInputSchema = z.strictObject({ targetType: BookmarkTargetTypeSchema, targetId: id });
export type CreateBookmarkInput = z.infer<typeof CreateBookmarkInputSchema>;
const bookmark = { id, targetId: id, createdAt: timestamp };
export const BookmarkItemSchema = z.discriminatedUnion('targetType', [
  z.object({ ...bookmark, targetType: z.literal('post'), post: PostSchema }),
  z.object({ ...bookmark, targetType: z.literal('comment'), comment: CommentSchema, postId: id, postBodyExcerpt: z.string() }),
  z.object({ ...bookmark, targetType: z.literal('turn'), turn: ConversationTurnSchema, agent: AgentSchema }),
]);
export type BookmarkItem = z.infer<typeof BookmarkItemSchema>;

export const NotificationTabSchema = z.enum(['all', 'approvals', 'mentions']);
export type NotificationTab = z.infer<typeof NotificationTabSchema>;
const notification = { id, read: z.boolean(), createdAt: timestamp, href: z.string(), agent: AgentSchema.nullable() };
export const NotificationItemSchema = z.discriminatedUnion('kind', [
  z.object({ ...notification, kind: z.literal('approval'), approval: ApprovalRequestSchema }),
  z.object({ ...notification, kind: z.literal('run_failed'), run: AgentRunSchema }),
  z.object({ ...notification, kind: z.literal('post'), postId: id, body: z.string() }),
  z.object({ ...notification, kind: z.literal('comment'), postId: id, commentId: id, body: z.string() }),
]);
export type NotificationItem = z.infer<typeof NotificationItemSchema>;
const notificationCounts = z.object({ unreadCount: count, pendingApprovalCount: count });
export const NotificationsResponseSchema = notificationCounts.extend({ items: z.array(NotificationItemSchema) });
export type NotificationsResponse = z.infer<typeof NotificationsResponseSchema>;
export const MeResponseSchema = z.object({
  profile: HumanProfileSchema,
  counts: z.object({ posts: count, memos: count, replies: count, media: count, activeAgents: count, archivedAgents: count }),
  replies: z.array(z.object({
    comment: CommentSchema,
    postId: z.string().min(1),
    postBodyExcerpt: z.string(),
    postAuthorName: z.string(),
    postAuthorAgentId: z.string().nullable(),
  })),
  media: z.array(z.object({
    attachment: AttachmentSchema,
    postId: z.string().min(1),
    commentId: z.string().nullable(),
    authorName: z.string(),
    createdAt: z.iso.datetime({ offset: true }),
  })),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

export const ChatSummarySchema = z.object({
  agent: AgentSchema,
  lastTurn: ConversationTurnSchema.nullable(),
  activeRuns: z.array(AgentRunSchema),
  pendingApprovals: count,
  unreadRunId: z.string().min(1).optional(),
  unreadOrPending: z.boolean(),
});
export type ChatSummary = z.infer<typeof ChatSummarySchema>;

export const ChatDetailSchema = z.object({
  agent: AgentSchema,
  turns: z.array(ConversationTurnSchema),
  activeRuns: z.array(AgentRunSchema),
  approvals: z.array(ApprovalRequestSchema),
});
export type ChatDetail = z.infer<typeof ChatDetailSchema>;

export const SendDirectMessageResultSchema = z.object({
  turn: ConversationTurnSchema,
  run: AgentRunSchema,
});
export type SendDirectMessageResult = z.infer<typeof SendDirectMessageResultSchema>;

export const AppSettingsPublicSchema = z.object({
  humanProfile: HumanProfileSchema,
  autonomous: AutonomousGlobalSettingsPublicSchema.default(defaultAutonomousGlobalSettingsPublic),
  lanEnabled: z.boolean(),
  serverPort: z.int().min(1).max(65535),
  lanPinPlain: z.string().regex(/^\d{6}$/).optional(),
  lanPairToken: z.string().min(1).optional(),
});
export type AppSettingsPublic = z.infer<typeof AppSettingsPublicSchema>;

export const LanStatusSchema = z.object({
  enabled: z.boolean(),
  url: z.string().nullable(),
  qrDataUrl: z.string().optional(),
});
export type LanStatus = z.infer<typeof LanStatusSchema>;

export const AuthStatusSchema = z.object({
  isLoopback: z.boolean(),
  lanEnabled: z.boolean(),
  authenticated: z.boolean(),
  requiresPin: z.boolean(),
});
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

const SearchResultSchema = z.object({
  entityType: z.enum(['post', 'comment']),
  entityId: z.string().min(1),
  postId: z.string().min(1),
  agentName: z.string(),
  body: z.string(),
  evidenceNames: z.string(),
});
export type SearchResult = z.infer<typeof SearchResultSchema>;

function event<const T extends string, D>(type: T, data: z.ZodType<D>) {
  return z.object({ type: z.literal(type), data });
}

export const SseEventSchema = z.discriminatedUnion('type', [
  event('post.created', PostSchema),
  event('post.updated', PostSchema),
  event('comment.created', CommentSchema),
  event('comment.updated', CommentSchema),
  event('lists.updated', z.array(AgentListSchema)),
  event('skills.updated', z.array(SkillSchema)),
  event('todos.updated', z.array(TodoSchema)),
  event('bookmark.updated', z.object({ ...CreateBookmarkInputSchema.shape, bookmarked: z.boolean() })),
  event('notifications.updated', notificationCounts.extend({ seenIds: z.array(id).optional() })),
  event('turn.created', ConversationTurnSchema),
  event('chat.unread', z.object({ agentId: z.string().min(1), runId: z.string().min(1), unread: z.boolean() })),
  event('agent.created', AgentSchema),
  event('agent.updated', AgentSchema),
  event('agent.status', AgentSchema),
  event('autonomous.status', AutonomousStatusSchema),
  event('run.status', AgentRunSchema),
  event('run.log', z.object({ runId: z.string(), agentId: z.string(), chunk: z.string() })),
  event('approval.created', ApprovalRequestSchema),
  event('approval.updated', ApprovalRequestSchema),
  event('attention.count', z.object({ count: z.int().nonnegative() })),
  // Events are broadcast to LAN clients too. Never put pairing credentials on the stream.
  event('settings.updated', AppSettingsPublicSchema.omit({ lanPinPlain: true, lanPairToken: true })),
]);
export type SseEvent = z.infer<typeof SseEventSchema>;
