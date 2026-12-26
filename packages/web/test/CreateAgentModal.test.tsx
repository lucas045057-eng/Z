import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import type { DetectedProvider } from '@z/shared';
import { CreateAgentModal } from '../src/CreateAgentModal';
import { clearProviderCaches } from '../src/providerCache';
import { agent, skill } from './fixtures';

beforeEach(clearProviderCaches);

const codex: DetectedProvider = {
  key: 'codex:native', providerId: 'codex', adapterType: 'codex_cli', name: 'Codex', avatar: '/icons/codex.svg',
  description: '本地编程助手', runtimeEnv: 'native', status: 'ready', version: 'codex-cli 1.10.0', summary: '已就绪 · 9 个本地模型',
  supportsWorktree: true, supportsSessionImport: true, supportsReasoningEffort: true, supportsServiceTier: true,
};
const claude: DetectedProvider = {
  ...codex, key: 'claude_code:native', providerId: 'claude_code', adapterType: 'claude_code',
  name: 'Claude Code', avatar: '/icons/claude_code.svg', version: '2.1.50 (Claude Code)', supportsServiceTier: false,
};
const wsl: DetectedProvider = {
  ...codex, key: 'codex:wsl:Ubuntu-24.04', runtimeEnv: 'wsl', wslDistro: 'Ubuntu-24.04',
  name: 'Codex · WSL Ubuntu-24.04', version: '1.5.24', summary: '已就绪', supportsSessionImport: false,
};
const login: DetectedProvider = {
  ...claude, status: 'needs_login', summary: '需要登录', loginCommand: 'claude auth login',
};
const missing: DetectedProvider = {
  ...codex, key: 'kimi_code:native', providerId: 'kimi_code', adapterType: 'acp', name: 'Kimi Code',
  avatar: '/icons/kimi_code.svg', status: 'not_installed', summary: '未安装', version: undefined,
  installCommand: 'npm install -g @moonshot-ai/kimi-code', supportsSessionImport: false,
  supportsReasoningEffort: false, supportsServiceTier: false,
};

function openPicker(providers: DetectedProvider[], sessions: unknown[] = []) {
  const created = agent({ adapterType: 'codex_cli', workspacePath: 'E:/garden' });
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === '/api/providers') return Response.json(providers);
    if (path === '/api/providers?refresh=1') return Response.json([claude]);
    if (path.startsWith('/api/models?providerId=')) return Response.json({
      adapterType: 'codex_cli', source: 'local_cache', defaultModel: 'base',
      models: [
        { id: 'base', name: 'Base', efforts: ['low'] },
        { id: 'garden-pro', name: 'Garden Pro', efforts: ['high', 'ultra'], supportsFast: true },
      ],
    });
    if (path === '/api/cli-sessions?type=codex_cli' || path === '/api/cli-sessions?type=claude_code') {
      return Response.json(sessions);
    }
    if (path === '/api/agents' && options?.method === 'POST') return Response.json({ agent: created }, { status: 201 });
    throw new Error('意外请求 ' + path);
  });
  vi.stubGlobal('fetch', fetcher);
  const onClose = vi.fn();
  const onCreated = vi.fn();
  const { unmount } = render(<CreateAgentModal skills={[skill]} onCreated={onCreated} onClose={onClose} />);
  const payload = () => JSON.parse(String(fetcher.mock.calls.find(([path]) => path === '/api/agents')?.[1]?.body));
  const paths = () => fetcher.mock.calls.map(([path]) => path);
  return { created, onClose, onCreated, payload, paths, fetcher, unmount };
}

it('关闭后重开立即显示缓存的工具，不再请求或闪现检测提示', async () => {
  const { onClose, onCreated, paths, unmount } = openPicker([codex]);
  expect(await screen.findByText('Codex')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  expect(onClose).toHaveBeenCalledOnce();
  unmount();

  render(<CreateAgentModal onCreated={onCreated} onClose={onClose} />);
  expect(screen.queryByText('正在检测本地工具…')).toBeNull();
  expect(screen.getByText('Codex')).toBeVisible();
  expect(screen.getByRole('button', { name: '刷新检测' })).toBeEnabled();
  expect(paths()).toEqual(['/api/providers']);
});

it('手动刷新时保留工具列表，完成后重开使用新结果并重新读取模型', async () => {
  const { paths, fetcher, unmount, onClose, onCreated } = openPicker([wsl]);
  fireEvent.click(await screen.findByRole('button', { name: /Codex · WSL/ }));
  await screen.findByRole('option', { name: /Garden Pro/ });
  fireEvent.click(screen.getByRole('button', { name: '上一步' }));

  let finish!: (response: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: '刷新检测' }));
  expect(paths().at(-1)).toBe('/api/providers?refresh=1');
  expect(screen.getByText('Codex · WSL Ubuntu-24.04')).toBeVisible();
  expect(screen.queryByText('正在检测本地工具…')).toBeNull();
  expect(screen.getByRole('button', { name: '检测中…' })).toBeDisabled();
  unmount();

  const reopened = render(<CreateAgentModal onCreated={onCreated} onClose={onClose} />);
  expect(screen.getByText('Codex · WSL Ubuntu-24.04')).toBeVisible();
  expect(screen.getByRole('button', { name: '检测中…' })).toBeDisabled();
  finish(Response.json([wsl, claude]));
  expect(await screen.findByText('Claude Code')).toBeVisible();
  reopened.unmount();

  render(<CreateAgentModal onCreated={onCreated} onClose={onClose} />);
  expect(screen.getByText('Claude Code')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /Codex · WSL/ }));
  await screen.findByRole('option', { name: /Garden Pro/ });
  const models = '/api/models?providerId=codex&wslDistro=Ubuntu-24.04';
  expect(paths()).toEqual(['/api/providers', models, '/api/providers?refresh=1', models]);
});

it('刷新失败保留原有工具，允许再次刷新', async () => {
  const { fetcher, paths } = openPicker([codex]);
  await screen.findByText('Codex');
  fetcher.mockRejectedValueOnce(new Error('检测失败'));
  fireEvent.click(screen.getByRole('button', { name: '刷新检测' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('检测失败');
  expect(screen.getByText('Codex')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '刷新检测' }));
  expect(await screen.findByText('Claude Code')).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(paths()).toEqual(['/api/providers', '/api/providers?refresh=1', '/api/providers?refresh=1']);
});

it('打开时检测本地工具，区分原生和 WSL，展开后仅展示原生安装命令，刷新时重新检测', async () => {
  const { paths } = openPicker([codex, wsl, login, missing, {
    ...missing, runtimeEnv: 'wsl', wslDistro: 'Ubuntu', key: 'kimi_code:wsl:Ubuntu', name: 'Kimi Code · WSL Ubuntu',
  }]);
  expect(screen.getByRole('status')).toHaveTextContent(/检测/);
  expect(await screen.findByText('Codex')).toBeVisible();
  expect(screen.getByText('Codex · WSL Ubuntu-24.04')).toBeVisible();
  expect(screen.getByText('1.5.24')).toBeVisible();
  expect(screen.getByText('1.10.0')).toHaveAttribute('title', 'codex-cli 1.10.0');
  expect(screen.getByText('2.1.50')).toHaveAttribute('title', '2.1.50 (Claude Code)');
  expect(screen.getByText('已就绪 · 9 个本地模型')).toBeVisible();
  expect(screen.getByText('需要登录')).toBeVisible();
  expect(screen.queryByText(/ACP|PTY|外部接入|OpenAI 兼容/)).toBeNull();
  const summary = screen.getByText('未安装的本地工具 (1)');
  expect(summary.closest('details')).not.toHaveAttribute('open');
  fireEvent.click(summary);
  expect(screen.getByText('Kimi Code')).toBeVisible();
  expect(screen.queryByText('Kimi Code · WSL Ubuntu')).toBeNull();
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  fireEvent.click(screen.getByRole('button', { name: '复制安装命令' }));
  expect(await screen.findByText('已复制')).toBeVisible();
  expect(writeText).toHaveBeenCalledWith('npm install -g @moonshot-ai/kimi-code');
  fireEvent.click(screen.getByRole('button', { name: '刷新检测' }));
  expect(await screen.findByRole('button', { name: /Claude Code/ })).toBeVisible();
  expect(screen.queryByText('Codex')).toBeNull();
  expect(paths()).toEqual(['/api/providers', '/api/providers?refresh=1']);
});

it('没有已安装工具时默认展开安装说明', async () => {
  openPicker([missing]);
  expect((await screen.findByText('未安装的本地工具 (1)')).closest('details')).toHaveAttribute('open');
  expect(screen.getByText('npm install -g @moonshot-ai/kimi-code')).toBeVisible();
});

it('原地复制登录命令，写入失败提示手动复制，允许稍后登录和返回列表', async () => {
  const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  openPicker([login]);
  expect(await screen.findByText('claude auth login')).toBeVisible();
  const copy = screen.getByRole('button', { name: '复制登录命令' });
  fireEvent.click(copy);
  expect(await screen.findByText('请手动复制')).toBeVisible();
  fireEvent.click(copy);
  expect(await screen.findByText('已复制')).toBeVisible();
  expect(writeText).toHaveBeenCalledWith('claude auth login');
  fireEvent.click(screen.getByRole('button', { name: '仍要创建' }));
  expect(screen.getByLabelText('Agent 名称')).toHaveValue('Claude Code');
  expect(screen.getByLabelText('头像')).toHaveValue('/icons/claude_code.svg');
  fireEvent.click(screen.getByRole('button', { name: '上一步' }));
  expect(screen.getByText('需要登录')).toBeVisible();
});

const submit = () => fireEvent.click(screen.getByRole('button', { name: '创建 Agent' }));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const worktree = () => screen.getByLabelText('启用独立 Git Worktree 分支目录');

it.each([
  ['safe_approval', /只读.*审批/, 'trust_workspace'],
  ['trust_workspace', /修改工作区文件.*执行命令/, 'full_access'],
  ['full_access', /本机命令.*工作区以外.*无需审批/, 'safe_approval'],
] as const)('新建时执行权限默认完全访问，切换到 %s 后与自主活动权限分别提交', async (mode, description, autonomousMode) => {
  const { onCreated, payload } = openPicker([wsl]);
  fireEvent.click(await screen.findByRole('button', { name: /Codex · WSL/ }));
  await screen.findByRole('option', { name: /Garden Pro/ });
  const select = screen.getByLabelText('执行权限');
  expect(select).toHaveValue('full_access');
  expect(select).toHaveAccessibleDescription(/工作区以外.*无需审批/);
  if (mode === 'full_access') change('执行权限', 'safe_approval');
  change('执行权限', mode);
  expect(select).toHaveAccessibleDescription(description);
  fireEvent.click(screen.getByLabelText('启用自主活动（AI 朋友圈）'));
  change('自主活动权限', autonomousMode);
  expect(select).toHaveValue(mode);
  change('工作目录', '/home/user/proj');
  submit();
  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(payload()).toMatchObject({ permissionMode: mode, autonomous: { enabled: true, permissionMode: autonomousMode } });
});

it('创建时选择常驻技能包会保留未保存提示，继续编辑后随表单提交', async () => {
  const { onCreated, payload } = openPicker([wsl]);
  fireEvent.click(await screen.findByRole('button', { name: /Codex · WSL/ }));
  await screen.findByRole('option', { name: /Garden Pro/ });
  fireEvent.click(screen.getByRole('checkbox', { name: /代码审查/ }));
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
  change('工作目录', '/home/user/proj');
  submit();
  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(payload().skillIds).toEqual([skill.id]);
});

it('点遮罩或取消选择头像不触发关闭，关闭和 Esc 确认后可继续编辑原草稿', async () => {
  const { onClose } = openPicker([wsl]);
  fireEvent.click(await screen.findByRole('button', { name: /Codex · WSL/ }));
  await screen.findByRole('option', { name: /Garden Pro/ });
  const dialog = screen.getByRole('dialog', { name: '新建 Agent' });
  change('Agent 名称', '校对助手');
  fireEvent.click(dialog);
  fireEvent(screen.getByLabelText('选择头像图片'), new Event('cancel', { bubbles: true }));
  expect(screen.queryByRole('button', { name: '放弃修改' })).toBeNull();
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
  expect(screen.getByLabelText('Agent 名称')).toHaveValue('校对助手');
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  const confirm = screen.getByRole('button', { name: '放弃修改' }).closest('dialog')!;
  fireEvent(confirm, new Event('cancel', { cancelable: true }));
  expect(screen.queryByRole('button', { name: '放弃修改' })).toBeNull();
  expect(screen.getByLabelText('Agent 名称')).toHaveValue('校对助手');
  expect(onClose).not.toHaveBeenCalled();
});

it.each(['🦊', 'low'])('仅点选「%s」后，上一步也需确认放弃才能回到工具列表', async name => {
  const { onClose } = openPicker([wsl]);
  fireEvent.click(await screen.findByRole('button', { name: /Codex · WSL/ }));
  await screen.findByRole('option', { name: /Garden Pro/ });
  fireEvent.click(screen.getByRole('button', { name }));
  fireEvent.click(screen.getByRole('button', { name: '上一步' }));
  fireEvent.click(screen.getByRole('button', { name: '放弃修改' }));
  expect(screen.getByText('选择本地 AI 工具')).toBeVisible();
  expect(onClose).not.toHaveBeenCalled();
});

it('单行输入框回车不会提交，点击创建仍能正常保存', async () => {
  const user = userEvent.setup();
  const { paths, onCreated, payload } = openPicker([wsl]);
  await user.click(await screen.findByRole('button', { name: /Codex · WSL/ }));
  await user.type(screen.getByLabelText('工作目录'), '/home/user/proj{Enter}');
  expect(paths()).not.toContain('/api/agents');
  await user.click(screen.getByRole('button', { name: '创建 Agent' }));
  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(payload().workspacePath).toBe('/home/user/proj');
  expect(payload()).not.toHaveProperty('skillIds');
});

it('WSL 绑定发行版，不导入原生会话，切到内部路径时禁用 Worktree 并去掉分支', async () => {
  const { paths, payload, onCreated } = openPicker([wsl]);
  fireEvent.click(await screen.findByRole('button', { name: /Codex · WSL Ubuntu-24.04/ }));
  expect(screen.getByText('Codex · WSL Ubuntu-24.04')).toBeVisible();
  expect(screen.getByText('支持 Windows 路径（如 E:\\项目）或 WSL 内部路径（如 /home/user/proj）')).toBeVisible();
  expect(screen.queryByText('本地历史会话')).toBeNull();
  expect(await screen.findByRole('option', { name: /Garden Pro/ })).toBeInTheDocument();
  expect(paths()).toEqual(['/api/providers', '/api/models?providerId=codex&wslDistro=Ubuntu-24.04']);
  change('模型', 'garden-pro');
  fireEvent.click(screen.getByRole('button', { name: 'ultra' }));
  fireEvent.click(screen.getByRole('button', { name: '极速 Fast' }));
  change('工作目录', 'E:\\项目');
  fireEvent.click(worktree());
  change('分支名（选填）', 'tasks/garden');
  change('工作目录', ' /home/user/proj');
  expect(screen.getByText('WSL 内部路径暂不支持自动 Worktree')).toBeVisible();
  expect(worktree()).not.toBeChecked();
  expect(worktree()).toBeDisabled();
  expect(screen.queryByLabelText('分支名（选填）')).toBeNull();
  submit();
  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(payload()).toMatchObject({ adapterType: 'codex_cli', workspacePath: '/home/user/proj', worktreeEnabled: false });
  expect(payload().adapterConfig).toEqual({
    providerId: 'codex', wslDistro: 'Ubuntu-24.04', model: 'garden-pro', reasoningEffort: 'ultra', serviceTier: 'fast',
  });
  for (const key of ['providerId', 'worktreeBranch', 'sessionRef', 'category']) expect(payload()).not.toHaveProperty(key);
});

it('以本地工具名创建，隐藏启动参数和密钥，校验自定义模型、定时任务和执行权限', async () => {
  const { paths, payload, onCreated } = openPicker([{ ...missing, status: 'ready', summary: '已就绪' }]);
  fireEvent.click(await screen.findByRole('button', { name: /Kimi Code/ }));
  expect(screen.getByLabelText('Agent 名称')).toHaveValue('Kimi Code');
  expect(screen.queryByLabelText('用户名')).toBeNull();
  expect(screen.getByLabelText('头像')).toHaveValue('/icons/kimi_code.svg');
  expect(screen.queryByLabelText(/启动命令|启动参数|密钥|分类|接口地址/)).toBeNull();
  expect(screen.queryByText('本地历史会话')).toBeNull();
  expect(screen.getByLabelText('执行权限')).toHaveValue('full_access');
  change('执行权限', 'trust_workspace');
  expect(screen.getByText(/直接修改/)).toBeVisible();
  change('工作目录', 'E:/garden');
  change('Agent 名称', 'Kimi 简报');
  expect(screen.getByText('@kimi_简报')).toBeVisible();
  change('系统提示词', '简短回答');
  const custom = await screen.findByRole<HTMLOptionElement>('option', { name: '自定义模型 ID…' });
  change('模型', custom.value);
  change('自定义模型 ID', ' -invalid');
  submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('模型');
  change('自定义模型 ID', ' my-kimi ');
  fireEvent.click(screen.getByLabelText('启用定时'));
  expect(screen.queryByLabelText('Cron 表达式')).toBeNull();
  expect(screen.getByLabelText('重复频率')).toHaveValue('daily');
  expect(screen.getByLabelText('执行时间')).toHaveValue('08:00');
  const advanced = screen.getByRole<HTMLOptionElement>('option', { name: '高级（Cron）' });
  change('重复频率', advanced.value);
  expect(screen.getByLabelText('Cron 表达式')).toHaveValue('0 8 * * *');
  change('Cron 表达式', 'x');
  submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('Cron 表达式无效，请检查格式或切换为可视化时间设置。');
  expect(screen.getByLabelText('Cron 表达式')).toHaveValue('x');
  expect(onCreated).not.toHaveBeenCalled();
  change('定时任务内容', '整理简报');
  fireEvent.click(screen.getByRole('button', { name: '工作日 09:00' }));
  expect(screen.queryByLabelText('Cron 表达式')).toBeNull();
  expect(screen.getByLabelText('重复频率')).toHaveValue('weekdays');
  expect(screen.getByLabelText('执行时间')).toHaveValue('09:00');
  submit();
  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(paths()).toEqual(['/api/providers', '/api/models?providerId=kimi_code', '/api/agents']);
  expect(payload()).toMatchObject({
    adapterType: 'acp', displayName: 'Kimi 简报', systemPrompt: '简短回答', permissionMode: 'trust_workspace',
    cronEnabled: true, cronExpr: '0 9 * * 1-5', cronCatchUpEnabled: true, cronPrompt: '整理简报',
  });
  expect(payload()).not.toHaveProperty('handle');
  expect(payload().adapterConfig).toEqual({ providerId: 'kimi_code', model: 'my-kimi' });
});

it.each(['', '24'])('新建时保留无效的间隔小时数「%s」，提示范围并阻止提交', async every => {
  const { paths } = openPicker([wsl]);
  fireEvent.click(await screen.findByRole('button', { name: /Codex · WSL/ }));
  await screen.findByRole('option', { name: /Garden Pro/ });
  change('工作目录', '/home/user/proj');
  fireEvent.click(screen.getByLabelText('启用定时'));
  change('重复频率', 'interval');
  const interval = screen.getByRole('spinbutton', { name: '间隔数值' });
  expect(interval).toHaveValue(4);
  expect(interval).toHaveAttribute('min', '1');
  expect(interval).toHaveAttribute('max', '23');
  expect(screen.getByLabelText('间隔单位')).toHaveValue('hour');
  change('间隔数值', every);
  submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('间隔小时数应为 1 到 23 的整数。');
  expect(screen.getByLabelText('间隔数值')).toHaveValue(every === '' ? null : 24);
  expect(paths()).not.toContain('/api/agents');
});

it('导入原生 Codex 会话时沿用原工作目录，提交会话 ID 和默认完全访问权限', async () => {
  const { onCreated, onClose, created, payload } = openPicker([codex], [
    { id: 'thread-7', title: '讨论花园布局', cwd: 'E:/garden', updatedAt: '2026-04-09T01:00:00Z' },
  ]);
  fireEvent.click(await screen.findByRole('button', { name: /Codex/ }));
  expect(screen.getByLabelText('工作目录')).toBeRequired();
  fireEvent.click(worktree());
  change('分支名（选填）', 'tasks/garden');
  fireEvent.click(await screen.findByText('讨论花园布局'));
  expect(screen.getByLabelText('工作目录')).toHaveValue('E:/garden');
  expect(worktree()).not.toBeChecked();
  expect(worktree()).toBeDisabled();
  expect(screen.queryByLabelText('分支名（选填）')).toBeNull();
  submit();
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith(created));
  expect(onClose).toHaveBeenCalledOnce();
  expect(payload()).toMatchObject({
    adapterType: 'codex_cli', displayName: 'Codex', avatar: '/icons/codex.svg',
    permissionMode: 'full_access', sessionRef: 'thread-7', workspacePath: 'E:/garden', worktreeEnabled: false,
  });
  expect(payload().adapterConfig).toEqual({ providerId: 'codex' });
  expect(payload()).not.toHaveProperty('category');
  expect(payload()).not.toHaveProperty('worktreeBranch');
});

it.each(['tasks/garden', ''])('新建原生 Claude 对话可启用独立工作区，分支名为「%s」', async branch => {
  const { onCreated, payload, paths } = openPicker([claude]);
  fireEvent.click(await screen.findByRole('button', { name: /Claude Code/ }));
  expect(paths()).toContain('/api/cli-sessions?type=claude_code');
  change('工作目录', 'E:/garden');
  expect(worktree()).not.toBeChecked();
  fireEvent.click(worktree());
  change('分支名（选填）', 'bad..branch');
  submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('分支名');
  expect(onCreated).not.toHaveBeenCalled();
  change('分支名（选填）', ' ' + branch + ' ');
  submit();
  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(payload()).toMatchObject({ worktreeEnabled: true, workspacePath: 'E:/garden', sessionRef: null });
  expect(payload().worktreeBranch).toBe(branch || undefined);
  expect(payload()).not.toHaveProperty('worktreePath');
  expect(payload()).not.toHaveProperty('worktreeBaseRef');
});

it('改选缺少目录的会话时不会误用上一个会话的目录', async () => {
  openPicker([codex], [
    { id: 'one', title: '第一次讨论', cwd: 'E:/one', updatedAt: '2026-04-09T01:00:00Z' },
    { id: 'two', title: '第二次讨论', updatedAt: '2026-04-10T01:00:00Z' },
  ]);
  fireEvent.click(await screen.findByRole('button', { name: /Codex/ }));
  const workspace = screen.getByLabelText('工作目录');
  change('工作目录', 'E:/mine');
  fireEvent.click(await screen.findByText('第一次讨论'));
  expect(workspace).toHaveValue('E:/one');
  fireEvent.click(screen.getByText('第二次讨论'));
  expect(workspace).toHaveValue('E:/mine');
  expect(worktree()).toBeDisabled();
  fireEvent.click(screen.getByLabelText('新建对话'));
  expect(worktree()).toBeEnabled();
});
