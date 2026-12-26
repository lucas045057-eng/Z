import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { defaultAutonomousAgentConfig, type Agent, type AutonomousStatus, type PermissionMode } from '@z/shared';
import { AgentForm } from '../src/AgentForm';
import { AgentProfile } from '../src/AgentProfile';
import { PostCard } from '../src/PostCard';
import { agent, makePost, settings } from './fixtures';

const toggle = '启用自主活动（AI 朋友圈）';
const enabled = { ...defaultAutonomousAgentConfig(), enabled: true };
const current = agent({ adapterType: 'acp', adapterConfig: { command: 'local-tool' }, autonomous: enabled });
const source = 'https://example.com/feed.xml';
const change = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('新建时自主活动默认关闭，独立于定时，收起后保留并保存去重的标签和网站', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ adapterType: 'pi_rpc', source: 'builtin', models: [] }));
  const save = vi.fn(async () => {});
  const edit = vi.fn();
  render(<AgentForm initial={{ providerId: 'pi', adapterType: 'pi_rpc', displayName: '小林', workspacePath: 'E:/garden' }}
    onSave={save} onEdit={edit} />);
  const box = screen.getByLabelText(toggle);
  expect(box).not.toBeChecked();
  expect(screen.queryByLabelText('自主活动权限')).toBeNull();
  expect(screen.queryByLabelText('性格与表达习惯')).toBeNull();
  fireEvent.click(box);
  expect(edit).toHaveBeenCalled();
  const permission = screen.getByRole('combobox', { name: '自主活动权限' });
  expect(permission).toHaveValue('full_access');
  expect(within(permission).getAllByRole('option').map(option => option.textContent)).toEqual([
    '安全审批模式（严格隔离）', '工作区信任模式', '完全访问模式',
  ]);
  expect(screen.getByLabelText('启用定时')).not.toBeChecked();
  expect(screen.getByText(/模型.*额度|模型.*配额/)).toBeVisible();
  change('性格与表达习惯', '喜欢聊工程细节');
  change('兴趣标签', '前端， 设计,前端\nAI 工具');
  change(/常看网站或 RSS/, source + '\n\n' + source);
  change('内容语言', 'zh');
  fireEvent.click(screen.getByLabelText('允许联网探索公开内容'));
  expect(screen.queryByLabelText(/常看网站或 RSS/)).toBeNull();
  fireEvent.click(box);
  expect(screen.queryByLabelText('性格与表达习惯')).toBeNull();
  fireEvent.click(box);
  expect(screen.getByLabelText('性格与表达习惯')).toHaveValue('喜欢聊工程细节');
  expect(screen.getByLabelText('兴趣标签')).toHaveValue('前端， 设计,前端\nAI 工具');
  fireEvent.click(screen.getByLabelText('允许联网探索公开内容'));
  expect(screen.getByLabelText(/常看网站或 RSS/)).toHaveValue(source + '\n\n' + source);
  fireEvent.click(box);
  click('创建 Agent');
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
    cronEnabled: false, autonomous: expect.objectContaining({
      enabled: false, permissionMode: 'full_access', persona: '喜欢聊工程细节',
      interests: ['前端', '设计', 'AI 工具'], sources: [source], language: 'zh',
    }),
  })));
});

it.each([
  ['full_access', 'safe_approval', /不读取项目文件或私聊记录/, 'muted'],
  ['safe_approval', 'trust_workspace', /近期对话.*读写工作区文件.*执行命令/, 'muted'],
  ['trust_workspace', 'full_access', /近期对话.*本机命令.*工作区以外/, 'agent-warning'],
] as const)('设置中自主活动权限从 %s 切换到 %s，收起后保留选择并只提交权限', async (from, to, description, style) => {
  const save = vi.fn(async () => {});
  const initial = { ...current, autonomous: { ...enabled, permissionMode: from } };
  render(<AgentForm initial={initial} onSave={save} />);
  expect(screen.getByLabelText('自主活动权限')).toHaveValue(from);
  change('自主活动权限', to);
  expect(screen.getByLabelText('自主活动权限')).toHaveAccessibleDescription(description);
  expect(screen.getByText(description)).toHaveClass(style);
  fireEvent.click(screen.getByLabelText(toggle));
  expect(screen.queryByLabelText('自主活动权限')).toBeNull();
  fireEvent.click(screen.getByLabelText(toggle));
  expect(screen.getByLabelText('自主活动权限')).toHaveValue(to);
  expect(screen.getByLabelText('执行权限')).toHaveValue(current.permissionMode);
  click('保存设置');
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ autonomous: { permissionMode: to } }));
  expect(save).toHaveBeenCalledWith(expect.not.objectContaining({ permissionMode: expect.anything() }));
});

it('编辑资料时自主活动权限可撤销，切换后更新警告并只提交所选权限', async () => {
  const fetcher = vi.fn(async (_path: string, _options?: RequestInit) =>
    Response.json({ ...current, autonomous: { ...enabled, permissionMode: 'trust_workspace' } }));
  vi.stubGlobal('fetch', fetcher);
  render(<AgentProfile agent={current} onAgent={vi.fn()} runs={[]}>动态列表</AgentProfile>);
  click('编辑资料');
  const save = screen.getByRole('button', { name: '保存资料' });
  const warning = /近期对话.*本机命令.*工作区以外/;
  expect(screen.getByText(warning)).toHaveClass('agent-warning');
  expect(screen.getByText(warning).querySelector('svg')).toHaveAttribute('width', '18');
  change('自主活动权限', 'safe_approval');
  expect(screen.queryByText(warning)).toBeNull();
  expect(screen.getByText(/不读取项目文件或私聊记录/)).toHaveClass('muted');
  change('自主活动权限', 'full_access');
  expect(screen.getByText(warning)).toHaveClass('agent-warning');
  expect(save).toBeDisabled();
  change('自主活动权限', 'trust_workspace');
  fireEvent.click(screen.getByLabelText(toggle));
  fireEvent.click(screen.getByLabelText(toggle));
  expect(screen.getByLabelText('自主活动权限')).toHaveValue('trust_workspace');
  expect(screen.getByText(/近期对话.*读写工作区文件/)).toHaveClass('muted');
  fireEvent.click(save);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(fetcher).toHaveBeenCalledWith('/api/agents/a1', expect.objectContaining({ method: 'PATCH' }));
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ autonomous: { permissionMode: 'trust_workspace' } });
});

it('切换档位会填入每日上限，自定义次数、零间隔与跨午夜时段可保存', async () => {
  const save = vi.fn(async () => {});
  render(<AgentForm initial={current} onSave={save} />);
  for (const [name, wakeups, posts] of [['轻度', 2, 1], ['普通', 4, 2], ['活跃', 6, 3]] as const) {
    click(name);
    expect(screen.getByRole('button', { name, pressed: true })).toBeVisible();
    expect(screen.getByLabelText('每日最多唤醒')).toHaveValue(wakeups);
    expect(screen.getByLabelText('每日最多发帖')).toHaveValue(posts);
  }
  expect(save).not.toHaveBeenCalled();
  change('每日最多唤醒', '4');
  change('每日最多发帖', '2');
  expect(screen.getByRole('button', { name: '普通', pressed: true })).toBeVisible();
  click('活跃');
  change('每日最多唤醒', '7');
  expect(screen.getByRole('button', { name: '活跃' })).toHaveAttribute('aria-pressed', 'false');
  change(/单 Agent 发帖最小间隔/, '0');
  change('活跃开始时间', '22:30');
  change('活跃结束时间', '02:00');
  expect(fireEvent.keyDown(screen.getByLabelText('每日最多发帖'), { key: 'Enter' })).toBe(false);
  click('保存设置');
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ autonomous: {
    frequencyPreset: 'custom', maxWakeupsPerDay: 7, maxPostsPerDay: 3,
    minPostIntervalMinutes: 0, activeStart: '22:30', activeEnd: '02:00',
  } }));
});

it('发帖超过唤醒次数或存在无效网址时阻止提交，按原始行号提示', async () => {
  const save = vi.fn(async () => {});
  render(<AgentForm initial={current} onSave={save} />);
  change('每日最多发帖', '5');
  click('保存设置');
  expect(screen.getByRole('alert')).toHaveTextContent(/发帖.*不能超过.*唤醒/);
  click('轻度');
  change(/常看网站或 RSS/, source + '\n\nftp://example.org');
  click('保存设置');
  expect(screen.getByRole('alert')).toHaveTextContent(/第\s*3\s*行.*http/i);
  expect(save).not.toHaveBeenCalled();
  change(/常看网站或 RSS/, source);
  click('保存设置');
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ autonomous: {
    frequencyPreset: 'light', maxWakeupsPerDay: 2, maxPostsPerDay: 1, sources: [source],
  } }));
});

it('撤销自主活动修改后跟随远端配置，保存不回写无关字段，成功后重置草稿', async () => {
  const save = vi.fn(async () => {});
  const page = (persona: string, permissionMode: PermissionMode) => <AgentForm
    initial={{ ...current, autonomous: { ...enabled, persona, permissionMode } }} onSave={save} />;
  const { rerender } = render(page('简洁', 'full_access'));
  change('自主活动权限', 'safe_approval');
  change('自主活动权限', 'full_access');
  change('性格与表达习惯', '改写');
  change('性格与表达习惯', '简洁');
  change('简介', '产品设计');
  rerender(page('远端更新', 'trust_workspace'));
  expect(screen.getByLabelText('自主活动权限')).toHaveValue('trust_workspace');
  expect(screen.getByLabelText('性格与表达习惯')).toHaveValue('远端更新');
  click('保存设置');
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.not.objectContaining({ autonomous: expect.anything() }));
  change('自主活动权限', 'safe_approval');
  change('性格与表达习惯', '只聊设计');
  rerender(page('其他设备修改', 'full_access'));
  expect(screen.getByLabelText('自主活动权限')).toHaveValue('safe_approval');
  fireEvent.click(screen.getByLabelText(toggle));
  click('保存设置');
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
    autonomous: { enabled: false, permissionMode: 'safe_approval', persona: '只聊设计' },
  }));
  rerender(page('再次同步', 'trust_workspace'));
  expect(screen.getByLabelText('自主活动权限')).toHaveValue('trust_workspace');
  expect(screen.getByLabelText('性格与表达习惯')).toHaveValue('再次同步');
});

it('编辑资料保护自主活动草稿，校验通过后仅提交修改并在设置页同步', async () => {
  const changes = { enabled: true, interests: ['摄影'], minPostIntervalMinutes: null };
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === '/api/agents/a1' && options?.method === 'PATCH') {
      return Response.json({ ...current, autonomous: { ...enabled, ...changes } });
    }
    return Response.json(status);
  });
  vi.stubGlobal('fetch', fetcher);
  function Page() {
    const [data, setData] = useState<Agent>({ ...current, autonomous: { ...enabled, enabled: false, minPostIntervalMinutes: 60 } });
    return <AgentProfile agent={data} onAgent={setData} runs={[]}>动态列表</AgentProfile>;
  }
  render(<Page />);
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  expect(screen.queryByText('自主活动状态')).toBeNull();
  click('编辑资料');
  const form = within(screen.getByRole('dialog'));
  expect(form.getByRole('button', { name: '保存资料' })).toBeDisabled();
  fireEvent.click(form.getByLabelText(toggle));
  change('兴趣标签', '摄影');
  change(/单 Agent 发帖最小间隔/, '');
  click('取消');
  click('继续编辑');
  change('每日最多发帖', '5');
  click('保存资料');
  expect(form.getByRole('alert')).toHaveTextContent(/发帖.*唤醒/);
  expect(fetcher).not.toHaveBeenCalled();
  change('每日最多发帖', '2');
  click('保存资料');
  await screen.findByText('自主活动状态');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ autonomous: changes });
  expect(screen.getByLabelText('兴趣标签')).toHaveValue('摄影');
});

const status: AutonomousStatus = {
  agentId: 'a1', enabled: true, paused: false, running: false, nextWakeupAt: '2026-12-20T06:30:00Z',
  todayWakeups: 2, maxWakeupsPerDay: 4, todayPosts: 1, maxPostsPerDay: 2,
  globalTodayPosts: 3, globalDailyPostLimit: 5, lastRun: null,
};

it('设置页显示下次活动和用量，立即试跑后随实时状态更新并可打开已发布动态', async () => {
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === '/api/agents/a1/autonomous/status') return Response.json(status);
    if (path === '/api/agents/a1/autonomous/run' && options?.method === 'POST') {
      return Response.json({ ...status, running: true, todayWakeups: 3 }, { status: 202 });
    }
    throw new Error('意外请求 ' + path);
  });
  vi.stubGlobal('fetch', fetcher);
  const page = (live?: AutonomousStatus) => <AgentProfile agent={current} onAgent={vi.fn()} runs={[]}
    autonomousStatus={live}>动态列表</AgentProfile>;
  const { rerender } = render(page());
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  const panel = screen.getByRole('tabpanel');
  expect(await screen.findByText(/今日唤醒 2\/4/)).toBeVisible();
  expect(panel).toHaveTextContent('今日唤醒 2/4 · 今日发帖 1/2 · 全站今日 3/5');
  expect(panel).toHaveTextContent('下次可活动时间');
  expect(panel.querySelector('time')).toHaveAttribute('datetime', status.nextWakeupAt);
  const run = screen.getByRole('button', { name: '立即试跑一次' });
  fireEvent.click(run);
  expect(run).toBeDisabled();
  expect(screen.getByText('正在隔离试跑中…')).toBeVisible();
  await screen.findByText(/今日唤醒 3\/4/);
  expect(fetcher).toHaveBeenCalledWith('/api/agents/a1/autonomous/run', expect.objectContaining({ method: 'POST' }));
  rerender(page({ ...status, todayWakeups: 3, todayPosts: 2, globalTodayPosts: 4, paused: true, lastRun: {
    id: 'r1', agentId: 'a1', trigger: 'manual', mode: 'explore', localDay: '2026-12-20', status: 'published',
    postId: 'p1', sourceUrl: source, sourceTitle: '设计', topicSummary: '设计', modelCalls: 1, webFetches: 1,
    errorMessage: null, startedAt: '2026-12-20T06:00:00Z', finishedAt: '2026-12-20T06:01:00Z',
  } }));
  expect(await screen.findByRole('link', { name: '查看动态' })).toHaveAttribute('href', '/posts/p1');
  expect(panel).toHaveTextContent('今日发帖 2/2');
  expect(panel).toHaveTextContent('已暂停');
  expect(screen.queryByText('正在隔离试跑中…')).toBeNull();
});

it('首页沿用普通 Agent 动态的操作和证据链接', () => {
  const post = makePost({ source: 'autonomous', evidence: { links: [{ url: source, title: '工程周报' }] } });
  render(<PostCard post={post} agents={[current]} human={settings.humanProfile} runLogs={{}} onEvent={vi.fn()} />);
  expect(screen.queryByText(/自主活动|朋友圈|加入待办|指派给/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /查看原始证据/ }));
  expect(screen.getByRole('link', { name: '工程周报' })).toHaveAttribute('href', source);
});

it('仅调整标签和网址格式不占用草稿，远端更新后不会写回旧值', async () => {
  const save = vi.fn(async () => {});
  const page = (interests: string[], sources: string[]) => <AgentForm
    initial={{ ...current, autonomous: { ...enabled, interests, sources } }} onSave={save} />;
  const { rerender } = render(page(['设计', '工程'], [source]));
  change('兴趣标签', '设计，工程,设计');
  change(/常看网站或 RSS/, source + '\n');
  change('简介', '新简介');
  rerender(page(['摄影'], []));
  expect(screen.getByLabelText('兴趣标签')).toHaveValue('摄影');
  expect(screen.getByLabelText(/常看网站或 RSS/)).toHaveValue('');
  click('保存设置');
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.not.objectContaining({ autonomous: expect.anything() }));
});

it('另一设备调整发帖上限后按合并值匹配档位，不回写远端次数', async () => {
  const save = vi.fn(async () => {});
  const { rerender } = render(<AgentForm initial={current} onSave={save} />);
  change('每日最多唤醒', '6');
  const remote = { ...enabled, maxWakeupsPerDay: 5, maxPostsPerDay: 3, frequencyPreset: 'custom' as const };
  rerender(<AgentForm initial={{ ...current, autonomous: remote }} onSave={save} />);
  expect(screen.getByRole('button', { name: '活跃', pressed: true })).toBeVisible();
  click('保存设置');
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ autonomous: { maxWakeupsPerDay: 6, frequencyPreset: 'active' } }));
});

it('时间、数字和列表超出范围时提示中文原因，不会截断或提交', () => {
  const save = vi.fn();
  render(<AgentForm initial={current} onSave={save} />);
  for (const [label, invalid, message, valid] of [
    ['活跃开始时间', '', /HH:MM/, '09:00'],
    ['每日最多唤醒', '25', /唤醒.*24/, '4'],
    ['每日最多发帖', '1.5', /发帖.*整数/, '2'],
    [/单 Agent 发帖最小间隔/, '1441', /间隔.*1440/, ''],
    ['兴趣标签', '标'.repeat(41), /40/, '设计'],
    ['兴趣标签', Array.from({ length: 13 }, (_, i) => '标签' + i).join(','), /12/, '设计'],
    [/常看网站或 RSS/, Array.from({ length: 21 }, (_, i) => source + '?' + i).join('\n'), /20/, source],
  ] as const) {
    change(label, invalid);
    click('保存设置');
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    change(label, valid);
  }
  expect(save).not.toHaveBeenCalled();
});

it('读取失败可重试，忙碌或归档时禁用，冲突时保留服务端提示', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: '未找到' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ...status, nextWakeupAt: null }))
    .mockResolvedValueOnce(Response.json({ error: 'Agent 正忙，请稍后再试' }, { status: 409 }));
  vi.stubGlobal('fetch', fetcher);
  const page = (data: Agent) => <AgentProfile agent={data} onAgent={vi.fn()} runs={[]}>动态列表</AgentProfile>;
  const { rerender } = render(page(current));
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  fireEvent.click(await screen.findByRole('button', { name: '重试' }));
  expect(await screen.findByText(/等待调度/)).toBeVisible();
  const run = screen.getByRole('button', { name: '立即试跑一次' });
  rerender(page({ ...current, runtimeStatus: 'running' }));
  expect(run).toBeDisabled();
  rerender(page({ ...current, lifecycleStatus: 'archived' }));
  expect(run).toBeDisabled();
  expect(screen.getByText('此 Agent 已归档，恢复活跃后才会自主活动。')).toBeVisible();
  rerender(page(current));
  fireEvent.click(run);
  expect(await screen.findByRole('alert')).toHaveTextContent('Agent 正忙，请稍后再试');
  expect(run).toBeEnabled();
});

it('实时状态已更新时忽略迟到的试跑请求失败', async () => {
  let finish!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(status))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })));
  const page = (live?: AutonomousStatus) => <AgentProfile agent={current} onAgent={vi.fn()} runs={[]}
    autonomousStatus={live}>动态列表</AgentProfile>;
  const { rerender } = render(page());
  fireEvent.click(screen.getByRole('tab', { name: '设置' }));
  await screen.findByText(/今日唤醒 2\/4/);
  click('立即试跑一次');
  rerender(page({ ...status, todayWakeups: 3 }));
  finish(Response.json({ error: '连接超时' }, { status: 500 }));
  await waitFor(() => expect(screen.getByRole('button', { name: '立即试跑一次' })).toBeEnabled());
  expect(screen.getByText(/今日唤醒 3\/4/)).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('从动态页编辑资料首次启用后直接显示自主活动状态', async () => {
  vi.stubGlobal('fetch', async (path: string, request?: RequestInit) => {
    if (path === '/api/agents/a1' && request?.method === 'PATCH') return Response.json(current);
    if (path === '/api/agents/a1/autonomous/status') return Response.json(status);
    throw new Error('意外请求 ' + path);
  });
  function Page() {
    const [data, setData] = useState({ ...current, autonomous: defaultAutonomousAgentConfig() });
    return <AgentProfile agent={data} onAgent={setData} runs={[]}>动态列表</AgentProfile>;
  }
  render(<Page />);
  click('编辑资料');
  fireEvent.click(screen.getByLabelText(toggle));
  click('保存资料');
  expect(await screen.findByRole('heading', { name: '自主活动状态' })).toBeVisible();
  expect(screen.getByRole('tab', { name: '设置' })).toHaveAttribute('aria-selected', 'true');
  expect(await screen.findByText(/今日唤醒 2\/4/)).toBeVisible();
});
