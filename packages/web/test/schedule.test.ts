import { expect, it } from 'vitest';
import {
  buildCronExpr, describeSchedule, parseSchedule, validateSchedule, type ScheduleConfig,
} from '../src/schedule';

it.each([null, undefined, '', '   '])('未设定时间时使用每天 08:00（%j）', expr => {
  const config = parseSchedule(expr);
  expect(config).toEqual({ mode: 'daily', time: '08:00' });
  expect(buildCronExpr(config)).toBe('0 8 * * *');
});

const schedules: [string, ScheduleConfig, string][] = [
  ['5 7 * * *', { mode: 'daily', time: '07:05' }, '每天 07:05'],
  ['0 9 * * 1-5', { mode: 'weekdays', time: '09:00' }, '工作日 09:00'],
  ['0 9 * * 1', { mode: 'weekly', days: [1], time: '09:00' }, '每周一 09:00'],
  ['30 9 * * 1,3,5', { mode: 'weekly', days: [1, 3, 5], time: '09:30' }, '每周一、周三、周五 09:30'],
  ['0 8 1 * *', { mode: 'monthly', day: 1, time: '08:00' }, '每月 1 号 08:00'],
  ['59 23 31 * *', { mode: 'monthly', day: 31, time: '23:59' }, '每月 31 号 23:59'],
  ['0 * * * *', { mode: 'interval', unit: 'hour', every: 1 }, '每小时整点'],
  ['0 */4 * * *', { mode: 'interval', unit: 'hour', every: 4 }, '每 4 小时整点'],
  ['0 */23 * * *', { mode: 'interval', unit: 'hour', every: 23 }, '每 23 小时整点'],
  ['* * * * *', { mode: 'interval', unit: 'minute', every: 1 }, '每分钟'],
  ['*/30 * * * *', { mode: 'interval', unit: 'minute', every: 30 }, '每 30 分钟'],
  ['*/59 * * * *', { mode: 'interval', unit: 'minute', every: 59 }, '每 59 分钟'],
  ['0 8,20 * * *', { mode: 'custom', expr: '0 8,20 * * *' }, '自定义 Cron：0 8,20 * * *'],
];

it.each(schedules)('往返转换 %s 并显示中文摘要', (expr, config, summary) => {
  expect(parseSchedule(expr)).toEqual(config);
  expect(validateSchedule(config)).toBeUndefined();
  expect(buildCronExpr(config)).toBe(expr);
  expect(describeSchedule(config).summary).toBe(summary);
});

it('按周一至周日排序并去重，兼容 7 和 0 两种周日写法', () => {
  expect(parseSchedule('0 8 * * 7')).toEqual({ mode: 'weekly', days: [0], time: '08:00' });
  const config = parseSchedule('  0  0 * * 7,3,0,1,3  ');
  expect(config).toEqual({ mode: 'weekly', days: [1, 3, 0], time: '00:00' });
  expect(buildCronExpr(config)).toBe('0 0 * * 1,3,0');
  expect(buildCronExpr({ mode: 'weekly', days: [0, 3, 1, 3], time: '00:00' })).toBe('0 0 * * 1,3,0');
  expect(describeSchedule(config).summary).toBe('每周一、周三、周日 00:00');
  expect(parseSchedule('0 9 * * 1,2,3,4,5').mode).toBe('weekly');
});

it('将步长 1 写为星号，保留自定义表达式的内部格式', () => {
  expect(buildCronExpr(parseSchedule('0 */1 * * *'))).toBe('0 * * * *');
  expect(buildCronExpr(parseSchedule('*/1 * * * *'))).toBe('* * * * *');
  expect(buildCronExpr({ mode: 'custom', expr: '  0  8,20 * * *  ' })).toBe('0  8,20 * * *');
});

it.each([
  '0 0 8 * * *', '0 8 * 2 *', '0 8 2 * 1', '0 8 * * 1-3', '0 8 * * 1,,3', '0 8 * * 8',
  '60 8 * * *', '0 24 * * *', '0 8 0 * *', '0 8 32 * *', '0 */24 * * *', '*/60 * * * *',
  '0 */0 * * *', '*/0 * * * *', '15 */4 * * *', 'bad cron',
])('保留无法用选择器表示的原始表达式 %s', expr => {
  expect(parseSchedule('  ' + expr + '  ')).toEqual({ mode: 'custom', expr });
});

const invalid: [ScheduleConfig, string][] = [
  [{ mode: 'daily', time: '9:00' }, '请按 HH:MM 格式选择执行时间。'],
  [{ mode: 'weekdays', time: '24:00' }, '请按 HH:MM 格式选择执行时间。'],
  [{ mode: 'weekly', days: [1], time: '09:60' }, '请按 HH:MM 格式选择执行时间。'],
  [{ mode: 'monthly', day: 1, time: '' }, '请按 HH:MM 格式选择执行时间。'],
  [{ mode: 'weekly', days: [], time: '08:00' }, '请至少选择一天。'],
  [{ mode: 'weekly', days: [8], time: '08:00' }, '请至少选择一天。'],
  [{ mode: 'monthly', day: 32, time: '08:00' }, '请选择 1 到 31 号之间的日期。'],
  [{ mode: 'monthly', day: 1.5, time: '08:00' }, '请选择 1 到 31 号之间的日期。'],
  [{ mode: 'interval', unit: 'hour', every: '' }, '间隔小时数应为 1 到 23 的整数。'],
  [{ mode: 'interval', unit: 'hour', every: 24 }, '间隔小时数应为 1 到 23 的整数。'],
  [{ mode: 'interval', unit: 'minute', every: 0 }, '间隔分钟数应为 1 到 59 的整数。'],
  [{ mode: 'interval', unit: 'minute', every: 1.5 }, '间隔分钟数应为 1 到 59 的整数。'],
  [{ mode: 'interval', unit: 'minute', every: 60 }, '间隔分钟数应为 1 到 59 的整数。'],
  [{ mode: 'custom', expr: '  ' }, 'Cron 表达式无效，请检查格式或切换为可视化时间设置。'],
  [{ mode: 'custom', expr: 'bad cron' }, 'Cron 表达式无效，请检查格式或切换为可视化时间设置。'],
];

it.each(invalid)('不为无效设置 %j 生成表达式或运行时间', (config, message) => {
  expect(validateSchedule(config)).toBe(message);
  expect(buildCronExpr(config)).toBe('');
  expect(describeSchedule(config).nextRun).toBeUndefined();
});

it('清空星期后提示继续选择', () => {
  expect(describeSchedule({ mode: 'weekly', days: [], time: '08:00' })).toEqual({ summary: '请选择星期' });
});

it('清空间隔后提示填写数值', () => {
  expect(describeSchedule({ mode: 'interval', unit: 'hour', every: '' })).toEqual({ summary: '请输入间隔数值' });
});

it('按本地时间从周五执行时刻推算下周一的执行时间', () => {
  const now = new Date(2026, 0, 2, 9, 0);
  const monday = new Date(2026, 0, 5, 9, 0);
  expect(describeSchedule({ mode: 'weekdays', time: '09:00' }, now)).toEqual({
    summary: '工作日 09:00',
    nextRun: monday.toLocaleString('zh-CN', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
    }),
  });
});
