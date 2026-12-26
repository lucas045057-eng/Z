import { useEffect, useState } from 'react';
import { Clock3 } from 'lucide-react';
import type { Agent } from '@z/shared';
import {
  DEFAULT_CRON_EXPR, SCHEDULE_PRESETS, WEEKDAYS, buildCronExpr, describeSchedule, parseSchedule,
  validateSchedule, type ScheduleConfig,
} from './schedule';

type Tasks = Pick<Agent, 'systemPrompt' | 'cronEnabled' | 'cronExpr' | 'cronPrompt' | 'cronCatchUpEnabled'>;

export function useAgentTasks(initial: Partial<Tasks> & { id?: string }) {
  const [draft, setDraft] = useState<Partial<Tasks>>({});
  const [scheduleEdit, setScheduleEdit] = useState<{ config: ScheduleConfig; expr: string }>();
  const value: Tasks = {
    systemPrompt: initial.systemPrompt ?? '',
    cronEnabled: initial.cronEnabled ?? false,
    cronExpr: initial.cronExpr ?? null,
    cronPrompt: initial.cronPrompt ?? null,
    cronCatchUpEnabled: initial.cronCatchUpEnabled ?? true,
    ...draft,
  };
  const scheduleDraft = scheduleEdit && scheduleEdit.expr === value.cronExpr ? scheduleEdit.config : undefined;
  const schedule = scheduleDraft ?? parseSchedule(value.cronExpr);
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
  if (!value.cronEnabled && scheduleDraft && validateSchedule(scheduleDraft)) delete input.cronExpr;

  function change(fields: Partial<Tasks>, config?: ScheduleConfig) {
    if (fields.cronEnabled && fields.cronExpr === undefined && !value.cronExpr?.trim() && !scheduleDraft) {
      fields = { ...fields, cronExpr: DEFAULT_CRON_EXPR };
    }
    if (fields.cronExpr !== undefined) {
      setScheduleEdit(config ? { config, expr: fields.cronExpr ?? '' } : undefined);
    }
    setDraft(current => {
      const next = { ...current, ...fields };
      if (initial.id && next.cronExpr === initial.cronExpr) delete next.cronExpr;
      return next;
    });
  }
  function changeSchedule(next: ScheduleConfig) {
    const cronExpr = buildCronExpr(next) || (next.mode === 'custom' ? next.expr.trim() : '');
    change({ cronExpr }, next);
  }
  function validate() {
    if (!value.cronEnabled) return;
    return validateSchedule(schedule) ?? validateSchedule({ mode: 'custom', expr: buildCronExpr(schedule) });
  }
  function reset() {
    setDraft({});
    setScheduleEdit(undefined);
  }
  return { value, input, schedule, change, changeSchedule, validate, reset };
}

interface TaskFieldsProps {
  value: Tasks;
  schedule: ScheduleConfig;
  onChange: (fields: Partial<Tasks>) => void;
  onScheduleChange: (next: ScheduleConfig) => void;
  archived?: boolean;
}

function ScheduleSummary({ schedule, archived }: Pick<TaskFieldsProps, 'schedule' | 'archived'>) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (archived) return;
    const timer = setTimeout(() => setNow(new Date()), 60_000 - Date.now() % 60_000);
    return () => clearTimeout(timer);
  }, [now, archived]);
  const { summary, nextRun } = describeSchedule(schedule, now);
  return <p className="schedule-summary" aria-live="polite">
    {summary}
    {archived ? ' · 此 Agent 已归档，恢复活跃后才会按时运行。'
      : nextRun && ' · 下次运行：' + nextRun + '（本地时间）'}
  </p>;
}

function SchedulePicker({ schedule, cronExpr, onChange }: {
  schedule: ScheduleConfig;
  cronExpr: string | null;
  onChange: (next: ScheduleConfig) => void;
}) {
  const time = 'time' in schedule ? schedule.time : '08:00';
  const modes: [string, ScheduleConfig][] = [
    ['每天', { mode: 'daily', time }],
    ['工作日（周一至周五）', { mode: 'weekdays', time }],
    ['每周', { mode: 'weekly', days: [1], time }],
    ['每月', { mode: 'monthly', day: 1, time }],
    ['每隔一段时间', { mode: 'interval', unit: 'hour', every: 4 }],
    ['高级（Cron）', { mode: 'custom', expr: cronExpr || DEFAULT_CRON_EXPR }],
  ];
  const timeField = 'time' in schedule && <label className="field">执行时间
    <input type="time" required value={schedule.time} onChange={e => onChange({ ...schedule, time: e.target.value })} />
  </label>;

  return <>
    <label className="field">重复频率
      <select value={schedule.mode} onChange={e => {
        const choice = modes[e.target.selectedIndex];
        if (choice) onChange(choice[1]);
      }}>
        {modes.map(([label, { mode }]) => <option key={mode} value={mode}>{label}</option>)}
      </select>
    </label>
    {schedule.mode === 'weekly' && <fieldset>
      <legend className="field">选择星期</legend>
      <div className="schedule-days" role="group" aria-label="选择星期">
        {WEEKDAYS.map(([day, label]) => <button type="button" key={day} aria-pressed={schedule.days.includes(day)}
          onClick={() => {
            const days = schedule.days.includes(day)
              ? schedule.days.filter(d => d !== day)
              : WEEKDAYS.map(([d]) => d).filter(d => d === day || schedule.days.includes(d));
            onChange({ ...schedule, days });
          }}>{label}</button>)}
      </div>
    </fieldset>}
    {schedule.mode === 'monthly' ? <div className="autonomous-pair">
      <label className="field">每月日期
        <select value={schedule.day} onChange={e => onChange({ ...schedule, day: Number(e.target.value) })}>
          {Array.from({ length: 31 }, (_, i) => <option key={i} value={i + 1}>{i + 1} 号</option>)}
        </select>
      </label>
      {timeField}
    </div> : timeField}
    {schedule.mode === 'interval' && <div className="autonomous-pair">
      <label className="field">间隔数值
        <input type="number" required min={1} max={schedule.unit === 'hour' ? 23 : 59} value={schedule.every}
          onChange={e => onChange({ ...schedule, every: e.target.value === '' ? '' : e.target.valueAsNumber })} />
      </label>
      <label className="field">间隔单位
        <select value={schedule.unit}
          onChange={e => onChange({ ...schedule, unit: e.target.value === 'hour' ? 'hour' : 'minute' })}>
          <option value="hour">小时</option>
          <option value="minute">分钟</option>
        </select>
      </label>
    </div>}
    {schedule.mode === 'custom' && <label className="field">Cron 表达式
      <input required value={schedule.expr} onChange={e => onChange({ ...schedule, expr: e.target.value })}
        placeholder="分 时 日 月 星期" spellCheck={false} />
    </label>}
  </>;
}

export function AgentTaskFields({ value, schedule, onChange, onScheduleChange, archived }: TaskFieldsProps) {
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
        <div className="flex flex-wrap gap-2">
          {SCHEDULE_PRESETS.map(([label, expr]) => <button key={expr} type="button" className="btn"
            aria-pressed={value.cronExpr === expr && schedule.mode !== 'custom'}
            onClick={() => onChange({ cronExpr: expr })}>{label}</button>)}
        </div>
        <SchedulePicker schedule={schedule} cronExpr={value.cronExpr} onChange={onScheduleChange} />
        <ScheduleSummary schedule={schedule} archived={archived} />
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
