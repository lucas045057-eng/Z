import { Cron } from 'croner';

export type ScheduleConfig =
  | { mode: 'daily'; time: string }
  | { mode: 'weekdays'; time: string }
  | { mode: 'weekly'; days: number[]; time: string }
  | { mode: 'monthly'; day: number; time: string }
  | { mode: 'interval'; unit: 'hour' | 'minute'; every: number | '' }
  | { mode: 'custom'; expr: string };

export const DEFAULT_CRON_EXPR = '0 8 * * *';
export const WEEKDAYS = [
  [1, '周一'], [2, '周二'], [3, '周三'], [4, '周四'], [5, '周五'], [6, '周六'], [0, '周日'],
] as const;
export const SCHEDULE_PRESETS = [
  ['每天 08:00', DEFAULT_CRON_EXPR],
  ['工作日 09:00', '0 9 * * 1-5'],
  ['每 4 小时', '0 */4 * * *'],
  ['每周一 09:00', '0 9 * * 1'],
] as const;

const timePattern = /^([01]\d|2[0-3]):([0-5]\d)$/;

function inRange(value: number | '', min: number, max: number) {
  return value !== '' && Number.isInteger(value) && value >= min && value <= max;
}

function selectedDays(days: number[]) {
  return WEEKDAYS.filter(([day]) => days.includes(day));
}

function step(field: string) {
  return field === '*' ? 1 : Number(/^\*\/(\d+)$/.exec(field)?.[1]);
}

export function parseSchedule(expr: string | null | undefined): ScheduleConfig {
  const source = expr?.trim() || DEFAULT_CRON_EXPR;
  const custom: ScheduleConfig = { mode: 'custom', expr: source };
  const fields = source.split(/\s+/);
  const [minute = '', hour = '', day = '', month, weekday = ''] = fields;
  if (fields.length !== 5 || month !== '*') return custom;

  if (day === '*' && weekday === '*') {
    const hours = step(hour);
    const minutes = step(minute);
    if (minute === '0' && inRange(hours, 1, 23)) return { mode: 'interval', unit: 'hour', every: hours };
    if (hour === '*' && inRange(minutes, 1, 59)) return { mode: 'interval', unit: 'minute', every: minutes };
  }

  const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
  if (!timePattern.test(time)) return custom;
  if (day === '*') {
    if (weekday === '*') return { mode: 'daily', time };
    if (weekday === '1-5') return { mode: 'weekdays', time };
    if (/^[0-7](,[0-7])*$/.test(weekday)) {
      const days = weekday.split(',').map(value => Number(value) % 7);
      return { mode: 'weekly', days: selectedDays(days).map(([day]) => day), time };
    }
  }
  if (weekday === '*' && /^\d+$/.test(day) && inRange(Number(day), 1, 31)) {
    return { mode: 'monthly', day: Number(day), time };
  }
  return custom;
}

export function validateSchedule(config: ScheduleConfig): string | undefined {
  if ('time' in config && !timePattern.test(config.time)) return '请按 HH:MM 格式选择执行时间。';
  if (config.mode === 'weekly' && (!config.days.length || config.days.some(day => !inRange(day, 0, 6)))) {
    return '请至少选择一天。';
  }
  if (config.mode === 'monthly' && !inRange(config.day, 1, 31)) return '请选择 1 到 31 号之间的日期。';
  if (config.mode === 'interval') {
    if (config.unit === 'hour' && !inRange(config.every, 1, 23)) return '间隔小时数应为 1 到 23 的整数。';
    if (config.unit === 'minute' && !inRange(config.every, 1, 59)) return '间隔分钟数应为 1 到 59 的整数。';
  }
  if (config.mode === 'custom') {
    const expr = config.expr.trim();
    if (!expr || !Cron.validate(expr).valid) return 'Cron 表达式无效，请检查格式或切换为可视化时间设置。';
  }
}

export function buildCronExpr(config: ScheduleConfig): string {
  if (validateSchedule(config)) return '';
  if (config.mode === 'custom') return config.expr.trim();
  if (config.mode === 'interval') {
    const field = config.every === 1 ? '*' : `*/${config.every}`;
    return config.unit === 'hour' ? `0 ${field} * * *` : `${field} * * * *`;
  }

  const [hour, minute] = config.time.split(':').map(Number);
  const day = config.mode === 'monthly' ? config.day : '*';
  const weekday = config.mode === 'weekdays' ? '1-5'
    : config.mode === 'weekly' ? selectedDays(config.days).map(([day]) => day).join(',') : '*';
  return `${minute} ${hour} ${day} * ${weekday}`;
}

function scheduleSummary(config: ScheduleConfig): string {
  switch (config.mode) {
    case 'daily': return `每天 ${config.time}`;
    case 'weekdays': return `工作日 ${config.time}`;
    case 'weekly': {
      const days = selectedDays(config.days).map(([, label]) => label).join('、');
      return days ? `每${days} ${config.time}` : '请选择星期';
    }
    case 'monthly': return `每月 ${config.day} 号 ${config.time}`;
    case 'interval': {
      if (config.every === '') return '请输入间隔数值';
      const unit = config.unit === 'hour' ? '小时整点' : '分钟';
      return config.every === 1 ? `每${unit}` : `每 ${config.every} ${unit}`;
    }
    case 'custom': return `自定义 Cron：${config.expr}`;
  }
}

export function describeSchedule(config: ScheduleConfig, now = new Date()): { summary: string; nextRun?: string } {
  const summary = scheduleSummary(config);
  const expr = buildCronExpr(config);
  if (!expr) return { summary };
  try {
    const next = new Cron(expr).nextRun(now);
    if (!next) return { summary };
    const nextRun = next.toLocaleString('zh-CN', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
    });
    return { summary, nextRun };
  } catch {
    return { summary };
  }
}
