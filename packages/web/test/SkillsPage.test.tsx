import { useState } from 'react';
import type { InspectedSkill, Skill } from '@z/shared';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { SkillsPage } from '../src/SkillsPage';
import { agent, skill } from './fixtures';

const preview: InspectedSkill = {
  name: '审查助手', slug: '审查助手', description: '检查代码与测试',
  resolvedPath: 'C:\\review\\SKILL.md', content: '先看测试。', truncated: false,
};
const linked: Skill = { ...skill, sourceMode: 'linked', sourcePath: preview.resolvedPath, content: '', agentIds: ['a1'] };

function Page({ initial = [], local = true }: { initial?: Skill[]; local?: boolean }) {
  const [skills, setSkills] = useState(initial);
  return <SkillsPage skills={skills} agents={[agent()]} isLoopback={local} onEvent={event => {
    if (event.type === 'skills.updated') setSkills(event.data);
  }} />;
}

function respondWith(skills: Skill[], inspected = preview) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/skills/inspect-path') return Response.json(inspected);
    if (!init?.method) return Response.json(skills);
    return Response.json(skills[0] ?? { ok: true });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const button = (name: string) => screen.getByRole('button', { name });
const field = (name: string) => screen.getByRole('textbox', { name });
const bodyLabel = '技能正文 (Markdown)';

it('starts empty and creates an inline skill with a server-generated slug', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([skill]);
  render(<Page />);
  expect(screen.getByText('还没有技能包')).toBeVisible();
  await user.click(button('添加技能包'));
  expect(field('名称')).toBeRequired();
  await user.type(field('名称'), ' 代码审查 ');
  expect(button('保存')).toBeDisabled();
  await user.type(field(bodyLabel), '检查改动');
  await user.click(button('保存'));
  expect(fetch).toHaveBeenCalledWith('/api/skills', expect.objectContaining({ method: 'POST' }));
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({
    name: '代码审查', sourceMode: 'inline', description: '', content: '检查改动',
  });
  const card = within(await screen.findByRole('article', { name: '代码审查' }));
  expect(card.getByText('/review')).toBeVisible();
  expect(card.getByText('未装备')).toBeVisible();
  expect(card.getByText('内置')).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the draft and displays a server error for a conflicting slug', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]).mockResolvedValueOnce(Response.json({ error: '该技能标识已存在' }, { status: 409 }));
  render(<Page />);
  await user.click(button('添加技能包'));
  await user.type(field('名称'), '评估');
  await user.type(field('调用标识'), '/review');
  await user.type(field(bodyLabel), '内容');
  await user.click(button('保存'));
  expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('该技能标识已存在');
  expect(field(bodyLabel)).toHaveValue('内容');
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toMatchObject({ slug: 'review' });
});

it('rejects invalid slugs and a Markdown body over the inline limit before sending', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  render(<Page />);
  await user.click(button('添加技能包'));
  const input = screen.getByLabelText('选择技能文件');
  await user.upload(input, new File(['a'.repeat(200_001)], 'large.md'));
  expect(await screen.findByRole('alert')).toHaveTextContent('200000');
  await user.upload(input, new File(['检查测试'], 'ok.md'));
  await screen.findByDisplayValue('ok');
  await user.type(field('调用标识'), '-oops');
  await user.click(button('保存'));
  expect(await screen.findByRole('alert')).toHaveTextContent('技能标识');
  expect(fetch).not.toHaveBeenCalled();
});

it('fills the manual form in the browser from Markdown or a filename and rejects oversized files', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  render(<Page local={false} />);
  await user.click(button('添加技能包'));
  const input = screen.getByLabelText('选择技能文件');
  expect(input).toHaveAttribute('accept', '.md,.markdown,.txt');
  const text = '---\nname: 审查\ndescription: 逐项检查\n---\n# 任务\n检查测试';
  await user.upload(input, new File([text], 'SKILL.md'));
  expect(await screen.findByDisplayValue('审查')).toBe(field('名称'));
  expect(field('简介')).toHaveValue('逐项检查');
  expect(field(bodyLabel)).toHaveValue('# 任务\n检查测试');
  await user.upload(input, new File(['请描述画面'], '看图.txt'));
  expect(await screen.findByDisplayValue('看图')).toBe(field('名称'));
  expect(field('简介')).toHaveValue('');
  await user.upload(input, new File([new Uint8Array(256 * 1024 + 1)], 'large.md'));
  expect(await screen.findByRole('alert')).toHaveTextContent('256 KiB');
  expect(field(bodyLabel)).toHaveValue('请描述画面');
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['inline', 'linked'] as const)('previews a folder and imports it as %s', async sourceMode => {
  const user = userEvent.setup();
  const fetch = respondWith([sourceMode === 'inline' ? skill : linked], { ...preview, truncated: true });
  render(<Page />);
  await user.click(button('添加技能包'));
  await user.click(button('从本机路径导入'));
  await user.type(field('本机路径'), 'C:\\review');
  await user.click(button('读取预览'));
  expect(fetch).toHaveBeenCalledWith('/api/skills/inspect-path', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ path: 'C:\\review' }),
  }));
  expect(await screen.findByText(preview.resolvedPath)).toBeVisible();
  expect(screen.getByText(/截断/)).toBeVisible();
  expect(field('名称')).toHaveValue('审查助手');
  expect(field('调用标识')).toHaveValue('审查助手');
  expect(field('简介')).toHaveValue('检查代码与测试');
  await user.clear(field('调用标识'));
  await user.type(field('调用标识'), 'review');
  if (sourceMode === 'linked') {
    await user.click(screen.getByRole('radio', { name: /关联原路径/ }));
    expect(screen.queryByLabelText(bodyLabel)).toBeNull();
  } else {
    expect(screen.getByRole('radio', { name: /拷贝导入到 Z/ })).toBeChecked();
    expect(field(bodyLabel)).toHaveValue('先看测试。');
    await user.type(field(bodyLabel), '再看实现。');
  }
  await user.click(button('保存'));
  expect(fetch).toHaveBeenCalledWith('/api/skills', expect.objectContaining({ method: 'POST' }));
  expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({
    name: '审查助手', slug: 'review', description: '检查代码与测试', sourceMode,
    ...(sourceMode === 'inline' ? { content: '先看测试。再看实现。' } : { sourcePath: preview.resolvedPath }),
  });
  expect(await screen.findByText(sourceMode === 'inline' ? '内置' : '关联本机')).toBeVisible();
});

it('requires another preview after a path change and never saves a stale preview', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  render(<Page />);
  await user.click(button('添加技能包'));
  await user.click(button('从本机路径导入'));
  await user.type(field('本机路径'), 'C:\\review');
  await user.click(button('读取预览'));
  expect(await screen.findByText(preview.resolvedPath)).toBeVisible();
  await user.type(field('本机路径'), '2');
  expect(screen.queryByText(preview.resolvedPath)).toBeNull();
  await user.keyboard('{Enter}');
  expect(fetch).not.toHaveBeenCalledWith('/api/skills', expect.anything());
});

it('explains how to fill from a file on LAN and hides path reading', async () => {
  const user = userEvent.setup();
  render(<Page local={false} />);
  await user.click(button('添加技能包'));
  await user.click(button('从本机路径导入'));
  expect(screen.getByText(/仅在电脑本机支持读取本机路径/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '读取预览' })).toBeNull();
  expect(screen.queryByLabelText('本机路径')).toBeNull();
  await user.click(button('手动新建'));
  expect(button('从文件填充 (.md)')).toBeVisible();
});

it('saves inline changes without resending untouched fields', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([{ ...skill, description: '新简介' }]);
  render(<Page initial={[skill]} />);
  await user.click(button('编辑'));
  expect(field(bodyLabel)).toHaveValue('检查改动');
  await user.clear(field('简介'));
  await user.type(field('简介'), '新简介');
  await user.type(field(bodyLabel), '！');
  await user.click(button('保存'));
  expect(fetch).toHaveBeenCalledWith('/api/skills/s1', expect.objectContaining({ method: 'PATCH' }));
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({ description: '新简介', content: '检查改动！' });
  expect(await screen.findByText('新简介')).toBeVisible();
});

it('allows only metadata changes to linked skills on LAN', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([{ ...linked, name: '代码审查新版' }]);
  render(<Page initial={[linked]} local={false} />);
  await user.click(button('编辑'));
  expect(field('本机路径')).toHaveAttribute('readonly');
  expect(screen.queryByRole('button', { name: /预览|独立副本/ })).toBeNull();
  await user.type(field('名称'), '新版');
  await user.click(button('保存'));
  expect(fetch).toHaveBeenCalledWith('/api/skills/s1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ name: '代码审查新版' }),
  }));
});

it('rereads the current path for conversion and preserves the curated name and slug', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([skill]);
  render(<Page initial={[{ ...linked, sourceMissing: true }]} />);
  expect(screen.getByText('文件缺失')).toBeVisible();
  expect(screen.getByTitle(preview.resolvedPath)).toBeVisible();
  expect(screen.getByText('已装备 1 位 Agent')).toBeVisible();
  await user.click(button('编辑'));
  await user.clear(field('本机路径'));
  await user.type(field('本机路径'), 'C:\\review');
  await user.click(button('重新读取预览'));
  expect(await within(screen.getByRole('dialog')).findByText(preview.resolvedPath)).toBeVisible();
  fetch.mockResolvedValueOnce(Response.json({ ...preview, content: '最新内容' }));
  await user.click(button('转为 Z 内独立副本'));
  expect(await screen.findByDisplayValue('最新内容')).toBe(field(bodyLabel));
  expect(field('调用标识')).toHaveValue('review');
  expect(field('名称')).toHaveValue('代码审查');
  expect(fetch.mock.calls[1]![0]).toBe('/api/skills/inspect-path');
  expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({ path: 'C:\\review' });
  await user.click(button('保存'));
  expect(JSON.parse(String(fetch.mock.calls[2]![1]?.body))).toEqual({ sourceMode: 'inline', content: '最新内容' });
  expect(await screen.findByText('内置')).toBeVisible();
});

it('cancels deletion without writing, then deletes only on confirmation', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  render(<Page initial={[linked]} />);
  await user.click(button('删除'));
  expect(screen.getByText('删除这个技能包？已装备它的 Agent 会自动卸下。')).toBeVisible();
  await user.click(button('取消'));
  expect(fetch).not.toHaveBeenCalled();
  await user.click(button('删除'));
  await user.click(button('确认删除'));
  expect(fetch).toHaveBeenCalledWith('/api/skills/s1', { method: 'DELETE' });
  expect(await screen.findByText('还没有技能包')).toBeVisible();
});

it('does not replace a newer skill event with a late refresh', async () => {
  const user = userEvent.setup();
  let resolve!: (response: Response) => void;
  const refresh = new Promise<Response>(done => { resolve = done; });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ ok: true })).mockReturnValueOnce(refresh));
  const props = { agents: [], isLoopback: true, onEvent: vi.fn() };
  const { rerender } = render(<SkillsPage {...props} skills={[skill]} />);
  await user.click(button('删除'));
  await user.click(button('确认删除'));
  rerender(<SkillsPage {...props} skills={[{ ...skill, id: 's2' }]} />);
  await act(async () => { resolve(Response.json([])); });
  expect(props.onEvent).not.toHaveBeenCalled();
});
