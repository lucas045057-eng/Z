import { z } from 'zod';
import { AgentCategorySchema, AgentSchema, PermissionModeSchema } from './agents.js';

const id = z.string().min(1);
const timestamp = z.iso.datetime({ offset: true });
const metadata = z.record(z.string(), z.unknown());

export const FeedTabSchema = z.enum(['all', 'agents']);
export const PostCategorySchema = z.enum([...AgentCategorySchema.options, 'memo']);
export type FeedTab = z.infer<typeof FeedTabSchema>;
export type PostCategory = z.infer<typeof PostCategorySchema>;

export const EvidenceEntrySchema = z.union([
  z.string(),
  z.looseObject({
    name: z.string().optional(),
    path: z.string().optional(),
    title: z.string().optional(),
    url: z.string().optional(),
  }),
]);
export type EvidenceEntry = z.infer<typeof EvidenceEntrySchema>;

const entries = z.array(EvidenceEntrySchema);
export const EvidenceBundleSchema = z.strictObject({
  links: entries.optional(),
  filesChanged: entries.optional(),
  gitDiff: z.string().optional(),
  artifacts: entries.optional(),
  logs: z.union([z.string(), entries]).optional(),
  toolCalls: entries.optional(),
  error: z.string().optional(),
});
export type EvidenceBundle = z.infer<typeof EvidenceBundleSchema>;

const messageFields = {
  body: z.string(),
  attachmentIds: z.array(id).optional(),
  evidence: EvidenceBundleSchema.optional(),
};
function hasContent(input: { body: string; attachmentIds?: string[] }): boolean {
  return Boolean(input.body.trim() || input.attachmentIds?.length);
}
const contentIssue = { path: ['body'], message: '请填写正文或添加附件' };

export const CreatePostInputSchema = z.strictObject({
  ...messageFields,
  category: PostCategorySchema.optional(),
  needsAttention: z.boolean().optional(),
}).refine(hasContent, contentIssue);
export type CreatePostInput = z.infer<typeof CreatePostInputSchema>;

export const CreateCommentInputSchema = z.strictObject({
  ...messageFields,
  parentCommentId: id.nullable().optional(),
}).refine(hasContent, contentIssue);
export type CreateCommentInput = z.infer<typeof CreateCommentInputSchema>;

export const CreateDirectMessageInputSchema = z.strictObject({
  body: z.string(),
  attachmentIds: z.array(id).optional(),
}).refine(hasContent, contentIssue);
export type CreateDirectMessageInput = z.infer<typeof CreateDirectMessageInputSchema>;

export const AttachmentSchema = z.object({
  id,
  ownerType: z.enum(['post', 'comment', 'agent_avatar', 'turn']),
  ownerId: id.nullable(),
  originalName: z.string(),
  storedRelPath: z.string().min(1),
  localSourcePath: z.string().nullable(),
  mimeType: z.string().min(1),
  sizeBytes: z.int().nonnegative(),
  isImage: z.boolean(),
  createdAt: timestamp,
  url: z.string().min(1),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

export const ApprovalRequestSchema = z.object({
  id,
  unreadKey: z.string().min(1).optional(),
  agentId: id,
  postId: id.nullable(),
  commentId: id.nullable(),
  runId: id.nullable(),
  title: z.string(),
  planSummary: z.string(),
  proposedActions: z.array(z.string()),
  status: z.enum(['pending', 'approved', 'rejected']),
  decisionNote: z.string().nullable(),
  createdAt: timestamp,
  decidedAt: timestamp.nullable(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ApprovalDecisionInputSchema = z.strictObject({ decisionNote: z.string().optional() });

export const RunTriggerTypeSchema = z.enum([
  'comment', 'human_post_mention', 'cron', 'cron_catch_up', 'progress_report',
  'approval_followup', 'direct_message',
]);
export const RunStatusSchema = z.enum([
  'queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled', 'skipped_no_update',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const AgentRunSchema = z.object({
  id,
  agentId: id,
  triggerType: RunTriggerTypeSchema,
  postId: id.nullable(),
  triggerCommentId: id.nullable(),
  promptText: z.string(),
  status: RunStatusSchema,
  currentStep: z.string(),
  logTail: z.string(),
  errorMessage: z.string().nullable(),
  permissionOverride: PermissionModeSchema.nullable(),
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
  createdAt: timestamp,
});
export type AgentRun = z.infer<typeof AgentRunSchema>;

// Adapters may use a whole command line or a file path as the step title.
const stepPatterns: [string, RegExp][] = [
  ['重试中', /^(retry(ing)?\b|重试)|rate.limit|限流/i],
  ['检索信息', /web.?search|web.?fetch|\b(search|grep|rg|glob|find)\b|检索|搜索|查询/i],
  ['读取文件', /\b(read|cat|ls|get-content|get-childitem)\b|读取|查看/i],
  ['编辑文件', /file_change|apply_patch|\b(write|edit|multiedit)\b|编辑|写入/i],
  ['检查结果', /\b(vitest|jest|pytest|test|typecheck|tsc|lint)\b|测试|校验|核对/i],
  ['规划步骤', /\b(plan|todowrite|todo)\b|规划|计划/i],
  ['分析任务', /reasoning|thinking|思考|分析/i],
  ['执行命令', /bash|powershell|pwsh|command_execution|命令/i],
];

export function workStepLabel(value: string): string {
  if (!value.trim()) return '';
  return stepPatterns.find(([name, pattern]) => name === value || pattern.test(value))?.[0] ?? '调用工具';
}

export const WorkRunSchema = AgentRunSchema.pick({
  id: true, agentId: true, status: true, triggerType: true, postId: true,
  startedAt: true, createdAt: true, finishedAt: true,
}).extend({ currentStep: z.string().transform(workStepLabel) });
export type WorkRun = z.infer<typeof WorkRunSchema>;

const message = {
  unreadKey: z.string().min(1).optional(),
  isBookmarked: z.boolean(),
  id,
  authorType: z.enum(['human', 'agent']),
  authorAgentId: id.nullable(),
  authorAgent: AgentSchema.nullable(),
  body: z.string(),
  evidence: EvidenceBundleSchema,
  mentionedAgentIds: z.array(id),
  attachments: z.array(AttachmentSchema),
  approvalRequests: z.array(ApprovalRequestSchema),
  createdAt: timestamp,
};
export const CommentSchema = z.object({
  isHidden: z.boolean(),
  ...message,
  postId: id,
  parentCommentId: id.nullable(),
  runId: id.nullable(),
});
export type Comment = z.infer<typeof CommentSchema>;

export const PostSchema = z.object({
  ...message,
  category: PostCategorySchema,
  source: z.enum(['human', 'cron', 'progress_report', 'mcp', 'external', 'system', 'autonomous']),
  needsAttention: z.boolean(),
  isArchived: z.boolean(),
  updatedAt: timestamp,
  comments: z.array(CommentSchema),
  activeRuns: z.array(AgentRunSchema),
});
export type Post = z.infer<typeof PostSchema>;

export const ConversationTurnSchema = z.object({
  isBookmarked: z.boolean(),
  id,
  agentId: id,
  segmentIndex: z.int().positive(),
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.string(),
  attachments: z.array(AttachmentSchema),
  meta: metadata,
  runId: id.nullable(),
  createdAt: timestamp,
});
export type ConversationTurn = z.infer<typeof ConversationTurnSchema>;
