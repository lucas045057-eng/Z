import { useEffect, useState } from 'react';
import { Search, SlidersHorizontal } from 'lucide-react';
import {
  ModelCatalogSchema, ModelNameSchema, providerReasoningEfforts, type AdapterConfig, type Agent, type ModelCatalog,
  type ModelOption, type ProviderId, type PublicAdapterConfig, type ReasoningEffort, type ServiceTier, type UpdateAgentInput,
} from '@z/shared';
import { api } from './api';
import { getModelsCache, getModelsVersion, modelsCacheKey, setModelsCache } from './providerCache';

export type ModelFields = Pick<PublicAdapterConfig, 'model' | 'reasoningEffort' | 'serviceTier'>;

export function modelConfigPatch(agent: Agent, next?: Pick<AdapterConfig,
  'providerId' | 'wslDistro' | 'model' | 'reasoningEffort' | 'serviceTier'>): UpdateAgentInput['adapterConfig'] {
  if (!next) return undefined;
  const current = agent.adapterConfig;
  return {
    providerId: next.providerId,
    wslDistro: next.wslDistro,
    ...(current.model !== next.model && { model: next.model ?? null }),
    ...(current.reasoningEffort !== next.reasoningEffort && { reasoningEffort: next.reasoningEffort ?? null }),
    ...(current.serviceTier !== next.serviceTier && { serviceTier: next.serviceTier ?? null }),
  };
}

export function hasModelChanges(agent: Agent, next: ModelFields): boolean {
  const current = agent.adapterConfig;
  return current.model !== next.model || current.reasoningEffort !== next.reasoningEffort
    || current.serviceTier !== next.serviceTier;
}

export function validateModelField(model?: string): string | undefined {
  if (model === undefined || ModelNameSchema.safeParse(model).success) return undefined;
  return '模型名称无效，请填写 1 至 200 个字符，不能以短横线开头。';
}

interface PickerProps {
  providerId: ProviderId;
  wslDistro?: string;
  value: ModelFields;
  onChange: (changes: ModelFields) => void;
}

function Choices<T extends ReasoningEffort | ServiceTier>({ label, options, value, fallback, onSelect }: {
  label: string;
  options: T[];
  value?: T;
  fallback?: T;
  onSelect: (option?: T) => void;
}) {
  const name = (id: T) => id === 'default' ? '标准' : id === 'fast' ? '极速 Fast' : id;
  return <div className="model-choices" role="group" aria-label={label}>
    <div>{label}{fallback && <small className="muted">默认 · {name(fallback)}</small>}</div>
    <div className="model-options">
      <button type="button" aria-pressed={!value} onClick={() => onSelect()}>跟随默认</button>
      {options.map(option => <button key={option} type="button" aria-pressed={value === option}
        onClick={() => onSelect(option)}>{name(option)}</button>)}
      {value && !options.includes(value) && <span className="muted">当前设置 · {name(value)}</span>}
    </div>
  </div>;
}

const customId = '-custom';
const modelLabel = (item: ModelOption) => item.name === item.id ? item.name : item.name + ' · ' + item.id;

export function ModelPicker(props: PickerProps) {
  const cacheKey = modelsCacheKey(props.providerId, props.wslDistro);
  return <ModelPickerFields key={cacheKey} cacheKey={cacheKey} {...props} />;
}

function ModelPickerFields({ providerId, wslDistro, value, onChange, cacheKey }: PickerProps & { cacheKey: string }) {
  const [catalog, setCatalog] = useState<ModelCatalog | null | undefined>(() => getModelsCache(cacheKey));
  const [search, setSearch] = useState('');
  const [typedId, setTypedId] = useState<string>();
  useEffect(() => {
    if (catalog !== undefined) return;
    const controller = new AbortController();
    const version = getModelsVersion();
    const query = new URLSearchParams({ providerId });
    if (wslDistro) query.set('wslDistro', wslDistro);
    api<ModelCatalog>('/api/models?' + query, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        const parsed = ModelCatalogSchema.parse(data);
        // A refresh from another open form may have invalidated this request.
        if (version === getModelsVersion()) setModelsCache(cacheKey, parsed);
        setCatalog(parsed);
      })
      .catch(() => { if (!controller.signal.aborted) setCatalog(null); });
    return () => controller.abort();
  }, [cacheKey, providerId, wslDistro, catalog]);

  const { model, reasoningEffort, serviceTier } = value;
  const models = catalog?.models ?? [];
  const lookup = (id?: string) => models.find(item => item.id === (id ?? catalog?.defaultModel));
  const selected = lookup(model);
  const custom = model !== undefined && (typedId === model || !selected);
  const term = search.trim().toLowerCase();
  const matches = term ? models.filter(item =>
    item.id.toLowerCase().includes(term) || item.name.toLowerCase().includes(term)) : models;
  // Unknown defaults and custom IDs can use the provider's known efforts. An explicit [] means no reasoning.
  const fallback = providerReasoningEfforts[providerId];
  const advertised = [...new Set(models.flatMap(item => item.efforts ?? []))];
  const availableEfforts = (option?: ModelOption) => option?.efforts ?? (advertised.length ? advertised : fallback);
  const efforts = catalog === undefined ? [] : availableEfforts(selected);

  function choose(id?: string) {
    const next = lookup(id);
    onChange({
      model: id,
      ...(reasoningEffort && !availableEfforts(next).includes(reasoningEffort) && { reasoningEffort: undefined }),
      ...(serviceTier && !next?.supportsFast && { serviceTier: undefined }),
    });
  }

  return <section className="model-picker">
    <h3><SlidersHorizontal size={16} />模型设置</h3>
    {models.length > 15 && <label className="field model-search">
      <Search size={16} aria-hidden="true" />
      <input type="search" aria-label="搜索模型" placeholder="搜索模型…" value={search} autoCapitalize="off"
        spellCheck={false} onChange={event => setSearch(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} />
      <span aria-live="polite">{matches.length} / {models.length}</span>
    </label>}
    <label className="field">模型
      <select value={custom ? customId : model ?? ''} onChange={event => {
        const id = event.target.value;
        setTypedId(undefined);
        choose(id === customId ? '' : id || undefined);
      }}>
        <option value="">{catalog?.defaultModel ? '跟随默认（' + catalog.defaultModel + '）' : '跟随默认'}</option>
        {/* Preserve the selected value when a new query hides it from the menu. */}
        {model && !custom && selected && !matches.includes(selected) &&
          <option value={model} hidden>{modelLabel(selected)}</option>}
        {matches.map(item => <option key={item.id} value={item.id}>{modelLabel(item)}</option>)}
        <option value={customId}>自定义模型 ID…</option>
      </select>
    </label>
    {custom && <label className="field">自定义模型 ID
      <input required value={model} maxLength={200} autoCapitalize="off" spellCheck={false}
        onChange={event => { setTypedId(event.target.value); choose(event.target.value); }} />
    </label>}
    {catalog === null ? <p className="muted">未能读取模型列表，仍可跟随默认或填写自定义模型 ID。</p>
      : !catalog ? <p className="muted">正在读取模型列表…</p>
      : term && !matches.length ? <p className="muted">没有匹配的模型，可换个关键词或填写自定义模型 ID。</p>
      : selected?.description && <p className="muted">{selected.description}</p>}
    {(efforts.length > 0 || (reasoningEffort && fallback.length > 0)) && <Choices<ReasoningEffort> label="推理档位"
      options={efforts} value={reasoningEffort} fallback={catalog?.defaultEffort}
      onSelect={option => onChange({ reasoningEffort: option })} />}
    {providerId === 'codex' && (selected?.supportsFast || serviceTier) &&
      <Choices<ServiceTier> label="速度档位" value={serviceTier}
        options={selected?.supportsFast || serviceTier === 'fast' ? ['default', 'fast'] : []}
        fallback={catalog?.defaultServiceTier} onSelect={option => onChange({ serviceTier: option })} />}
  </section>;
}
