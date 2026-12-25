import {
  AdapterTypeSchema, inferProviderId, ModelNameSchema, ProviderIdSchema, providerReasoningEfforts,
  ReasoningEffortSchema, ServiceTierSchema, WslDistroSchema,
  type ModelCatalog, type ModelOption, type ProviderId,
} from '@z/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ProviderRegistry } from './providerRegistry.js';

const codexBuiltins: ModelOption[] = [
  { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', efforts: providerReasoningEfforts.codex, supportsFast: true },
  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', efforts: ['low', 'medium', 'high', 'xhigh'] },
];
const claudeModels: ModelOption[] = [
  { id: 'opus', name: 'Opus', description: '用于复杂推理和长任务' },
  { id: 'sonnet', name: 'Sonnet', description: '兼顾速度与能力，适合日常开发' },
  { id: 'haiku', name: 'Haiku', description: '快速响应，适合轻量任务' },
  { id: 'fable', name: 'Fable', description: '使用 Claude Code 的 Fable 模型别名' },
].map(model => ({ ...model, efforts: providerReasoningEfforts.claude_code }));

function parseJson(text: string): unknown {
  try { return JSON.parse(text); }
  catch { return undefined; }
}

const cacheEntry = z.object({
  visibility: z.literal('list'), slug: ModelNameSchema,
  display_name: z.string().trim().catch(''), description: z.string().optional().catch(undefined),
  supported_reasoning_levels: z.array(z.object({ effort: ReasoningEffortSchema }).optional().catch(undefined)).catch([]),
  service_tiers: z.array(z.object({ id: z.string() }).optional().catch(undefined)).catch([]),
  additional_speed_tiers: z.array(z.unknown()).catch([]),
});

function codexModels(cache: unknown): ModelOption[] | undefined {
  const parsed = z.object({ models: z.array(z.unknown()) }).safeParse(cache);
  if (!parsed.success) return undefined;
  const models: ModelOption[] = [];
  for (const row of parsed.data.models) {
    const entry = cacheEntry.safeParse(row);
    if (!entry.success) continue;
    const model = entry.data;
    models.push({
      id: model.slug, name: model.display_name || model.slug, description: model.description,
      efforts: [...new Set(model.supported_reasoning_levels.flatMap(level => level ? [level.effort] : []))],
      supportsFast: model.service_tiers.some(tier => tier?.id === 'priority') || model.additional_speed_tiers.includes('fast'),
    });
  }
  return models.length ? models : undefined;
}

function codexDefaults(toml: string): Pick<ModelCatalog, 'defaultModel' | 'defaultEffort' | 'defaultServiceTier'> {
  const values: Record<string, string> = {};
  let multiline: string | undefined;
  for (const line of toml.split(/\r?\n/)) {
    if (multiline) {
      if (line.includes(multiline)) multiline = undefined;
      continue;
    }
    const opening = line.match(/^\s*[^#=]+=\s*("""|''')/);
    if (opening) {
      const quote = opening[1]!;
      if (!line.slice(opening[0].length).includes(quote)) multiline = quote;
      continue;
    }
    // After the first table header every assignment belongs to a TOML table.
    if (/^\s*\[/.test(line)) break;
    const match = line.match(/^\s*(model|model_reasoning_effort|service_tier)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
    if (!match) continue;
    const quoted = match[2]!;
    try { values[match[1]!] = quoted.startsWith("'") ? quoted.slice(1, -1) : JSON.parse(quoted); }
    catch {}
  }
  return {
    defaultModel: ModelNameSchema.safeParse(values.model).data,
    defaultEffort: ReasoningEffortSchema.safeParse(values.model_reasoning_effort).data,
    defaultServiceTier: ServiceTierSchema.safeParse(values.service_tier).data,
  };
}

const simpleModels = (ids: string[]) => [...new Set(ids)].map(id => ({ id, name: id }));
type CatalogData = Omit<ModelCatalog, 'adapterType' | 'providerId' | 'wslDistro'>;

function kimiModels(toml: string): CatalogData {
  const ids = new Set<string>();
  let defaultModel: string | undefined;
  // Keep only model identifiers. Provider entries in the same TOML can contain credentials.
  for (const line of toml.split(/\r?\n/)) {
    const table = /^\s*\[models\.(?:"([^"]+)"|'([^']+)'|([\w.-]+))\]\s*(?:#.*)?$/.exec(line);
    const field = /^\s*(default_model|model)\s*=\s*["']([^"']+)["']\s*(?:#.*)?$/.exec(line);
    const id = ModelNameSchema.safeParse(field?.[2] ?? table?.[1] ?? table?.[2] ?? table?.[3]).data;
    if (!id) continue;
    if (field?.[1] === 'default_model') defaultModel = id;
    ids.add(id);
  }
  return {
    defaultModel, source: ids.size ? 'local_cache' : 'builtin',
    models: simpleModels([...ids, 'kimi-for-coding', 'kimi-k2.5']),
  };
}

export async function localModels(provider: ProviderId, read: (path: string) => Promise<string>): Promise<CatalogData> {
  if (provider === 'codex') {
    const [cache, config] = await Promise.all([read('.codex/models_cache.json'), read('.codex/config.toml')]);
    const models = codexModels(parseJson(cache));
    return { ...codexDefaults(config), source: models ? 'local_cache' : 'builtin', models: models ?? codexBuiltins };
  }
  if (provider === 'claude_code') {
    const settings = z.object({ model: ModelNameSchema }).safeParse(parseJson(await read('.claude/settings.json')));
    return { defaultModel: settings.data?.model, source: 'builtin', models: claudeModels };
  }
  if (provider === 'kimi_code') {
    const current = kimiModels(await read('.kimi-code/config.toml'));
    return current.source === 'local_cache' ? current : kimiModels(await read('.kimi/config.toml'));
  }
  return { source: 'builtin', models: provider === 'codebuddy' ? simpleModels(['auto']) : [] };
}

function codeBuddyModels(help: string): ModelOption[] {
  // Retain wrapped option descriptions, stopping before the next option or section.
  const block = help.match(/(?:--model(?=\s|=|$)|supported models?\s*[:：])[^\n]*(?:\n[ \t]+(?!\s*-)[^\n]+)*/i)?.[0];
  if (!block) return [];
  const list = block.match(/currently\s+supported\s*[:：]\s*\(([^()]+)\)/i)?.[1]
    ?? block.match(/(?:supported models?|choices|available models?|supports?)\s*[:：]\s*([^\]()]+)/i)?.[1];
  if (!list) return [];
  return simpleModels(list.split(/[,，|]/).flatMap(part => {
    const id = part.replace(/^[\s["']+|[\s"']+$/g, '');
    return /^[\w][\w./:+-]*$/.test(id) && ModelNameSchema.safeParse(id).success ? [id] : [];
  }));
}

export function parseLiveModels(provider: ProviderId, output: string): ModelOption[] {
  if (provider === 'codebuddy') return codeBuddyModels(output);
  const models = new Map<string, ModelOption>();
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (provider === 'antigravity') {
      const pair = /^(\S+)\t+(.+)$/.exec(line);
      if (!pair || /^id\t+name$/i.test(line)) continue;
      const id = ModelNameSchema.safeParse(pair[1]).data;
      if (id) models.set(id, { id, name: pair[2]!.trim() });
    } else if (provider === 'pi') {
      const [vendor, model, , , thinking, images] = line.split(/\s+/);
      if (!vendor || !model || !/^(yes|no)$/i.test(thinking ?? '') || !/^(yes|no)$/i.test(images ?? '')) continue;
      const id = ModelNameSchema.safeParse(vendor + '/' + model).data;
      if (id) models.set(id, { id, name: id, efforts: thinking?.toLowerCase() === 'yes' ? providerReasoningEfforts.pi : [] });
    }
  }
  return [...models.values()];
}

const catalogQuery = z.object({
  providerId: ProviderIdSchema.optional(), wslDistro: WslDistroSchema.optional(),
  adapterType: AdapterTypeSchema.optional(),
});

export function registerModelRoutes(app: FastifyInstance, providers: ProviderRegistry) {
  app.get('/api/models', async req => {
    const query = catalogQuery.parse(req.query);
    // Older local clients identify Claude Code, Codex or Pi by their adapter.
    const providerId = query.providerId ?? ProviderIdSchema.parse(
      query.adapterType && inferProviderId({ adapterType: query.adapterType }),
    );
    return providers.catalog(providerId, query.wslDistro);
  });
}
