import { z } from 'zod';
import { PermissionModeSchema } from './permissions.js';

export * from './permissions.js';

export const AutonomousLanguageSchema = z.enum(['both', 'zh', 'en']);
export const AutonomousFrequencyPresetSchema = z.enum(['light', 'normal', 'active', 'custom']);
export const AutonomousSearchProviderSchema = z.enum(['none', 'tavily', 'brave', 'searxng']);
export const AutonomousRunTriggerSchema = z.enum(['scheduled', 'manual']);
export const AutonomousRunModeSchema = z.enum(['explore', 'thought', 'silent']);
export const AutonomousRunStatusSchema = z.enum(['running', 'published', 'silent', 'preempted', 'skipped', 'failed']);
export type AutonomousLanguage = z.infer<typeof AutonomousLanguageSchema>;
export type AutonomousFrequencyPreset = z.infer<typeof AutonomousFrequencyPresetSchema>;
export type AutonomousSearchProvider = z.infer<typeof AutonomousSearchProviderSchema>;
export type AutonomousRunTrigger = z.infer<typeof AutonomousRunTriggerSchema>;
export type AutonomousRunMode = z.infer<typeof AutonomousRunModeSchema>;
export type AutonomousRunStatus = z.infer<typeof AutonomousRunStatusSchema>;

export const AUTONOMOUS_FREQUENCY_PRESETS = {
  light: { maxWakeupsPerDay: 2, maxPostsPerDay: 1 },
  normal: { maxWakeupsPerDay: 4, maxPostsPerDay: 2 },
  active: { maxWakeupsPerDay: 6, maxPostsPerDay: 3 },
} as const;

export const LocalTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const PublicHttpUrlSchema = z.string().refine(value => !/\p{Cc}/u.test(value))
  .trim().max(500).pipe(z.url({ protocol: /^https?$/ }));

const minPostIntervalMinutes = z.int().min(0).max(1440);
const agentFields = {
  permissionMode: PermissionModeSchema,
  enabled: z.boolean(),
  persona: z.string().max(500).refine(value => !value.includes('\0'), '不能包含空字符'),
  interests: z.array(z.string().trim().min(1).max(40)).max(12).transform(items => [...new Set(items)]),
  sources: z.array(PublicHttpUrlSchema).max(20).transform(items => [...new Set(items)]),
  language: AutonomousLanguageSchema,
  allowWeb: z.boolean(),
  activeStart: LocalTimeSchema,
  activeEnd: LocalTimeSchema,
  frequencyPreset: AutonomousFrequencyPresetSchema,
  maxWakeupsPerDay: z.int().min(1).max(24),
  maxPostsPerDay: z.int().min(1).max(12),
  minPostIntervalMinutes: minPostIntervalMinutes.nullable(),
};

export const AutonomousAgentConfigBaseSchema = z.strictObject({
  permissionMode: agentFields.permissionMode.default('full_access'),
  enabled: agentFields.enabled.default(false),
  persona: agentFields.persona.default(''),
  interests: agentFields.interests.default([]),
  sources: agentFields.sources.default([]),
  language: agentFields.language.default('both'),
  allowWeb: agentFields.allowWeb.default(true),
  activeStart: agentFields.activeStart.default('08:00'),
  activeEnd: agentFields.activeEnd.default('23:30'),
  frequencyPreset: agentFields.frequencyPreset.default('normal'),
  maxWakeupsPerDay: agentFields.maxWakeupsPerDay.default(AUTONOMOUS_FREQUENCY_PRESETS.normal.maxWakeupsPerDay),
  maxPostsPerDay: agentFields.maxPostsPerDay.default(AUTONOMOUS_FREQUENCY_PRESETS.normal.maxPostsPerDay),
  minPostIntervalMinutes: agentFields.minPostIntervalMinutes.default(null),
});

const quotaIssue = { path: ['maxPostsPerDay'], message: '每日发帖上限不能超过每日唤醒上限' };
export const AutonomousAgentConfigSchema = AutonomousAgentConfigBaseSchema
  .refine(c => c.maxPostsPerDay <= c.maxWakeupsPerDay, quotaIssue);
export type AutonomousAgentConfig = z.infer<typeof AutonomousAgentConfigSchema>;

// Zod applies field defaults even inside partial objects. Patches must preserve omitted keys.
export const AutonomousAgentConfigInputSchema = z.strictObject(agentFields).partial()
  .refine(c => c.maxPostsPerDay === undefined || c.maxWakeupsPerDay === undefined
    || c.maxPostsPerDay <= c.maxWakeupsPerDay, quotaIssue);
export type AutonomousAgentConfigInput = z.infer<typeof AutonomousAgentConfigInputSchema>;

export function defaultAutonomousAgentConfig(): AutonomousAgentConfig {
  return AutonomousAgentConfigSchema.parse({});
}

const dailyPostLimit = z.int().min(0).max(100);
export const AutonomousGlobalSettingsPublicSchema = z.object({
  paused: z.boolean().default(false),
  dailyPostLimit: dailyPostLimit.default(5),
  minPostIntervalMinutes: minPostIntervalMinutes.default(180),
  searchProvider: AutonomousSearchProviderSchema.default('none'),
  searchBaseUrl: z.string().default(''),
  hasSearchApiKey: z.boolean().default(false),
});
export type AutonomousGlobalSettingsPublic = z.infer<typeof AutonomousGlobalSettingsPublicSchema>;

export function defaultAutonomousGlobalSettingsPublic(): AutonomousGlobalSettingsPublic {
  return AutonomousGlobalSettingsPublicSchema.parse({});
}

export const UpdateAutonomousGlobalSettingsInputSchema = z.strictObject({
  paused: z.boolean().optional(),
  dailyPostLimit: dailyPostLimit.optional(),
  minPostIntervalMinutes: minPostIntervalMinutes.optional(),
  searchProvider: AutonomousSearchProviderSchema.optional(),
  searchBaseUrl: z.union([z.literal(''), PublicHttpUrlSchema]).optional(),
  searchApiKey: z.string().trim().max(500).nullable().optional(),
});
export type UpdateAutonomousGlobalSettingsInput = z.infer<typeof UpdateAutonomousGlobalSettingsInputSchema>;

const id = z.string().min(1);
const count = z.int().nonnegative();
const timestamp = z.iso.datetime({ offset: true });
export const AutonomousRunSchema = z.object({
  id, agentId: id, trigger: AutonomousRunTriggerSchema,
  localDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  mode: AutonomousRunModeSchema.nullable(), status: AutonomousRunStatusSchema,
  postId: id.nullable(), sourceUrl: z.string().nullable(), sourceTitle: z.string().nullable(),
  topicSummary: z.string().nullable(), modelCalls: count, webFetches: count, errorMessage: z.string().nullable(),
  startedAt: timestamp, finishedAt: timestamp.nullable(),
});
export type AutonomousRun = z.infer<typeof AutonomousRunSchema>;

export const AutonomousStatusSchema = z.object({
  agentId: id, enabled: z.boolean(), paused: z.boolean(), nextWakeupAt: timestamp.nullable(), running: z.boolean(),
  todayWakeups: count, maxWakeupsPerDay: agentFields.maxWakeupsPerDay,
  todayPosts: count, maxPostsPerDay: agentFields.maxPostsPerDay,
  globalTodayPosts: count, globalDailyPostLimit: dailyPostLimit, lastRun: AutonomousRunSchema.nullable(),
});
export type AutonomousStatus = z.infer<typeof AutonomousStatusSchema>;
