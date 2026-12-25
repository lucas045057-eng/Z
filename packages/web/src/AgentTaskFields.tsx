import { useState } from 'react';
import { Clock3 } from 'lucide-react';
import { Cron } from 'croner';
import type { Agent } from '@z/shared';

type Tasks = Pick<Agent, 'systemPrompt' | 'cronEnabled' | 'cronExpr' | 'cronPrompt' | 'cronCatchUpEnabled'>;
const schedules = [
  ['每天 08:00', '0 8 * * *'],
  ['每 4 小时', '0 */4 * * *'],
  ['工作日 09:00', '0 9 * * 1-5'],
] as const;

export function useAgentTasks(initial: Partial<Tasks> & { id?: string }) {
  const [draft, setDraft] = useState<Partial<Tasks>>({});
  const value: Tasks = {
    systemPrompt: initial.systemPrompt ?? '',
    cronEnabled: initial.cronEnabled ?? false,
    cronExpr: initial.cronExpr ?? null,
    cronPrompt: initial.cronPrompt ?? null,
    cronCatchUpEnabled: initial.cronCatchUpEnabled ?? true,
    ...draft,
  };
  const input: Partial<Tasks> = {
    ...value,
    systemPrompt: value.systemPrompt.trim(),
    cronExpr: value.cronExpr?.trim() || null,
    cronPrompt: value.cronPrompt?.trim() || null,
  };
  // Only patch edited fields. The other editor or another device may have updated the rest.
  if (initial.id) {
    for (const key of Object.keys(input) as (keyof Tasks)[]) {
      if (!(key in draft) || input[key] === initial[key]) delete input[key];
    }
  }
  function change(fields: Partial<Tasks>) {
    setDraft(current => ({ ...current, ...fields }));
  }
  function validate() {
    const expr = value.cronExpr?.trim();
    if (value.cronEnabled && (!expr || !Cron.validate(expr).valid)) {
      return 'Cron 表达式无效，请检查时间设置或选择一个常用时间。';
    }
  }
  return { value, input, change, validate, reset: () => setDraft({}) };
}

export function AgentTaskFields({ value, onChange, archived }: {
  value: Tasks;
  onChange: (fields: Partial<Tasks>) => void;
  archived?: boolean;
}) {
  return <>
    <label className="field">系统提示词
      <textarea name="systemPrompt" rows={4} value={value.systemPrompt} placeholder="职责、工作习惯和回复偏好"
        onChange={e => onChange({ systemPrompt: e.target.value })} />
    </label>
    <section className="agent-schedule">
      <label className="agent-check"><Clock3 size={17} />启用定时
        <input className="ml-auto" type="checkbox" checked={value.cronEnabled}
          onChange={e => onChange({ cronEnabled: e.target.checked })} />
      </label>
      {value.cronEnabled && <div className="agent-stack">
        <p className="muted">{archived ? '此 Agent 已归档，恢复活跃后才会按时运行。' : '按电脑本地时间执行。'}</p>
        <div className="flex flex-wrap gap-2">
          {schedules.map(([label, expr]) => <button key={expr} type="button" className="btn"
            aria-pressed={value.cronExpr === expr} onClick={() => onChange({ cronExpr: expr })}>{label}</button>)}
        </div>
        <label className="field">Cron 表达式
          <input required value={value.cronExpr ?? ''} onChange={e => onChange({ cronExpr: e.target.value })}
            placeholder="分 时 日 月 星期" spellCheck={false} />
        </label>
        <label className="field">定时任务内容
          <textarea rows={3} name="cronPrompt" value={value.cronPrompt ?? ''} placeholder="留空时汇报最新进展"
            onChange={e => onChange({ cronPrompt: e.target.value })} />
        </label>
        <label className="agent-check"><input type="checkbox" name="catchUp" checked={value.cronCatchUpEnabled}
          onChange={e => onChange({ cronCatchUpEnabled: e.target.checked })} />
          休眠错过 12 小时内补跑一次
        </label>
      </div>}
    </section>
  </>;
}
