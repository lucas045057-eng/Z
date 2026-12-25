import { useState } from 'react';
import type { AgentList } from '@z/shared';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { ListsPage } from '../src/ListsPage';
import { agent } from './fixtures';

const agents = [agent(), agent({ id: 'a2', handle: 'sun', displayName: '向日葵', avatar: '🌻' })];
const list: AgentList = {
  id: 'l1', name: '园艺', description: '花园观察笔记', agentIds: ['a2'], isPinned: false, pinOrder: 0,
  createdAt: '2026-12-19T01:30:00.000Z', updatedAt: '2026-12-19T01:30:00.000Z',
};
const pinned = { ...list, isPinned: true };
const other = { ...pinned, id: 'l2', name: '日报', pinOrder: 3 };

function Page({ initial, listId }: { initial: AgentList[]; listId?: string }) {
  const [lists, setLists] = useState(initial);
  return <ListsPage listId={listId} lists={lists} agents={agents} onEvent={event => {
    if (event.type === 'lists.updated') setLists(event.data);
  }}><p>筛选后的动态</p></ListsPage>;
}

function respondWith(lists: AgentList[], result: object = lists[0] ?? { ok: true }) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/lists' && !init?.method) return Response.json(lists);
    return Response.json(result);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

it('starts empty, requires a nonblank name and creates a pinned list with selected agents', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([pinned]);
  render(<Page initial={[]} />);
  expect(screen.getByText(/还没有列表/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: /新建列表/ }));
  const dialog = within(screen.getByRole('dialog', { name: '新建列表' }));
  const name = dialog.getByRole('textbox', { name: '列表名称' });
  expect(name).toBeRequired();
  await user.type(name, '  ');
  expect(dialog.getByRole('button', { name: '创建列表' })).toBeDisabled();
  await user.type(name, '园艺 ');
  await user.type(dialog.getByRole('textbox', { name: '描述' }), '花园观察笔记');
  await user.click(dialog.getByRole('checkbox', { name: /@sun/ }));
  await user.click(dialog.getByRole('checkbox', { name: '置顶到首页顶部' }));
  await user.click(dialog.getByRole('button', { name: '创建列表' }));
  expect(fetch).toHaveBeenCalledWith('/api/lists', expect.objectContaining({ method: 'POST' }));
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({
    name: '园艺', description: '花园观察笔记', agentIds: ['a2'], isPinned: true,
  });
  expect(await screen.findByRole('link', { name: '园艺' })).toHaveAttribute('href', '/lists/l1');
  expect(screen.getByText('花园观察笔记')).toBeVisible();
  expect(screen.getByText('🌻')).toBeVisible();
  expect(screen.getByText('1 位成员')).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('prefills the editor and updates member selection and name without losing the description', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([{ ...list, name: '植物', agentIds: ['a1'] }]);
  render(<Page initial={[list]} />);
  await user.click(screen.getByRole('button', { name: '编辑' }));
  const dialog = within(screen.getByRole('dialog', { name: '编辑列表' }));
  expect(dialog.getByRole('checkbox', { name: /@sun/ })).toBeChecked();
  expect(dialog.getByRole('button', { name: /保存/ })).toBeDisabled();
  const name = dialog.getByRole('textbox', { name: '列表名称' });
  await user.clear(name);
  await user.type(name, '植物');
  await user.click(dialog.getByRole('checkbox', { name: /@sun/ }));
  await user.click(dialog.getByRole('checkbox', { name: /@ivy/ }));
  await user.click(dialog.getByRole('button', { name: /保存/ }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l1', expect.objectContaining({ method: 'PATCH' }));
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toMatchObject({ name: '植物', agentIds: ['a1'] });
  expect(await screen.findByRole('link', { name: '植物' })).toBeVisible();
  expect(screen.getByText('花园观察笔记')).toBeVisible();
});

it('allows cancelling an inline delete confirmation and only deletes after confirmation', async () => {
  const user = userEvent.setup();
  const fetch = respondWith([]);
  render(<Page initial={[list]} />);
  await user.click(screen.getByRole('button', { name: '删除' }));
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(fetch).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '删除' }));
  await user.click(screen.getByRole('button', { name: '确认删除' }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l1', { method: 'DELETE' });
  expect(await screen.findByText(/还没有列表/)).toBeVisible();
});

it('pins and unpins without sending member or metadata changes', async () => {
  const user = userEvent.setup();
  const pin = respondWith([pinned]);
  render(<Page initial={[list]} />);
  await user.click(screen.getByRole('button', { name: '置顶' }));
  expect(pin).toHaveBeenCalledWith('/api/lists/l1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ isPinned: true }),
  }));
  const unpin = respondWith([list]);
  await user.click(await screen.findByRole('button', { name: '取消置顶' }));
  expect(unpin).toHaveBeenCalledWith('/api/lists/l1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ isPinned: false }),
  }));
  expect(await screen.findByRole('button', { name: '置顶' })).toBeEnabled();
});

it('disables a sixth pin both on the card and in the modal', async () => {
  const user = userEvent.setup();
  const five = Array.from({ length: 5 }, (_, i) => ({ ...pinned, id: 'p' + i, name: '关注' + i, pinOrder: i }));
  render(<Page initial={[...five, list]} />);
  expect(screen.getByRole('button', { name: '置顶' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: /新建列表/ }));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByRole('checkbox', { name: '置顶到首页顶部' })).toBeDisabled();
  expect(dialog.getByText(/最多置顶 5 个列表/)).toBeVisible();
});

it('explains a disabled pin on the detail page without relying on mouse hover', () => {
  const five = Array.from({ length: 5 }, (_, i) => ({ ...pinned, id: 'p' + i, pinOrder: i }));
  render(<Page initial={[...five, list]} listId={list.id} />);
  expect(screen.getByRole('button', { name: '置顶' })).toBeDisabled();
  expect(screen.getByText(/最多置顶 5 个列表/)).toBeVisible();
});

it('shows a 409 pin conflict from another session and keeps the editor open', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: '最多置顶 5 个列表' }, { status: 409 })));
  render(<Page initial={[list]} />);
  await user.click(screen.getByRole('button', { name: '编辑' }));
  await user.click(screen.getByRole('checkbox', { name: '置顶到首页顶部' }));
  await user.click(screen.getByRole('button', { name: /保存/ }));
  expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('最多置顶 5 个列表');
  expect(screen.getByRole('textbox', { name: '列表名称' })).toHaveValue('园艺');
});

it.each(['上移', '下移'])('persists both sides of a pinned reorder with %s and disables boundary controls', async action => {
  const user = userEvent.setup();
  const fetch = respondWith([{ ...other, pinOrder: 0 }, { ...pinned, pinOrder: 1 }]);
  render(<Page initial={[other, pinned]} />);
  const first = within(screen.getByRole('article', { name: '园艺' }));
  const last = within(screen.getByRole('article', { name: '日报' }));
  expect(first.getByRole('button', { name: '上移' })).toBeDisabled();
  expect(last.getByRole('button', { name: '下移' })).toBeDisabled();
  await user.click((action === '上移' ? last : first).getByRole('button', { name: action }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l2', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ pinOrder: 0 }),
  }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ pinOrder: 1 }),
  }));
  expect(screen.getAllByRole('article')[0]).toHaveAccessibleName('日报');
});

it('resyncs with the server if an adjacent list disappears during a reorder', async () => {
  const user = userEvent.setup();
  const moved = { ...other, pinOrder: 0 };
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json(moved))
    .mockResolvedValueOnce(Response.json({ error: '列表不存在' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json([moved])));
  render(<Page initial={[pinned, other]} />);
  await user.click(within(screen.getByRole('article', { name: '日报' })).getByRole('button', { name: '上移' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('列表不存在');
  expect(screen.queryByRole('article', { name: '园艺' })).toBeNull();
  expect(screen.getByRole('button', { name: '下移' })).toBeDisabled();
});

it('ignores a late list snapshot after navigating away', async () => {
  const user = userEvent.setup();
  let respond!: (response: Response) => void;
  const snapshot = new Promise<Response>(resolve => { respond = resolve; });
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(pinned)).mockReturnValueOnce(snapshot);
  vi.stubGlobal('fetch', fetch);
  const onEvent = vi.fn();
  const { unmount } = render(<ListsPage agents={agents} lists={[list]} onEvent={onEvent} />);
  await user.click(screen.getByRole('button', { name: '置顶' }));
  expect(fetch).toHaveBeenCalledTimes(2);
  unmount();
  await act(async () => { respond(Response.json([pinned])); });
  expect(onEvent).not.toHaveBeenCalled();
});

it('keeps metadata from a concurrent update when saving a different field', async () => {
  const user = userEvent.setup();
  const props = { agents, onEvent: vi.fn() };
  const fetch = respondWith([{ ...list, name: '植物', description: '同步的描述' }]);
  const { rerender } = render(<ListsPage {...props} lists={[list]} />);
  await user.click(screen.getByRole('button', { name: '编辑' }));
  const name = screen.getByRole('textbox', { name: '列表名称' });
  await user.clear(name);
  await user.type(name, '植物');
  rerender(<ListsPage {...props} lists={[{ ...list, description: '同步的描述' }]} />);
  expect(screen.getByRole('textbox', { name: '描述' })).toHaveValue('同步的描述');
  await user.click(screen.getByRole('button', { name: /保存/ }));
  expect(fetch).toHaveBeenCalledWith('/api/lists/l1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ name: '植物' }),
  }));
});

it('shows members, edit and pin controls and prioritizes member mentions on the detail page', async () => {
  const user = userEvent.setup();
  render(<Page initial={[list]} listId="l1" />);
  expect(screen.getByRole('link', { name: /返回/ })).toHaveAttribute('href', '/lists');
  expect(screen.getByRole('heading', { name: '园艺' })).toBeVisible();
  expect(screen.getByRole('link', { name: /向日葵/ })).toHaveAttribute('href', '/agents/a2');
  expect(screen.getByRole('button', { name: '置顶' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '编辑' })).toBeEnabled();
  expect(screen.getByText('筛选后的动态')).toBeVisible();
  await user.type(screen.getByRole('textbox'), '@');
  expect(screen.getAllByRole('option')[0]).toHaveAccessibleName(/@sun/);
  await user.keyboard('{Enter}');
  expect(screen.getByRole('textbox')).toHaveValue('@sun ');
});

it('replaces a deleted detail page with a way back instead of retaining its feed or composer', () => {
  const props = { agents, onEvent: vi.fn(), listId: 'l1' };
  const { rerender } = render(<ListsPage {...props} lists={[list]}>旧动态</ListsPage>);
  rerender(<ListsPage {...props} lists={[]}>旧动态</ListsPage>);
  expect(screen.getByText(/列表不存在|列表已删除/)).toBeVisible();
  expect(screen.getByRole('link', { name: /返回/ })).toHaveAttribute('href', '/lists');
  expect(screen.queryByText('旧动态')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
});
