import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { AppSettingsPublic } from '@z/shared';
import { SettingsModal } from '../src/SettingsModal';
import { settings } from './fixtures';

const credentials = { lanPinPlain: '012345', lanPairToken: 'sensitive-pairing-token' };
const url = 'http://192.168.1.6:4310/';
const firstCode = 'data:image/png;base64,MTIz';
const nextCode = 'data:image/png;base64,NDU2';

function openModal(isLoopback: boolean, initial: AppSettingsPublic) {
  const onSettings = vi.fn();
  render(<SettingsModal isLoopback={isLoopback} settings={initial} onSettings={onSettings} onClose={vi.fn()} />);
  return { user: userEvent.setup(), onSettings };
}

it('本机开启访问后可复制含前导零的 PIN，重置时更新二维码，关闭后隐藏配对信息', async () => {
  let current = { ...settings, ...credentials };
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/settings') return Response.json(current);
    if (path === '/api/settings/lan/qr') {
      const qrDataUrl = current.lanPinPlain === credentials.lanPinPlain ? firstCode : nextCode;
      return Response.json({ enabled: current.lanEnabled, url, qrDataUrl });
    }
    if (path === '/api/settings/lan' && init?.method === 'POST') {
      current.lanEnabled = JSON.parse(String(init.body)).enabled;
      return Response.json(current);
    }
    if (path === '/api/settings/lan/reset-pin' && init?.method === 'POST') {
      current = { ...current, lanPinPlain: '876543', lanPairToken: 'new-secret' };
      return Response.json(current);
    }
    throw new Error('意外请求 ' + path);
  });
  vi.stubGlobal('fetch', fetcher);
  const { user, onSettings } = openModal(true, settings);
  const toggle = screen.getByRole('switch', { name: '开启局域网访问' });
  expect(toggle).not.toBeChecked();
  expect(screen.queryByText('012345')).toBeNull();
  await user.click(toggle);
  expect(await screen.findByRole('img', { name: /配对二维码/ })).toHaveAttribute('src', firstCode);
  expect(screen.getByText(url)).toBeVisible();
  expect(screen.getByText('012345')).toBeVisible();
  expect(onSettings).toHaveBeenCalledWith({ ...settings, lanEnabled: true });
  await user.click(screen.getByRole('button', { name: '复制 PIN' }));
  expect(await navigator.clipboard.readText()).toBe('012345');
  await user.click(screen.getByRole('button', { name: '重置 PIN 与配对码' }));
  expect(await screen.findByText('876543')).toBeVisible();
  expect(await screen.findByRole('img', { name: /配对二维码/ })).toHaveAttribute('src', nextCode);
  expect(screen.queryByText('012345')).toBeNull();
  await user.click(toggle);
  await waitFor(() => expect(toggle).not.toBeChecked());
  expect(screen.queryByText('876543')).toBeNull();
  expect(screen.queryByRole('img', { name: /配对二维码/ })).toBeNull();
  expect(onSettings).toHaveBeenLastCalledWith(settings);
});

it('从公开事件打开本机设置时读取当前 PIN，缺少局域网地址时可重试', async () => {
  let online = false;
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === '/api/settings') return Response.json({ ...settings, ...credentials, lanEnabled: true });
    if (path === '/api/settings/lan/qr') return Response.json(online
      ? { enabled: true, url, qrDataUrl: firstCode } : { enabled: true, url: null });
    throw new Error('意外请求 ' + path);
  }));
  const { user } = openModal(true, { ...settings, lanEnabled: true });
  expect(await screen.findByText('012345')).toBeVisible();
  expect(await screen.findByText(/未检测到局域网地址/)).toBeVisible();
  expect(screen.queryByRole('img', { name: /配对二维码/ })).toBeNull();
  online = true;
  await user.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('img', { name: /配对二维码/ })).toHaveAttribute('src', firstCode);
});

it('远程不发送配对请求或暴露凭据，仍可更新自己的名称和头像', async () => {
  const remote = { ...settings, lanEnabled: true };
  const humanProfile = { displayName: '小林', avatar: '🌳' };
  const fetcher = vi.fn(async () => Response.json({ ...remote, humanProfile }));
  vi.stubGlobal('fetch', fetcher);
  const { user, onSettings } = openModal(false, { ...remote, ...credentials });
  expect(screen.getByText('仅在电脑本机可修改局域网设置与查看二维码')).toBeVisible();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.queryByText('012345')).toBeNull();
  expect(screen.queryByRole('button', { name: /重置 PIN/ })).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  const name = screen.getByLabelText('显示名称');
  const avatar = screen.getByLabelText('头像');
  await user.clear(name);
  await user.type(name, ' 小林 ');
  await user.clear(avatar);
  await user.type(avatar, '🌳');
  await user.click(screen.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(onSettings).toHaveBeenCalledWith({ ...remote, humanProfile }));
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledWith('/api/settings', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ humanProfile }),
  }));
});

it('切换监听地址失败时保留原状态并显示错误', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/settings'
    ? Response.json({ ...settings, ...credentials })
    : Response.json({ error: '监听地址不可用' }, { status: 500 })));
  const { user, onSettings } = openModal(true, settings);
  const toggle = screen.getByRole('switch', { name: '开启局域网访问' });
  await user.click(toggle);
  expect(await screen.findByRole('alert')).toHaveTextContent('监听地址不可用');
  expect(toggle).not.toBeChecked();
  expect(onSettings).not.toHaveBeenCalled();
});

it('本机可暂停自主活动、调整配额并配置搜索，保存时只提交朋友圈设置', async () => {
  const changes = { paused: true, dailyPostLimit: 8, minPostIntervalMinutes: 60, searchProvider: 'tavily' as const };
  const next = { ...settings, autonomous: { ...settings.autonomous, ...changes, hasSearchApiKey: true } };
  const fetcher = vi.fn(async (_path: string, _init?: RequestInit) => Response.json({ ...next, ...credentials }));
  vi.stubGlobal('fetch', fetcher);
  const { user, onSettings } = openModal(true, settings);
  const pause = screen.getByRole('switch', { name: '全局暂停所有 Agent 自主活动' });
  expect(pause).not.toBeChecked();
  await user.click(pause);
  expect(pause).toBeChecked();
  const limit = screen.getByLabelText('全站每日自主发帖上限');
  const interval = screen.getByLabelText('同一 Agent 默认发帖最小间隔（分钟）');
  expect(limit).toHaveValue(5);
  expect(interval).toHaveValue(180);
  await user.clear(limit);
  await user.type(limit, '8');
  await user.clear(interval);
  await user.type(interval, '60');
  await user.selectOptions(screen.getByRole('combobox', { name: '可选联网搜索服务' }), 'tavily');
  const key = screen.getByLabelText('API Key');
  expect(key).toHaveAttribute('type', 'password');
  await user.type(key, 'new-key');
  await user.click(screen.getByRole('button', { name: '关闭' }));
  await user.click(screen.getByRole('button', { name: '继续编辑' }));
  expect(fetcher).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '保存朋友圈设置' }));
  await waitFor(() => expect(onSettings).toHaveBeenCalledWith(next));
  expect(fetcher).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ method: 'PATCH' }));
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
    autonomous: { ...changes, searchApiKey: 'new-key' },
  });
  expect(screen.queryByDisplayValue('new-key')).toBeNull();
});

it('局域网可暂停和更新配额，已有搜索配置也不展示或回传搜索字段', async () => {
  const current = { ...settings, autonomous: { ...settings.autonomous, searchProvider: 'brave' as const,
    searchBaseUrl: 'https://search.example.org', hasSearchApiKey: true } };
  const changes = { paused: true, dailyPostLimit: 0, minPostIntervalMinutes: 1440 };
  const next = { ...current, autonomous: { ...current.autonomous, ...changes } };
  const fetcher = vi.fn(async (_path: string, _init?: RequestInit) => Response.json(next));
  vi.stubGlobal('fetch', fetcher);
  const { user, onSettings } = openModal(false, current);
  expect(screen.getByText('仅在电脑本机可配置外部搜索服务与密钥')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'AI 朋友圈' }));
  expect(screen.queryByRole('combobox', { name: '可选联网搜索服务' })).toBeNull();
  expect(screen.queryByLabelText('API Key')).toBeNull();
  expect(screen.queryByLabelText('SearXNG 地址')).toBeNull();
  expect(screen.queryByRole('button', { name: '清除密钥' })).toBeNull();
  await user.click(screen.getByRole('switch', { name: '全局暂停所有 Agent 自主活动' }));
  const limit = screen.getByLabelText('全站每日自主发帖上限');
  const interval = screen.getByLabelText('同一 Agent 默认发帖最小间隔（分钟）');
  await user.clear(limit);
  await user.type(limit, '0');
  await user.clear(interval);
  await user.type(interval, '1440');
  await user.click(screen.getByRole('button', { name: '保存朋友圈设置' }));
  await waitFor(() => expect(onSettings).toHaveBeenCalledWith(next));
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ autonomous: changes });
});

it('留空保持已配置的搜索密钥，切换到 SearXNG 时仅提交地址与服务', async () => {
  const current = { ...settings, autonomous: { ...settings.autonomous, searchProvider: 'brave' as const,
    hasSearchApiKey: true } };
  const changes = { searchProvider: 'searxng', searchBaseUrl: 'https://search.example.org' };
  const fetcher = vi.fn(async (_path: string, _init?: RequestInit) => Response.json({
    ...current, autonomous: { ...current.autonomous, ...changes },
  }));
  vi.stubGlobal('fetch', fetcher);
  const { user } = openModal(true, current);
  expect(screen.getByPlaceholderText('已配置，留空保持不变')).toHaveValue('');
  await user.selectOptions(screen.getByRole('combobox', { name: '可选联网搜索服务' }), 'searxng');
  expect(screen.queryByLabelText('API Key')).toBeNull();
  await user.type(screen.getByLabelText('SearXNG 地址'), changes.searchBaseUrl);
  await user.click(screen.getByRole('button', { name: '保存朋友圈设置' }));
  await screen.findByText('朋友圈设置已保存');
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ autonomous: changes });
});

it('清除密钥需保存才生效，同时停用依赖密钥的服务', async () => {
  const current = { ...settings, autonomous: { ...settings.autonomous, searchProvider: 'tavily' as const,
    hasSearchApiKey: true } };
  const fetcher = vi.fn(async (_path: string, _init?: RequestInit) => Response.json(settings));
  vi.stubGlobal('fetch', fetcher);
  const { user } = openModal(true, current);
  await user.click(screen.getByRole('button', { name: '清除密钥' }));
  expect(fetcher).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: '取消清除' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: '保存朋友圈设置' }));
  await screen.findByText('朋友圈设置已保存');
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
    autonomous: { searchProvider: 'none', searchApiKey: null },
  });
});

it('撤销暂停修改后跟随其他设备的新状态，不会误提交恢复活动', async () => {
  const user = userEvent.setup();
  const page = (paused: boolean) => <SettingsModal isLoopback onClose={vi.fn()} onSettings={vi.fn()}
    settings={{ ...settings, autonomous: { ...settings.autonomous, paused } }} />;
  const { rerender } = render(page(false));
  const pause = screen.getByRole('switch', { name: '全局暂停所有 Agent 自主活动' });
  await user.click(pause);
  await user.click(pause);
  rerender(page(true));
  expect(pause).toBeChecked();
  expect(screen.getByRole('button', { name: '保存朋友圈设置' })).toBeDisabled();
});

it('更换密钥所属的搜索服务时须提供新密钥，避免将旧密钥发给另一家服务', async () => {
  const initial = { ...settings, autonomous: { ...settings.autonomous, searchProvider: 'tavily' as const, hasSearchApiKey: true } };
  const fetcher = vi.fn(async (_path: string, _init?: RequestInit) => Response.json({
    ...initial, autonomous: { ...initial.autonomous, searchProvider: 'brave' },
  }));
  vi.stubGlobal('fetch', fetcher);
  const { user } = openModal(true, initial);
  await user.selectOptions(screen.getByLabelText('可选联网搜索服务'), 'brave');
  await user.click(screen.getByRole('button', { name: '保存朋友圈设置' }));
  expect(fetcher).not.toHaveBeenCalled();
  await user.type(screen.getByLabelText('API Key'), 'brave-key');
  await user.click(screen.getByRole('button', { name: '保存朋友圈设置' }));
  await screen.findByText('朋友圈设置已保存');
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
    autonomous: { searchProvider: 'brave', searchApiKey: 'brave-key' },
  });
});
