import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { AgentForm } from '../src/AgentForm';
import { clearProviderCaches } from '../src/providerCache';
import { Avatar, providerIconPath } from '../src/ui';
import { agent, skill } from './fixtures';

beforeEach(clearProviderCaches);

it.each([
  ['full_access', 'safe_approval', /只读.*审批/, 'muted'],
  ['safe_approval', 'trust_workspace', /直接修改工作区文件.*执行命令/, 'muted'],
  ['trust_workspace', 'full_access', /本机命令.*工作区以外.*无需审批/, 'agent-warning'],
] as const)('编辑时从 %s 切换到 %s，显示对应的执行权限说明并保存', async (from, to, description, style) => {
  const save = vi.fn(async () => {});
  const initial = agent({ adapterType: 'acp', adapterConfig: { command: 'local-tool' }, permissionMode: from });
  const { rerender } = render(<AgentForm initial={initial} onSave={save} />);
  const select = screen.getByRole('combobox', { name: '执行权限' });
  expect(select).toHaveValue(from);
  fireEvent.change(select, { target: { value: to } });
  expect(select).toHaveValue(to);
  expect(select).toHaveAccessibleDescription(description);
  expect(screen.getByText(description)).toHaveClass(style);
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: to }));
  expect(save).toHaveBeenCalledWith(expect.not.objectContaining({ autonomous: expect.anything() }));
  rerender(<AgentForm initial={{ ...initial, permissionMode: to }} onSave={save} />);
  rerender(<AgentForm initial={initial} onSave={save} />);
  expect(select).toHaveValue(from);
});

it('撤销执行权限修改后跟随远端更新，保存简介不回写权限', async () => {
  const save = vi.fn(async () => {});
  const initial = agent({ adapterType: 'acp', adapterConfig: { command: 'local-tool' }, permissionMode: 'full_access' });
  const { rerender } = render(<AgentForm initial={initial} onSave={save} />);
  const select = screen.getByLabelText('执行权限');
  fireEvent.change(select, { target: { value: 'trust_workspace' } });
  fireEvent.change(select, { target: { value: 'full_access' } });
  rerender(<AgentForm initial={{ ...initial, permissionMode: 'safe_approval' }} onSave={save} />);
  expect(select).toHaveValue('safe_approval');
  fireEvent.change(screen.getByLabelText('简介'), { target: { value: '整理简报' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.not.objectContaining({ permissionMode: expect.anything() }));
});

it.each([false, true])('撤销勾选后跟随其他设备的装备变更，保存简介时不覆盖技能包（原先已选 %s）', async equipped => {
  const save = vi.fn(async () => {});
  const page = (selected: boolean) => <AgentForm initial={agent({
    adapterType: 'acp', adapterConfig: { command: 'local-tool' }, skillIds: selected ? [skill.id] : [],
  })} skills={[skill]} onSave={save} />;
  const { rerender } = render(page(equipped));
  const box = screen.getByRole('checkbox', { name: /代码审查/ });
  fireEvent.click(box);
  fireEvent.click(box);
  rerender(page(!equipped));
  expect(box).toHaveProperty('checked', !equipped);
  fireEvent.change(screen.getByLabelText('简介'), { target: { value: '整理简报' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.not.objectContaining({ skillIds: expect.anything() }));
});

it('编辑期间有技能包被删除，只保存仍然存在的选择', async () => {
  const save = vi.fn(async () => {});
  const initial = agent({ adapterType: 'acp', adapterConfig: { command: 'local-tool' } });
  const other = { ...skill, id: 's2', name: '写作', slug: 'write' };
  const { rerender } = render(<AgentForm initial={{ ...initial, skillIds: [other.id] }}
    skills={[skill, other]} onSave={save} />);
  fireEvent.click(screen.getByRole('checkbox', { name: /代码审查/ }));
  expect(screen.getByText('已选 2 个')).toBeVisible();
  rerender(<AgentForm initial={initial} skills={[skill]} onSave={save} />);
  expect(screen.getByText('已选 1 个')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ skillIds: [skill.id] }));
});

it('编辑常驻技能包时只提交变更，卸下最后一个时提交空数组', async () => {
  const save = vi.fn(async () => {});
  const edit = vi.fn();
  const initial = agent({ adapterType: 'acp', adapterConfig: { command: 'local-tool' } });
  const page = (skillIds: string[]) => <AgentForm initial={{ ...initial, skillIds }}
    skills={[{ ...skill, sourceMissing: true }]} onSave={save} onEdit={edit} />;
  const { rerender } = render(page([]));
  const box = screen.getByRole('checkbox', { name: /代码审查/ });
  const submit = screen.getByRole('button', { name: '保存设置' });
  const manage = screen.getByRole('link', { name: '管理技能包' });
  expect(manage).toHaveAttribute('href', '/skills');
  expect(manage).toHaveAttribute('target', '_blank');
  expect(manage).toHaveAttribute('rel', 'noopener');
  expect(screen.getByText('文件缺失')).toBeVisible();
  expect(screen.getByText(skill.description)).toBeVisible();
  fireEvent.click(box);
  expect(edit).toHaveBeenCalled();
  expect(screen.getByText('已选 1 个')).toBeVisible();
  fireEvent.click(submit);
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ skillIds: [skill.id] }));
  rerender(page([skill.id]));
  expect(box).toBeChecked();
  fireEvent.click(box);
  fireEvent.click(box);
  fireEvent.click(submit);
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenLastCalledWith(expect.not.objectContaining({ skillIds: expect.anything() }));
  fireEvent.click(box);
  fireEvent.click(submit);
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ skillIds: [] }));
  rerender(page([skill.id]));
  expect(box).toBeChecked();
});

it('头像仅将图标目录下的独立 SVG 文件作为品牌图标显示', () => {
  const { container, rerender } = render(<Avatar avatar={providerIconPath('pi')} />);
  const icon = container.querySelector('img');
  expect(icon).toHaveAttribute('src', '/icons/pi.svg');
  expect(icon).toHaveAttribute('alt', '');
  expect(icon).toHaveClass('avatar-brand');

  for (const path of ['/icons/../pi.svg', '/icons/pi.png', '/icons/pi.svg?x']) {
    rerender(<Avatar avatar={path} />);
    expect(container.querySelector('img')).toBeNull();
  }
});

it.each(['/api/uploads/portrait-1', 'https://example.test/photo.png'])('普通头像图片 %s 保留原有展示方式', path => {
  const { container } = render(<Avatar avatar={path} />);
  const photo = container.querySelector('img');
  expect(photo).toHaveAttribute('src', path);
  expect(photo).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(photo).not.toHaveClass('avatar-brand');
});

it('工具绑定显示官方图标，保存其他字段保留原表情，只有手动恢复后才提交官方图标', async () => {
  vi.stubGlobal('fetch', async () => Response.json({
    adapterType: 'codex_cli', source: 'builtin', models: [{ id: 'base', name: 'Base' }],
  }));
  const save = vi.fn(async () => {});
  const { container } = render(<AgentForm initial={agent({ avatar: '🌿' })} onSave={save} />);
  await screen.findByRole('option', { name: /Base/ });
  expect(container.querySelector('.provider-binding img')).toHaveAttribute('src', '/icons/codex.svg');
  const avatar = screen.getByLabelText('头像');
  expect(avatar).toHaveValue('🌿');
  expect(screen.getByText('🌿')).toBeVisible();
  fireEvent.change(screen.getByLabelText('简介'), { target: { value: '整理简报' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ avatar: '🌿', bio: '整理简报' }));

  fireEvent.click(screen.getByRole('button', { name: '恢复官方图标' }));
  expect(save).toHaveBeenCalledOnce();
  expect(screen.queryByText('设置已保存')).toBeNull();
  expect(avatar).toHaveValue('/icons/codex.svg');
  expect(container.querySelectorAll('img[src="/icons/codex.svg"]')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: '恢复官方图标' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  await screen.findByText('设置已保存');
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ avatar: '/icons/codex.svg' }));

  fireEvent.change(avatar, { target: { value: '/icons/pi.svg' } });
  expect(screen.getByRole('button', { name: '恢复官方图标' })).toBeVisible();
  expect(container.querySelector('.provider-binding img')).toHaveAttribute('src', '/icons/codex.svg');
  fireEvent.change(avatar, { target: { value: ' /icons/codex.svg ' } });
  expect(screen.queryByRole('button', { name: '恢复官方图标' })).toBeNull();
});

it('旧工具没有官方图标时保留原绑定头像，实时预览图标、表情和空值', () => {
  const initial = agent({ adapterType: 'acp', adapterConfig: { command: 'local-tool' }, avatar: '🌿' });
  const { container } = render(<AgentForm initial={initial} onSave={vi.fn()} />);
  const avatar = screen.getByLabelText('头像');
  expect(avatar).toHaveAttribute('placeholder', '表情、/icons/... 或图片地址');
  expect(screen.queryByRole('button', { name: '恢复官方图标' })).toBeNull();
  fireEvent.change(avatar, { target: { value: ' /icons/kimi_code.svg ' } });
  expect(container.querySelector('img')).toHaveAttribute('src', '/icons/kimi_code.svg');
  expect(container.querySelector('.provider-binding')).toHaveTextContent('🌿');
  fireEvent.change(avatar, { target: { value: '🌻' } });
  expect(screen.getByText('🌻')).toBeVisible();
  fireEvent.change(avatar, { target: { value: '   ' } });
  expect(screen.getByText('🌱')).toBeVisible();
  expect(avatar).toHaveValue('   ');
});
