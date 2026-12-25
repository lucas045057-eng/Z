import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ModelCatalog, ProviderId } from '@z/shared';
import { ModelPicker, type ModelFields } from '../src/ModelPicker';
import { clearModelsCache, clearProviderCaches } from '../src/providerCache';

beforeEach(clearProviderCaches);

function showCatalog(catalog: ModelCatalog & { providerId: ProviderId }, initial: ModelFields = {}) {
  const fetcher = vi.fn(async (_path: string) => Response.json(catalog));
  vi.stubGlobal('fetch', fetcher);
  function Picker() {
    const [value, setValue] = useState(initial);
    return <ModelPicker providerId={catalog.providerId} wslDistro={catalog.wslDistro} value={value}
      onChange={changes => setValue(current => ({ ...current, ...changes }))} />;
  }
  render(<Picker />);
  return fetcher;
}

const choose = (value: string) => fireEvent.change(screen.getByLabelText('模型'), { target: { value } });
const button = (name: string) => screen.getByRole('button', { name });

it('重开时立即复用模型目录，原生和不同 WSL 发行版各请求一次', async () => {
  const fetcher = vi.fn(async (path: string) => {
    const id = new URL(path, 'http://localhost').searchParams.get('wslDistro') ?? 'native';
    return Response.json({ adapterType: 'pi_rpc', source: 'live_probe', models: [{ id, name: id }] });
  });
  vi.stubGlobal('fetch', fetcher);
  const picker = (wslDistro?: string) => <ModelPicker providerId="pi" wslDistro={wslDistro} value={{}} onChange={vi.fn()} />;
  const first = render(picker('Ubuntu'));
  expect(await screen.findByRole('option', { name: 'Ubuntu' })).toBeInTheDocument();
  first.unmount();

  const { rerender } = render(picker('Ubuntu'));
  expect(screen.queryByText('正在读取模型列表…')).toBeNull();
  expect(screen.getByRole('option', { name: 'Ubuntu' })).toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledOnce();
  rerender(picker());
  expect(await screen.findByRole('option', { name: 'native' })).toBeInTheDocument();
  rerender(picker('Debian'));
  expect(await screen.findByRole('option', { name: 'Debian' })).toBeInTheDocument();
  rerender(picker('Ubuntu'));
  expect(screen.getByRole('option', { name: 'Ubuntu' })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: 'Debian' })).toBeNull();
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
    '/api/models?providerId=pi&wslDistro=Ubuntu', '/api/models?providerId=pi', '/api/models?providerId=pi&wslDistro=Debian',
  ]);
});

it('刷新前尚未完成的模型请求不会覆盖刷新后的目录', async () => {
  const response = (id: string) => Response.json({ adapterType: 'pi_rpc', source: 'live_probe', models: [{ id, name: id }] });
  let finish!: (value: Response) => void;
  const fetcher = vi.fn(async () => response('new')).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', fetcher);
  const picker = <ModelPicker providerId="pi" value={{}} onChange={vi.fn()} />;
  const profile = render(picker);
  clearModelsCache();
  const modal = render(picker);
  await screen.findByRole('option', { name: 'new' });
  finish(response('old'));
  await screen.findByRole('option', { name: 'old' });
  profile.unmount();
  modal.unmount();

  render(picker);
  expect(screen.getByRole('option', { name: 'new' })).toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([
  ['claude_code', 'claude_code'], ['codex', 'codex_cli'], ['antigravity', 'acp'],
  ['kimi_code', 'acp'], ['codebuddy', 'acp'], ['pi', 'pi_rpc'],
] as const)('按工具 %s 读取模型，15 个模型时不显示搜索框', async (providerId, adapterType) => {
  const fetcher = showCatalog({
    adapterType, providerId, source: 'builtin', defaultModel: 'model-0',
    models: Array.from({ length: 15 }, (_, i) => ({ id: 'model-' + i, name: 'Model ' + i, efforts: [] })),
  });
  expect(await screen.findByRole('option', { name: /Model 14/ })).toBeInTheDocument();
  expect(fetcher.mock.calls[0]?.[0]).toBe('/api/models?providerId=' + providerId);
  expect(screen.queryByPlaceholderText('搜索模型…')).toBeNull();
  expect(screen.queryByRole('group', { name: '推理档位' })).toBeNull();
  expect(screen.queryByRole('group', { name: '速度档位' })).toBeNull();
  choose('model-2');
  expect(screen.getByLabelText('模型')).toHaveValue('model-2');
});

it('WSL Pi 在 111 个模型中按 ID 或名称搜索，不改变当前选择，始终保留默认和自定义选项', async () => {
  const fetcher = showCatalog({
    providerId: 'pi', adapterType: 'pi_rpc', source: 'live_probe', wslDistro: 'Ubuntu-24.04',
    models: [
      ...Array.from({ length: 109 }, (_, i) => ({ name: 'Model ' + i, id: 'provider/model-' + i })),
      { id: 'codex/gpt-6.3-astra', name: 'Astra', efforts: ['medium', 'high'], supportsFast: true },
      { id: 'vendor/reasoner', name: 'DeepSeek R1', efforts: [] },
    ],
  });
  const search = await screen.findByPlaceholderText('搜索模型…');
  expect(fetcher.mock.calls[0]?.[0]).toBe('/api/models?providerId=pi&wslDistro=Ubuntu-24.04');
  const filter = (value: string) => fireEvent.change(search, { target: { value } });
  filter('  CODEX/gpt  ');
  expect(screen.getByRole('option', { name: /Astra/ })).toBeInTheDocument();
  expect(screen.getAllByRole('option')).toHaveLength(3);
  choose('codex/gpt-6.3-astra');
  fireEvent.click(button('high'));
  expect(screen.queryByRole('button', { name: '极速 Fast' })).toBeNull();
  filter('deepseek');
  expect(screen.getByLabelText('模型')).toHaveValue('codex/gpt-6.3-astra');
  expect(screen.getByRole('option', { name: /DeepSeek/ })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: /Astra/ })).toBeNull();
  choose('vendor/reasoner');
  expect(screen.queryByRole('group', { name: '推理档位' })).toBeNull();
  filter('找不到的模型');
  expect(screen.getByRole('option', { name: '跟随默认' })).toBeInTheDocument();
  const custom = screen.getByRole<HTMLOptionElement>('option', { name: '自定义模型 ID…' });
  choose(custom.value);
  fireEvent.change(screen.getByLabelText('自定义模型 ID'), { target: { value: 'vendor/custom' } });
  expect(screen.getByLabelText('自定义模型 ID')).toHaveValue('vendor/custom');
  fireEvent.click(button('medium'));
  expect(button('medium')).toHaveAttribute('aria-pressed', 'true');
  choose('');
  expect(screen.queryByLabelText('自定义模型 ID')).toBeNull();
});

it('Codex 按模型切换推理和速度选项，移除不兼容的档位', async () => {
  showCatalog({
    providerId: 'codex', adapterType: 'codex_cli', source: 'local_cache', defaultModel: 'base',
    models: [{ id: 'base', name: 'Base', efforts: ['low'] },
      { id: 'pro', name: 'Pro', efforts: ['high', 'ultra'], supportsFast: true }],
  });
  expect(await screen.findByRole('option', { name: '跟随默认（base）' })).toBeInTheDocument();
  expect(button('low')).toBeVisible();
  expect(screen.queryByRole('button', { name: '极速 Fast' })).toBeNull();
  choose('pro');
  fireEvent.click(button('ultra'));
  fireEvent.click(button('极速 Fast'));
  expect(button('ultra')).toHaveAttribute('aria-pressed', 'true');
  expect(button('极速 Fast')).toHaveAttribute('aria-pressed', 'true');
  choose('base');
  expect(screen.queryByRole('button', { name: '极速 Fast' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'ultra' })).toBeNull();
  choose('pro');
  for (const name of ['推理档位', '速度档位']) {
    const group = screen.getByRole('group', { name });
    expect(within(group).getByRole('button', { name: '跟随默认' })).toHaveAttribute('aria-pressed', 'true');
  }
});

it('已保存标准速度时，不为明确不支持极速的 Codex 模型开放 Fast', async () => {
  showCatalog({ providerId: 'codex', adapterType: 'codex_cli', source: 'local_cache',
    models: [{ id: 'base', name: 'Base', supportsFast: false }] }, { model: 'base', serviceTier: 'default' });
  await screen.findByRole('option', { name: /Base/ });
  const speed = screen.getByRole('group', { name: '速度档位' });
  expect(within(speed).queryByRole('button', { name: '极速 Fast' })).toBeNull();
  fireEvent.click(within(speed).getByRole('button', { name: '跟随默认' }));
  expect(screen.queryByRole('group', { name: '速度档位' })).toBeNull();
});

it('模型明确支持推理档位时优先使用模型的设置', async () => {
  showCatalog({ providerId: 'kimi_code', adapterType: 'acp', source: 'live_probe',
    models: [{ id: 'model', name: 'Model', efforts: ['high'] }] }, { model: 'model' });
  expect(await screen.findByRole('button', { name: 'high' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'low' })).toBeNull();
});

it('目录读取失败仍允许填写自定义模型和取消已保存的速度档位', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: '读取失败' }, { status: 503 })));
  const onChange = vi.fn();
  render(<ModelPicker providerId="codex" value={{ model: 'legacy', serviceTier: 'fast' }} onChange={onChange} />);
  expect(await screen.findByText(/未能读取模型列表/)).toBeVisible();
  expect(screen.getByLabelText('自定义模型 ID')).toHaveValue('legacy');
  expect(button('high')).toBeVisible();
  const group = screen.getByRole('group', { name: '速度档位' });
  fireEvent.click(within(group).getByRole('button', { name: '跟随默认' }));
  expect(onChange).toHaveBeenCalledWith({ serviceTier: undefined });
});

it.each([
  ['pi', 'pi_rpc', 'xhigh'], ['claude_code', 'claude_code', 'max'], ['codex', 'codex_cli', 'ultra'],
] as const)('目录为空时可为 %s 自定义模型选择工具支持的推理档位', async (providerId, adapterType, effort) => {
  showCatalog({ providerId, adapterType, source: 'builtin', models: [] }, { model: 'custom' });
  await waitFor(() => expect(screen.queryByText('正在读取模型列表…')).toBeNull());
  fireEvent.click(button(effort));
  expect(button(effort)).toHaveAttribute('aria-pressed', 'true');
  if (providerId === 'pi') expect(screen.queryByRole('button', { name: 'max' })).toBeNull();
});

it.each(['antigravity', 'kimi_code', 'codebuddy'] as const)('%s 的自定义模型不显示推理或速度档位', async providerId => {
  showCatalog({ providerId, adapterType: 'acp', source: 'builtin', models: [] }, { model: 'custom' });
  await waitFor(() => expect(screen.queryByText('正在读取模型列表…')).toBeNull());
  expect(screen.queryByRole('group', { name: '推理档位' })).toBeNull();
  expect(screen.queryByRole('group', { name: '速度档位' })).toBeNull();
});
