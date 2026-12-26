import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Agent, AgentRun, ConversationTurn, WorktreeStatus } from '@z/shared';
import { AgentProfile } from '../src/AgentProfile';
import { clearProviderCaches } from '../src/providerCache';
import { agent, skill } from './fixtures';

beforeEach(clearProviderCaches);

const time = '2026-04-09T01:00:00Z';
const run: AgentRun = {
  id: 'run', agentId: 'garden', postId: null, status: 'skipped_no_update', triggerType: 'cron',
  triggerCommentId: null, permissionOverride: null, promptText: '简报', currentStep: '完成比对',
  logTail: '', errorMessage: null, startedAt: time, finishedAt: time, createdAt: time,
};
const turn: ConversationTurn = {
  isBookmarked: false, id: 'turn', agentId: 'garden', role: 'user', content: '今天有哪些更新？', segmentIndex: 1,
  runId: 'run', meta: {}, attachments: [], createdAt: time,
};

const catalog = {
  adapterType: 'codex_cli', source: 'local_cache', defaultModel: 'pro',
  models: [{ name: 'Pro', id: 'pro', efforts: ['high', 'ultra'], supportsFast: true },
    { name: 'Lite', id: 'lite', efforts: ['low'] }],
};
function showProfile(changes: Partial<Agent>, routes: Record<string, unknown>) {
  const initial = agent({ id: 'garden', adapterType: 'codex_cli', workspacePath: 'E:/garden', ...changes });
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    const key = (options?.method ?? 'GET') + ' ' + path;
    if (key === 'GET /api/models?providerId=codex') return Response.json(catalog);
    if (!(key in routes)) throw new Error('意外请求 ' + key);
    return Response.json(routes[key]);
  });
  vi.stubGlobal('fetch', fetcher);
  function Page() {
    const [current, setCurrent] = useState(initial);
    return <AgentProfile agent={current} onAgent={setCurrent} runs={[]}>主页动态</AgentProfile>;
  }
  render(<Page />);
  return fetcher;
}

it('主页仅显示已装备的技能包链接，设置同步勾选状态', async () => {
  vi.stubGlobal('fetch', async () => Response.json(catalog));
  const other = { ...skill, id: 's2', name: '写作', slug: 'write' };
  render(<AgentProfile agent={agent({ skillIds: [skill.id, 'deleted'] })} skills={[skill, other]}
    onAgent={vi.fn()} runs={[]}>主页动态</AgentProfile>);
  expect(screen.getByRole('link', { name: '/review' })).toHaveAttribute('href', '/skills');
  expect(screen.queryByRole('link', { name: '/write' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  await screen.findByRole('option', { name: /Lite/ });
  expect(screen.getByRole('checkbox', { name: /代码审查/ })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: /写作/ })).not.toBeChecked();
});

it('主页直接改名只提交改动的资料，保留旧提及并更新名称预览', async () => {
  const updated = agent({ id: 'garden', displayName: 'Z 编辑', handle: 'z_编辑', handleAliases: ['ivy'], bio: '整理日报' });
  const fetcher = showProfile({ sessionRef: 'existing-thread' }, { 'PATCH /api/agents/garden': updated });
  fireEvent.click(screen.getByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog', { name: '编辑 Agent 资料' }));
  const save = form.getByRole('button', { name: '保存资料' });
  expect(form.getByText('@ivy')).toBeVisible();
  expect(save).toBeDisabled();
  expect(form.queryByLabelText('用户名')).toBeNull();
  fireEvent.change(form.getByLabelText('Agent 名称'), { target: { value: '  ' } });
  expect(save).toBeDisabled();
  fireEvent.change(form.getByLabelText('Agent 名称'), { target: { value: ' Z 编辑 ' } });
  fireEvent.change(form.getByLabelText('简介'), { target: { value: '整理日报' } });
  expect(form.getByText('@z_编辑')).toBeVisible();
  expect(form.getByText(/原来的 @ivy/)).toBeVisible();
  fireEvent.click(save);
  expect(await screen.findByRole('heading', { name: 'Z 编辑' })).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText('@z_编辑')).toBeVisible();
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ displayName: 'Z 编辑', bio: '整理日报' });
});

it('编辑资料可修改系统提示词和定时任务，仅提交变更的字段', async () => {
  const changes = {
    systemPrompt: '只汇报重要变化', cronEnabled: true, cronExpr: '0 9 * * 1-5',
    cronPrompt: '汇总昨日进展', cronCatchUpEnabled: false,
  };
  const fetcher = showProfile({ systemPrompt: '每日汇报', sessionRef: 'existing-thread' }, {
    'PATCH /api/agents/garden': agent({ id: 'garden', ...changes }),
  });
  fireEvent.click(screen.getByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog', { name: '编辑 Agent 资料' }));
  expect(form.getByLabelText('系统提示词')).toHaveValue('每日汇报');
  fireEvent.change(form.getByLabelText('系统提示词'), { target: { value: changes.systemPrompt } });
  fireEvent.click(form.getByLabelText('启用定时'));
  expect(form.queryByLabelText('Cron 表达式')).toBeNull();
  expect(form.getByLabelText('重复频率')).toHaveValue('daily');
  expect(form.getByLabelText('执行时间')).toHaveValue('08:00');
  expect(form.getByRole('button', { name: '每天 08:00', pressed: true })).toBeVisible();
  fireEvent.click(form.getByRole('button', { name: '工作日 09:00' }));
  expect(form.getByLabelText('重复频率')).toHaveValue('weekdays');
  expect(form.getByLabelText('执行时间')).toHaveValue('09:00');
  fireEvent.change(form.getByLabelText('定时任务内容'), { target: { value: changes.cronPrompt } });
  fireEvent.click(form.getByLabelText('休眠错过 12 小时内补跑一次'));
  fireEvent.click(form.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const patch = fetcher.mock.calls.find(([path, options]) => path === '/api/agents/garden' && options?.method === 'PATCH');
  expect(JSON.parse(String(patch?.[1]?.body))).toEqual(changes);
});

it('编辑资料按周选择多天并修改执行时间，只提交新的定时表达式', async () => {
  const current = { id: 'garden', cronEnabled: true, cronExpr: '15 7 * * *' };
  const fetcher = showProfile(current, {
    'PATCH /api/agents/garden': agent({ ...current, cronExpr: '30 9 * * 1,3,0' }),
  });
  fireEvent.click(screen.getByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog', { name: '编辑 Agent 资料' }));
  fireEvent.change(form.getByLabelText('重复频率'), { target: { value: 'weekly' } });
  expect(form.getByLabelText('执行时间')).toHaveValue('07:15');
  expect(form.getByRole('button', { name: '周一', pressed: true })).toBeVisible();
  fireEvent.click(form.getByRole('button', { name: '周日', pressed: false }));
  fireEvent.click(form.getByRole('button', { name: '周三', pressed: false }));
  fireEvent.change(form.getByLabelText('执行时间'), { target: { value: '09:30' } });
  expect(form.getByText(/每周一、周三、周日 09:30/)).toBeVisible();
  fireEvent.click(form.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ cronExpr: '30 9 * * 1,3,0' });
});

it.each([true, false])('编辑资料将定时切换为 %s 时保留原有表达式、任务内容和补跑设置', async cronEnabled => {
  const current = { id: 'garden', cronEnabled: !cronEnabled, cronExpr: '15 7 * * *',
    cronPrompt: '发送早报', cronCatchUpEnabled: false };
  const fetcher = showProfile(current, { 'PATCH /api/agents/garden': agent({ ...current, cronEnabled }) });
  fireEvent.click(screen.getByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog', { name: '编辑 Agent 资料' }));
  if (cronEnabled) fireEvent.click(form.getByLabelText('启用定时'));
  expect(form.getByLabelText('启用定时')).toBeChecked();
  expect(form.queryByLabelText('Cron 表达式')).toBeNull();
  expect(form.getByLabelText('重复频率')).toHaveValue('daily');
  expect(form.getByLabelText('执行时间')).toHaveValue('07:15');
  expect(form.getByLabelText('定时任务内容')).toHaveValue(current.cronPrompt);
  expect(form.getByLabelText('休眠错过 12 小时内补跑一次')).not.toBeChecked();
  if (!cronEnabled) fireEvent.click(form.getByLabelText('启用定时'));
  fireEvent.click(form.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ cronEnabled });
});

it('重新启用定时沿用原配置，清空提示词后同步到已打开的设置页', async () => {
  const current = { id: 'garden', cronExpr: '0 8 * * *', cronPrompt: '检查每日进展', cronCatchUpEnabled: false };
  const fetcher = showProfile({ ...current, systemPrompt: '旧提示词' }, {
    'PATCH /api/agents/garden': agent({ ...current, systemPrompt: '', cronEnabled: true }),
  });
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  const settings = within(screen.getByRole('tabpanel', { name: '设置' }));
  await settings.findByRole('option', { name: /跟随默认/ });
  fireEvent.click(screen.getByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog', { name: '编辑 Agent 资料' }));
  fireEvent.change(form.getByLabelText('系统提示词'), { target: { value: '' } });
  fireEvent.click(form.getByLabelText('启用定时'));
  expect(form.getByRole('button', { name: '每天 08:00', pressed: true })).toBeVisible();
  fireEvent.click(form.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({ systemPrompt: '', cronEnabled: true });
  expect(settings.getByLabelText('系统提示词')).toHaveValue('');
  expect(settings.getByLabelText('启用定时')).toBeChecked();
  expect(settings.getByLabelText('定时任务内容')).toHaveValue(current.cronPrompt);
});

it('复杂定时自动进入高级模式，表达式无效时保留草稿且不提交资料', async () => {
  const fetcher = showProfile({ cronEnabled: true, cronExpr: '0 8,20 * * *' }, {});
  fireEvent.click(screen.getByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog', { name: '编辑 Agent 资料' }));
  expect(form.getByLabelText('重复频率')).toHaveDisplayValue('高级（Cron）');
  expect(form.getByLabelText('Cron 表达式')).toHaveValue('0 8,20 * * *');
  fireEvent.change(form.getByLabelText('Cron 表达式'), { target: { value: 'invalid' } });
  fireEvent.click(form.getByRole('button', { name: '保存资料' }));
  expect(await form.findByRole('alert')).toHaveTextContent('Cron 表达式无效，请检查格式或切换为可视化时间设置。');
  expect(form.getByLabelText('Cron 表达式')).toHaveValue('invalid');
  expect(fetcher).not.toHaveBeenCalled();
});

it('取消每周最后一个执行日时保留星期和时间草稿且不提交资料', async () => {
  const fetcher = showProfile({ cronEnabled: true, cronExpr: '15 7 * * 1' }, {});
  fireEvent.click(screen.getByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog', { name: '编辑 Agent 资料' }));
  fireEvent.change(form.getByLabelText('执行时间'), { target: { value: '10:45' } });
  fireEvent.click(form.getByRole('button', { name: '周一', pressed: true }));
  fireEvent.click(form.getByRole('button', { name: '保存资料' }));
  expect(await form.findByRole('alert')).toHaveTextContent('请至少选择一天。');
  expect(form.getByLabelText('重复频率')).toHaveValue('weekly');
  expect(form.getByRole('button', { name: '周一', pressed: false })).toBeVisible();
  expect(form.getByLabelText('执行时间')).toHaveValue('10:45');
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.click(form.getByLabelText('启用定时'));
  fireEvent.click(form.getByLabelText('启用定时'));
  expect(form.getByLabelText('重复频率')).toHaveValue('weekly');
  expect(form.getByRole('button', { name: '周一', pressed: false })).toBeVisible();
  expect(form.getByLabelText('执行时间')).toHaveValue('10:45');
});

it('关闭定时时不让未完成的星期选择清空已保存的计划', async () => {
  const current = { id: 'garden', cronEnabled: true, cronExpr: '15 7 * * 1' };
  const fetcher = showProfile(current, { 'PATCH /api/agents/garden': agent({ ...current, cronEnabled: false }) });
  fireEvent.click(screen.getByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog'));
  fireEvent.click(form.getByRole('button', { name: '周一' }));
  fireEvent.click(form.getByLabelText('启用定时'));
  fireEvent.click(form.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ cronEnabled: false });
});

it('仅查看高级模式后，其他设备的新计划仍会同步且不会被资料修改覆盖', async () => {
  const current = agent({ cronEnabled: true, cronExpr: '0 8 * * *' });
  const updated = { ...current, cronExpr: '15 7 * * *' };
  const fetcher = vi.fn(async (_path: string, _options?: RequestInit) => Response.json(updated));
  vi.stubGlobal('fetch', fetcher);
  const page = (data: Agent) => <AgentProfile agent={data} onAgent={vi.fn()} runs={[]}>主页动态</AgentProfile>;
  const { rerender } = render(page(current));
  fireEvent.click(screen.getByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog'));
  fireEvent.change(form.getByLabelText('重复频率'), { target: { value: 'custom' } });
  expect(form.getByLabelText('Cron 表达式')).toHaveValue(current.cronExpr);
  expect(form.getByRole('button', { name: '保存资料' })).toBeDisabled();
  rerender(page(updated));
  expect(form.getByLabelText('执行时间')).toHaveValue('07:15');
  fireEvent.change(form.getByLabelText('简介'), { target: { value: '每日简报' } });
  fireEvent.click(form.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ bio: '每日简报' });
});

it('首次启用定时后直接保存每天 08:00 的默认计划', async () => {
  const changes = { cronEnabled: true, cronExpr: '0 8 * * *' };
  const fetcher = showProfile({}, { 'PATCH /api/agents/garden': agent({ id: 'garden', ...changes }) });
  fireEvent.click(screen.getByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog'));
  fireEvent.click(form.getByLabelText('启用定时'));
  expect(form.getByText(/下次运行/)).toBeVisible();
  fireEvent.click(form.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual(changes);
});

it('设置页按月调整归档 Agent 的计划，提示恢复后运行并校验执行时间', async () => {
  const current = agent({ id: 'garden', lifecycleStatus: 'archived', cronEnabled: true, cronExpr: '15 7 * * *' });
  const fetcher = showProfile(current, { 'PATCH /api/agents/garden': { ...current, cronExpr: '15 7 31 * *' } });
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  await screen.findByRole('option', { name: /跟随默认/ });
  fireEvent.change(screen.getByLabelText('重复频率'), { target: { value: 'monthly' } });
  expect(screen.getByLabelText('每月日期')).toHaveDisplayValue('1 号');
  fireEvent.change(screen.getByLabelText('每月日期'), { target: { value: '31' } });
  expect(screen.getByText(/每月 31 号 07:15/)).toBeVisible();
  expect(screen.getByText(/恢复活跃后才会按时运行/)).toBeVisible();
  expect(screen.queryByText(/下次运行/)).toBeNull();
  fireEvent.change(screen.getByLabelText('执行时间'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  expect(screen.getByRole('alert')).toHaveTextContent('请按 HH:MM 格式选择执行时间。');
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PATCH')).toBe(false);
  fireEvent.change(screen.getByLabelText('执行时间'), { target: { value: '07:15' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body)).cronExpr).toBe('15 7 31 * *');
});

it('Agent 主页展示模型、推理和速度，切回跟随默认时清除三个覆盖项', async () => {
  const updated = agent({ id: 'garden', adapterType: 'codex_cli', workspacePath: 'E:/garden' });
  const fetcher = showProfile({ adapterConfig: { model: 'pro', reasoningEffort: 'ultra', serviceTier: 'fast' } },
    { 'PATCH /api/agents/garden': updated });
  expect(screen.getByText('pro · ultra · 极速')).toBeVisible();
  expect(screen.getByRole('link', { name: '私聊' })).toHaveAttribute('href', '/chat/garden');
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  await screen.findByRole('option', { name: /跟随默认（pro）/ });
  expect(screen.queryByLabelText('分类')).toBeNull();
  expect(screen.getByLabelText('模型')).toHaveValue('pro');
  fireEvent.change(screen.getByLabelText('模型'), { target: { value: '' } });
  for (const name of ['推理档位', '速度档位']) {
    fireEvent.click(within(screen.getByRole('group', { name })).getByRole('button', { name: '跟随默认' }));
  }
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body)).adapterConfig)
    .toEqual({ providerId: 'codex', model: null, reasoningEffort: null, serviceTier: null });
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).not.toHaveProperty('category');
  expect(screen.queryByText('pro · ultra · 极速')).toBeNull();
});

it('编辑设置可以指定模型与标准速度，保存后按最新的配置展示摘要', async () => {
  const fetcher = showProfile({}, {
    'PATCH /api/agents/garden': agent({ id: 'garden', adapterType: 'codex_cli', workspacePath: 'E:/garden',
      adapterConfig: { model: 'pro', reasoningEffort: 'high', serviceTier: 'default' } }),
  });
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  await screen.findByRole('option', { name: /跟随默认（pro）/ });
  fireEvent.change(screen.getByLabelText('模型'), { target: { value: 'pro' } });
  fireEvent.click(screen.getByRole('button', { name: 'high' }));
  fireEvent.click(screen.getByRole('button', { name: '标准' }));
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  expect(await screen.findByText('pro · high · 标准')).toBeVisible();
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body)).adapterConfig)
    .toEqual({ providerId: 'codex', model: 'pro', reasoningEffort: 'high', serviceTier: 'default' });
  fireEvent.click(screen.getByRole('button', { name: '极速 Fast' }));
  expect(screen.queryByText('设置已保存')).toBeNull();
});

it('保存自定义模型后，其他设备切回目录内模型会退出自定义输入', async () => {
  const current = agent({ adapterType: 'codex_cli', workspacePath: 'E:/garden' });
  const saved = { ...current, adapterConfig: { model: 'custom-v2' } };
  const fetcher = vi.fn(async (path: string, _options?: RequestInit) =>
    Response.json(path.startsWith('/api/models?') ? catalog : saved));
  vi.stubGlobal('fetch', fetcher);
  const page = (data: Agent) => <AgentProfile agent={data} onAgent={vi.fn()} runs={[]}>主页动态</AgentProfile>;
  const { rerender } = render(page(current));
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  await screen.findByRole('option', { name: /Lite/ });
  const custom = screen.getByRole<HTMLOptionElement>('option', { name: '自定义模型 ID…' });
  fireEvent.change(screen.getByLabelText('模型'), { target: { value: custom.value } });
  fireEvent.change(screen.getByLabelText('自定义模型 ID'), { target: { value: 'custom-v2' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body)).adapterConfig).toEqual({ providerId: 'codex', model: 'custom-v2' });
  rerender(page(saved));
  expect(screen.getByLabelText('自定义模型 ID')).toHaveValue('custom-v2');
  rerender(page({ ...current, adapterConfig: { model: 'lite' } }));
  expect(screen.getByLabelText('模型')).toHaveValue('lite');
  expect(screen.queryByLabelText('自定义模型 ID')).toBeNull();
});

it('未知模型展示原始 ID，切换模型时一起移除不兼容的档位', async () => {
  const fetcher = showProfile({ adapterConfig: { model: 'legacy', reasoningEffort: 'ultra', serviceTier: 'fast' } },
    { 'PATCH /api/agents/garden': agent({ adapterType: 'codex_cli', workspacePath: 'E:/garden', adapterConfig: { model: 'lite' } }) });
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  await screen.findByRole('option', { name: /Lite/ });
  expect(screen.getByLabelText('自定义模型 ID')).toHaveValue('legacy');
  fireEvent.change(screen.getByLabelText('模型'), { target: { value: 'lite' } });
  expect(screen.queryByText('速度档位')).toBeNull();
  expect(screen.queryByRole('button', { name: 'ultra' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body)).adapterConfig)
    .toEqual({ providerId: 'codex', model: 'lite', reasoningEffort: null, serviceTier: null });
});

it('编辑简介时同步其他设备的新模型并避免回写未修改的档位', async () => {
  const current = agent({ adapterType: 'codex_cli', workspacePath: 'E:/garden', adapterConfig: { model: 'lite' } });
  const latest = { ...current, adapterConfig: { model: 'pro', reasoningEffort: 'high' as const } };
  const fetcher = vi.fn(async (path: string, _options?: RequestInit) =>
    Response.json(path.startsWith('/api/models?') ? catalog : latest));
  vi.stubGlobal('fetch', fetcher);
  const page = (data: Agent) => <AgentProfile agent={data} onAgent={vi.fn()} runs={[]}>主页动态</AgentProfile>;
  const { rerender } = render(page(current));
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  await screen.findByRole('option', { name: /Lite/ });
  fireEvent.change(screen.getByLabelText('简介'), { target: { value: '整理每日简报' } });
  rerender(page(latest));
  expect(screen.queryByLabelText('分类')).toBeNull();
  expect(screen.getByLabelText('模型')).toHaveValue('pro');
  expect(screen.getByRole('button', { name: 'high' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body)).adapterConfig).toEqual({ providerId: 'codex' });
});

const isolated = {
  worktreeEnabled: true, worktreePath: 'E:/data/worktrees/garden',
  worktreeBranch: 'tasks/garden', worktreeBaseRef: 'main',
};
const status: WorktreeStatus = {
  enabled: true, exists: true, worktreePath: isolated.worktreePath, executionPath: isolated.worktreePath,
  repoPath: 'E:/garden', branch: 'tasks/garden', baseRef: 'main', dirtyFilesCount: 2, aheadCount: 1,
  merged: false, diffStat: 'shared.txt | 2 +-', diff: '-old\n+garden',
};

it.each([
  ['claude_code', undefined, 'Claude Code'], ['codex_cli', undefined, 'Codex'], ['pi_rpc', 'pi', 'Pi'],
  ['acp', 'kimi_code', 'Kimi Code'], ['acp', 'codebuddy', 'CodeBuddy'], ['acp', 'antigravity', 'Antigravity'],
] as const)('主页按绑定展示本地工具 %s / %s', (adapterType, providerId, label) => {
  showProfile({ adapterType, adapterConfig: { providerId } }, {});
  expect(screen.getByText(label)).toBeVisible();
  expect(screen.queryByRole('button', { name: /终端|Token/ })).toBeNull();
  expect(screen.queryByText(/外部接入|通用 ACP/)).toBeNull();
});

it('展示 WSL 工具与待审批任务，编辑简介时只传工具绑定，不重发启动命令', async () => {
  const current = agent({ id: 'garden', adapterType: 'acp', workspacePath: '/home/user/proj',
    adapterConfig: { providerId: 'antigravity', wslDistro: 'Ubuntu-24.04', command: 'agy', args: ['acp'] },
    sessionRef: 'existing-session', runtimeStatus: 'awaiting_approval' });
  const fetcher = vi.fn(async (path: string, _options?: RequestInit) => Response.json(
    path === '/api/models?providerId=antigravity&wslDistro=Ubuntu-24.04'
      ? { adapterType: 'acp', providerId: 'antigravity', source: 'live_probe', models: [] } : current));
  vi.stubGlobal('fetch', fetcher);
  const page = (finishedAt: string | null) => <AgentProfile agent={current} onAgent={vi.fn()}
    runs={[{ ...run, status: 'awaiting_approval', postId: 'p1', triggerCommentId: 'c1', finishedAt }]}>主页动态</AgentProfile>;
  const { rerender } = render(page(null));
  expect(screen.getByText('Antigravity · WSL Ubuntu-24.04')).toBeVisible();
  expect(screen.getByRole('button', { name: '汇报进度' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '中止当前任务' })).toBeEnabled();
  expect(screen.getByRole('link', { name: '查看审批' })).toHaveAttribute('href', '/posts/p1#comment-c1');
  rerender(page(time));
  expect(screen.queryByRole('button', { name: '中止当前任务' })).toBeNull();
  expect(screen.queryByRole('link', { name: '查看审批' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  fireEvent.change(screen.getByLabelText('简介'), { target: { value: '调整简介' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  const input = JSON.parse(String(fetcher.mock.calls.find(([, request]) => request?.method === 'PATCH')?.[1]?.body));
  expect(input.adapterConfig).toEqual({ providerId: 'antigravity', wslDistro: 'Ubuntu-24.04' });
  expect(input).not.toHaveProperty('sessionRef');
});

it('编辑无法识别的旧工具时，不清空原来的模型或启动设置', async () => {
  const current = agent({ id: 'garden', adapterType: 'acp', adapterConfig: {
    command: 'local-tool', args: ['--stdio'], model: 'custom', reasoningEffort: 'high',
  } });
  const fetcher = showProfile(current, { 'PATCH /api/agents/garden': current });
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  expect(screen.getByText(/保留原有模型设置/)).toBeVisible();
  fireEvent.change(screen.getByLabelText('简介'), { target: { value: '调整简介' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  const input = JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body));
  expect(input.bio).toBe('调整简介');
  expect(input).not.toHaveProperty('adapterConfig');
});

it('编辑旧版 WSL 挂载目录时，禁用开关但保留已有的隔离状态', async () => {
  const current = agent({ ...isolated, id: 'garden', adapterType: 'codex_cli', workspacePath: '/mnt/e/garden',
    adapterConfig: { providerId: 'codex', wslDistro: 'Ubuntu' } });
  const fetcher = showProfile(current, {
    'GET /api/models?providerId=codex&wslDistro=Ubuntu': catalog,
    'GET /api/agents/garden/worktree': status,
    'PATCH /api/agents/garden': current,
  });
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  await screen.findByText('2 个未提交改动');
  const toggle = screen.getByLabelText('启用独立 Git Worktree 分支目录');
  expect(toggle).toBeDisabled();
  expect(toggle).toBeChecked();
  fireEvent.change(screen.getByLabelText('简介'), { target: { value: '调整简介' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).not.toHaveProperty('worktreeEnabled');
});

it('预览分支差异并复制合并命令，清理工作区遇到未合并改动时须再次确认', async () => {
  const user = userEvent.setup();
  const fetcher = showProfile(isolated, {
    'GET /api/agents/garden/worktree': status,
    'POST /api/agents/garden/worktree/cleanup': agent({ id: 'garden', adapterType: 'codex_cli', workspacePath: 'E:/garden' }),
  });
  expect(screen.getByText('分支: tasks/garden')).toBeVisible();
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  expect(screen.getByRole('heading', { name: 'Git Worktree 隔离工作区' })).toBeVisible();
  expect(await screen.findByText('2 个未提交改动')).toBeVisible();
  expect(screen.getByText('领先基准 1 个提交')).toBeVisible();
  expect(screen.getByText('tasks/garden ← main')).toBeVisible();
  expect(screen.getByText(isolated.worktreePath)).toBeVisible();
  expect(screen.queryByLabelText('分支名（选填）')).toBeNull();
  await user.click(screen.getByRole('button', { name: '复制目录' }));
  expect(await navigator.clipboard.readText()).toBe(isolated.worktreePath);
  expect(screen.getByText('git merge tasks/garden')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '复制合并命令' }));
  expect(await navigator.clipboard.readText()).toBe('git merge tasks/garden');
  expect(screen.queryByText('+garden')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /分支差异/ }));
  expect(screen.getByText('shared.txt | 2 +-')).toBeVisible();
  expect(screen.getByText('+garden')).toBeVisible();
  fetcher.mockResolvedValueOnce(Response.json({
    error: 'Worktree 还有未提交改动或未合并提交，请先合并，或确认强制清理', code: 'WORKTREE_UNSAFE',
  }, { status: 409 }));
  fireEvent.click(screen.getByRole('button', { name: '清理 Worktree' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('未合并提交');
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({ force: false, deleteBranch: false });
  const force = screen.getByRole('button', { name: '强制清理 Worktree' });
  expect(force).toBeDisabled();
  fireEvent.click(screen.getByLabelText('同时删除分支'));
  fireEvent.click(screen.getByLabelText(/确认强制清理/));
  fireEvent.click(force);
  await waitFor(() => expect(screen.queryByText('分支: tasks/garden')).toBeNull());
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({ force: true, deleteBranch: true });
  expect(screen.queryByText('Git Worktree 隔离工作区')).toBeNull();
  expect(screen.getByLabelText('启用独立 Git Worktree 分支目录')).not.toBeChecked();
});

it('可刷新缺失的隔离目录，任务冲突时不提供强制清理选项', async () => {
  const fetcher = showProfile(isolated, {
    'GET /api/agents/garden/worktree': { ...status, exists: false, executionPath: null, dirtyFilesCount: 0,
      aheadCount: 0, merged: true, diff: '', diffStat: '' },
  });
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  expect(await screen.findByText('目录缺失')).toBeVisible();
  fetcher.mockResolvedValueOnce(Response.json({
    ...status, dirtyFilesCount: 0, aheadCount: 0, merged: false, diff: '', diffStat: '',
  }));
  fireEvent.click(screen.getByRole('button', { name: /刷新/ }));
  expect(await screen.findByText('工作区干净')).toBeVisible();
  expect(screen.getByText('无法确认合并状态')).toBeVisible();
  fetcher.mockResolvedValueOnce(Response.json({ error: '请先完成任务' }, { status: 409 }));
  fireEvent.click(screen.getByRole('button', { name: '清理 Worktree' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('请先完成任务');
  expect(screen.queryByLabelText(/确认强制清理/)).toBeNull();
});

it('已有会话开启隔离时只提交新分支，后续编辑不会重放会话或覆盖工作区字段', async () => {
  const current = agent({ id: 'garden', adapterType: 'codex_cli', workspacePath: 'E:/garden', sessionRef: 'original' });
  const branch = "tasks/garden;it's-safe";
  const fetcher = showProfile(current, {
    'PATCH /api/agents/garden': { ...current, ...isolated, sessionRef: null, worktreeBranch: branch },
    'GET /api/agents/garden/worktree': { ...status, branch },
  });
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  fireEvent.click(screen.getByLabelText('启用独立 Git Worktree 分支目录'));
  expect(screen.getByText(/切换到独立目录后将开启新对话/)).toBeVisible();
  fireEvent.change(screen.getByLabelText('分支名（选填）'), { target: { value: branch } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  expect(await screen.findByText("git merge 'tasks/garden;it''s-safe'")).toBeVisible();
  const firstPatch = JSON.parse(String(fetcher.mock.calls.find(([, options]) => options?.method === 'PATCH')?.[1]?.body));
  expect(firstPatch).toMatchObject({ worktreeEnabled: true, worktreeBranch: branch, workspacePath: 'E:/garden' });
  expect(firstPatch).not.toHaveProperty('sessionRef');
  fireEvent.change(screen.getByLabelText('简介'), { target: { value: '修改简介' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  const secondPatch = JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body));
  expect(secondPatch.bio).toBe('修改简介');
  expect(Object.keys(secondPatch).some(key => key.startsWith('worktree'))).toBe(false);
});

it('切换仓库但分支同名时不复用原仓库的状态和差异', async () => {
  const current = agent({ id: 'garden', adapterType: 'codex_cli', workspacePath: 'E:/garden', ...isolated });
  const routes = {
    'GET /api/agents/garden/worktree': status,
    'PATCH /api/agents/garden': { ...current, workspacePath: 'E:/other' },
  };
  showProfile(current, routes);
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  expect(await screen.findByText('2 个未提交改动')).toBeVisible();
  routes['GET /api/agents/garden/worktree'] = { ...status, dirtyFilesCount: 0, aheadCount: 0, merged: true, diff: '', diffStat: '' };
  fireEvent.change(screen.getByLabelText('工作目录'), { target: { value: 'E:/other' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  expect(await screen.findByText('工作区干净')).toBeVisible();
  expect(screen.queryByRole('button', { name: /分支差异/ })).toBeNull();
});

it('主页保留完整的工作目录，分页时注明统计范围', () => {
  const workspacePath = 'E:/项目/Z/每日简报';
  const current = agent({ adapterType: 'codex_cli', workspacePath, bio: '整理每日简报' });
  const page = (hasMore: boolean) => <AgentProfile agent={current} runs={[]} onAgent={vi.fn()}
    metrics={{ posts: 8, comments: 12, hasMore }}>主页动态</AgentProfile>;
  const { rerender } = render(page(true));
  expect(screen.getByTitle(workspacePath)).toHaveTextContent(workspacePath);
  expect(screen.getByText('整理每日简报')).toBeVisible();
  const summary = screen.getByRole('group', { name: '动态统计' });
  expect(summary).toHaveTextContent(/8\s*动态/);
  expect(summary).toHaveTextContent(/12\s*评论/);
  expect(summary).toHaveTextContent('仅统计已加载内容');
  rerender(page(false));
  expect(summary).not.toHaveTextContent('仅统计已加载内容');
});

it('主页可中止任务、请求汇报，归档后隐藏汇报入口', async () => {
  const idle = agent({ id: 'garden', adapterType: 'codex_cli', workspacePath: 'E:/garden', runtimeStatus: 'idle' });
  const fetcher = showProfile({ runtimeStatus: 'running' }, {
    'POST /api/agents/garden/stop': idle,
    'POST /api/agents/garden/report': { ...run, status: 'queued', triggerType: 'progress_report' },
    'POST /api/agents/garden/lifecycle': { ...idle, lifecycleStatus: 'archived' },
  });
  expect(screen.getByText('主页动态')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '中止当前任务' }));
  await waitFor(() => expect(screen.queryByText('中止当前任务')).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: '汇报进度' }));
  expect(await screen.findByText(/汇报任务已/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '归档' }));
  await waitFor(() => expect(screen.queryByText('汇报进度')).not.toBeInTheDocument());
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({ status: 'archived' });
});

it('任务仍在运行时不会提示中止成功', async () => {
  const running = agent({ id: 'garden', runtimeStatus: 'running' });
  showProfile(running, { 'POST /api/agents/garden/stop': running });
  fireEvent.click(screen.getByRole('button', { name: '中止当前任务' }));
  expect(await screen.findByRole('status')).toHaveTextContent(/仍在运行/);
});

it('按对话段展示历史消息和附件，保留静默及出错记录', async () => {
  showProfile({ segmentIndex: 2 }, {
    'GET /api/agents/garden/turns': [turn, {
      ...turn, id: 'turn2', segmentIndex: 2, role: 'assistant', content: '整理好了',
      attachments: [{ id: 'file', ownerType: 'post', ownerId: 'post', storedRelPath: 'a.txt',
        mimeType: 'text/plain', sizeBytes: 5, createdAt: time, isImage: false, localSourcePath: null,
        originalName: '简报.txt', url: '/api/uploads/file' }],
    }],
    'GET /api/agents/garden/runs': [run, { ...run, id: 'failed', status: 'failed', errorMessage: '连接超时' }],
  });
  fireEvent.click(screen.getByRole('tab', { name: '绑定对话' }));
  expect(await screen.findByRole('heading', { name: '第 1 段对话' })).toBeVisible();
  expect(screen.getByRole('heading', { name: '第 2 段对话' })).toBeVisible();
  expect(screen.getByText('今天有哪些更新？')).toBeVisible();
  expect(screen.getByText('整理好了')).toBeVisible();
  expect(screen.getByText('简报.txt')).toBeVisible();
  expect(screen.getByText('无实质变化（已静默）')).toBeVisible();
  expect(screen.getByText('连接超时')).toBeVisible();
});

it('实时步骤变化不重复请求对话，执行结束才重新读取历史', async () => {
  const currentAgent = agent({ id: 'garden' });
  const active: AgentRun = { ...run, status: 'running', currentStep: '检索中' };
  const fetcher = vi.fn(async (path: string) => Response.json(path.endsWith('/runs') ? [active] : [turn]));
  vi.stubGlobal('fetch', fetcher);
  const page = (runs: AgentRun[]) => <AgentProfile agent={currentAgent} onAgent={vi.fn()} runs={runs}>
    主页动态
  </AgentProfile>;
  const { rerender } = render(page([active]));
  fireEvent.click(screen.getByRole('tab', { name: '绑定对话' }));
  expect(await screen.findByText('检索中')).toBeVisible();
  rerender(page([{ ...active, currentStep: '总结中' }]));
  expect(screen.getByText('总结中')).toBeVisible();
  expect(fetcher).toHaveBeenCalledTimes(2);
  rerender(page([]));
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(4));
});

it('取消切段保留当前对话，确认后更新段数并显示摘要', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const fetcher = showProfile({}, {
    'POST /api/agents/garden/rollover': agent({ id: 'garden', segmentIndex: 2, rolloverSummary: '已完成排版' }),
  });
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  const rollover = screen.getByRole('button', { name: '压缩总结并开启新对话段' });
  fireEvent.click(rollover);
  expect(confirm).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls.some(([path]) => path.endsWith('/rollover'))).toBe(false);
  fireEvent.click(rollover);
  expect(await screen.findByText('已完成排版')).toBeVisible();
  expect(screen.getByText('第 2 段对话')).toBeVisible();
});
