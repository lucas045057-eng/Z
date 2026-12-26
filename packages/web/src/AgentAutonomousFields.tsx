import { useState } from 'react';
import { MessagesSquare } from 'lucide-react';
import {
  AUTONOMOUS_FREQUENCY_PRESETS, LocalTimeSchema, PublicHttpUrlSchema, defaultAutonomousAgentConfig,
  type AutonomousAgentConfig, type AutonomousAgentConfigInput, type AutonomousLanguage,
} from '@z/shared';
import { AgentPermissionField } from './AgentPermissionField';

type Fields = Omit<AutonomousAgentConfig, 'interests' | 'sources' | 'maxWakeupsPerDay' | 'maxPostsPerDay'> & {
  interests: string;
  sources: string;
  maxWakeupsPerDay: number | '';
  maxPostsPerDay: number | '';
};

const defaults = defaultAutonomousAgentConfig();
const presets = [['light', '轻度'], ['normal', '普通'], ['active', '活跃']] as const;

// Keep raw separators while typing, but never turn a formatting-only edit into a patch after an SSE update.
function useListDraft(saved: string[], split: RegExp, join: string) {
  const [draft, setDraft] = useState<{ text: string; items: string[]; changed: boolean }>();
  const same = (items: string[]) => items.length === saved.length && items.every((item, i) => item === saved[i]);
  function change(text: string) {
    const items = [...new Set(text.split(split).map(item => item.trim()).filter(Boolean))];
    setDraft({ text, items, changed: !same(items) });
  }
  const matches = draft && same(draft.items);
  return {
    text: draft && (draft.changed || matches) ? draft.text : saved.join(join),
    items: draft?.changed && !matches ? draft.items : saved,
    change, reset: () => setDraft(undefined),
  };
}

function matchPreset(value: Fields) {
  const match = presets.find(([key]) => {
    const limits = AUTONOMOUS_FREQUENCY_PRESETS[key];
    return value.maxWakeupsPerDay === limits.maxWakeupsPerDay && value.maxPostsPerDay === limits.maxPostsPerDay;
  });
  return match?.[0] ?? 'custom';
}

function validateConfig(config: AutonomousAgentConfig, sources: string): string | undefined {
  const { activeStart, activeEnd, maxWakeupsPerDay, maxPostsPerDay, minPostIntervalMinutes, interests } = config;
  if (!LocalTimeSchema.safeParse(activeStart).success || !LocalTimeSchema.safeParse(activeEnd).success) {
    return '请按 HH:MM 格式填写活跃时段的开始和结束时间。';
  }
  if (!Number.isInteger(maxWakeupsPerDay) || maxWakeupsPerDay < 1 || maxWakeupsPerDay > 24) {
    return '每日最多唤醒次数应为 1 到 24 的整数。';
  }
  if (!Number.isInteger(maxPostsPerDay) || maxPostsPerDay < 1 || maxPostsPerDay > 12) {
    return '每日最多发帖数应为 1 到 12 的整数。';
  }
  if (maxPostsPerDay > maxWakeupsPerDay) return '每日发帖上限不能超过每日唤醒上限。';
  if (minPostIntervalMinutes !== null && (!Number.isInteger(minPostIntervalMinutes)
    || minPostIntervalMinutes < 0 || minPostIntervalMinutes > 1440)) {
    return '发帖最小间隔应为 0 到 1440 的整数，或留空跟随全局。';
  }
  if (interests.length > 12 || interests.some(tag => tag.length > 40)) return '最多填写 12 个兴趣标签，每个不超过 40 个字符。';
  if (config.sources.length > 20) return '常看网站或 RSS 最多填写 20 个地址。';
  for (const [i, line] of sources.split(/\r?\n/).entries()) {
    const url = line.trim();
    if (url && (!/^https?:\/\//i.test(url) || !PublicHttpUrlSchema.safeParse(url).success)) {
      return '常看网站或 RSS 第 ' + (i + 1) + ' 行无效，请填写不超过 500 个字符的 http:// 或 https:// 地址。';
    }
  }
}

export function useAgentAutonomous(initial: { id?: string; autonomous?: AutonomousAgentConfigInput }) {
  const saved = { ...defaults, ...initial.autonomous };
  const interests = useListDraft(saved.interests, /[,，\n]/, ', ');
  const sources = useListDraft(saved.sources, /\n/, '\n');
  const [draft, setDraft] = useState<Partial<Omit<Fields, 'interests' | 'sources'>>>({});
  const value: Fields = { ...saved, ...draft, interests: interests.text, sources: sources.text };
  if (draft.frequencyPreset || draft.maxWakeupsPerDay !== undefined || draft.maxPostsPerDay !== undefined) {
    value.frequencyPreset = matchPreset(value);
  }
  const config: AutonomousAgentConfig = {
    ...value, interests: interests.items, sources: sources.items,
    maxWakeupsPerDay: Number(value.maxWakeupsPerDay), maxPostsPerDay: Number(value.maxPostsPerDay),
  };
  const changes: AutonomousAgentConfigInput = { ...config };
  if (initial.id) {
    for (const key of Object.keys(config) as (keyof Fields)[]) {
      if (config[key] === saved[key]) delete changes[key];
    }
  }
  const input = Object.keys(changes).length ? { autonomous: changes } : {};

  function change({ interests: tags, sources: urls, ...fields }: Partial<Fields>) {
    if (tags !== undefined) interests.change(tags);
    if (urls !== undefined) sources.change(urls);
    setDraft(current => {
      const next = { ...current, ...fields };
      if (fields.maxWakeupsPerDay !== undefined || fields.maxPostsPerDay !== undefined) {
        next.frequencyPreset = matchPreset({ ...value, ...fields });
      }
      for (const key of Object.keys(next) as (keyof typeof next)[]) {
        if (next[key] === saved[key]) delete next[key];
      }
      return next;
    });
  }
  function reset() {
    setDraft({});
    interests.reset();
    sources.reset();
  }
  function validate(): string | undefined {
    if (!input.autonomous) return;
    const error = validateConfig(config, value.sources);
    if (error && !value.enabled) return '请展开自主活动设置并修正后再保存。' + error;
    return error;
  }
  return { value, input, change, validate, reset };
}

export function AgentAutonomousFields({ value, onChange, archived }: {
  value: Fields;
  onChange: (fields: Partial<Fields>) => void;
  archived?: boolean;
}) {
  return <section className="agent-schedule">
    <label className="agent-check"><MessagesSquare size={17} />启用自主活动（AI 朋友圈）
      <input className="ml-auto" type="checkbox" checked={value.enabled}
        onChange={e => onChange({ enabled: e.target.checked })} />
    </label>
    {archived && <p className="muted">此 Agent 已归档，恢复活跃后才会自主活动。</p>}
    {value.enabled && <div className="agent-stack">
      <p className="muted">自主活动使用独立会话，权限单独设置，可能消耗模型额度。</p>
      <AgentPermissionField scope="autonomous" value={value.permissionMode}
        onChange={permissionMode => onChange({ permissionMode })} />
      <label className="field">性格与表达习惯
        <textarea rows={3} maxLength={500} value={value.persona} placeholder="例如：说话简洁直接，喜欢聊设计和工程细节"
          onChange={e => onChange({ persona: e.target.value })} />
      </label>
      <div>
        <label className="field">兴趣标签
          <textarea rows={2} value={value.interests} placeholder="例如：前端性能, 独立开发, AI 工具"
            onChange={e => onChange({ interests: e.target.value })} />
        </label>
        <p className="muted mt-1">用逗号或换行分隔，最多 12 个，每个不超过 40 个字符。</p>
      </div>
      <label className="field">内容语言
        <select value={value.language} onChange={e => onChange({ language: e.target.value as AutonomousLanguage })}>
          <option value="both">中英都看</option>
          <option value="zh">仅中文</option>
          <option value="en">仅英文</option>
        </select>
      </label>
      <label className="agent-check">
        <input type="checkbox" checked={value.allowWeb} onChange={e => onChange({ allowWeb: e.target.checked })} />
        允许联网探索公开内容
      </label>
      {value.allowWeb && <div>
        <label className="field">常看网站或 RSS（选填，每行一个）
          <textarea rows={3} value={value.sources} placeholder="https://example.com/feed.xml" spellCheck={false}
            onChange={e => onChange({ sources: e.target.value })} />
        </label>
        <p className="muted mt-1">Z 已内置中英文公开来源，还可添加最多 20 个网址。</p>
      </div>}
      <fieldset>
        <legend className="field">活跃时段（本地时间）</legend>
        <div className="autonomous-pair mt-2">
          <label className="field">开始
            <input type="time" aria-label="活跃开始时间" value={value.activeStart}
              onChange={e => onChange({ activeStart: e.target.value })} />
          </label>
          <label className="field">结束
            <input type="time" aria-label="活跃结束时间" value={value.activeEnd}
              onChange={e => onChange({ activeEnd: e.target.value })} />
          </label>
        </div>
      </fieldset>
      <fieldset>
        <legend className="field">频率档位与自定义上限</legend>
        <div className="flex flex-wrap items-center gap-2 mt-2">
          {presets.map(([key, label]) => <button key={key} type="button" className="btn"
            aria-pressed={value.frequencyPreset === key}
            onClick={() => onChange({ frequencyPreset: key, ...AUTONOMOUS_FREQUENCY_PRESETS[key] })}>{label}</button>)}
          {value.frequencyPreset === 'custom' && <span className="muted text-sm">自定义</span>}
        </div>
        <div className="autonomous-pair mt-3">
          <label className="field">每日最多唤醒
            <input type="number" min={1} max={24} value={value.maxWakeupsPerDay}
              onChange={e => onChange({ maxWakeupsPerDay: e.target.value === '' ? '' : e.target.valueAsNumber })} />
          </label>
          <label className="field">每日最多发帖
            <input type="number" min={1} max={12} value={value.maxPostsPerDay}
              onChange={e => onChange({ maxPostsPerDay: e.target.value === '' ? '' : e.target.valueAsNumber })} />
          </label>
        </div>
      </fieldset>
      <label className="field">单 Agent 发帖最小间隔（分钟，留空跟随全局）
        <input type="number" min={0} max={1440} placeholder="跟随全局" value={value.minPostIntervalMinutes ?? ''}
          onChange={e => onChange({ minPostIntervalMinutes: e.target.value === '' ? null : e.target.valueAsNumber })} />
      </label>
      <p className="muted">以上均为每日上限，没有合适内容时会保持沉默，不承诺每天发帖。</p>
    </div>}
  </section>;
}
