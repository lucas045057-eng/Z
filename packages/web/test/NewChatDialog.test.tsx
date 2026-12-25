import type { ChatSummary } from '@z/shared';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { NewChatDialog } from '../src/NewChatDialog';
import { agent } from './fixtures';

const summary: ChatSummary = {
  agent: agent({ adapterConfig: { model: 'mini' }, handleAliases: ['原名'] }),
  activeRuns: [], pendingApprovals: 0, unreadOrPending: false, lastTurn: null,
};
const archived = { ...summary, agent: agent({ id: 'a3', handle: 'old', displayName: '旧助手', lifecycleStatus: 'archived' }) };

it('finds a chat by name or handle and navigates without sending or resetting a conversation', async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const muted = { ...summary, agent: agent({ id: 'a2', handle: 'fern', displayName: '蕨菜', lifecycleStatus: 'muted' }) };
  render(<NewChatDialog chats={[summary, archived, muted]} onClose={onClose} />);
  const dialog = within(screen.getByRole('dialog', { name: '新聊天' }));
  const search = dialog.getByRole('searchbox');
  expect(search).toHaveFocus();
  expect(dialog.getAllByRole('link')).toHaveLength(2);
  expect(dialog.queryByText('旧助手')).toBeNull();
  expect(dialog.getByRole('link', { name: /常春藤/ })).toHaveTextContent('Codex · mini');
  await user.type(search, '@原名');
  expect(dialog.getByRole('link')).toHaveTextContent('@ivy');
  await user.clear(search);
  await user.type(search, '春藤');
  expect(dialog.getByRole('link')).toHaveTextContent('@ivy');
  await user.type(search, 'x');
  expect(dialog.getByRole('status')).toHaveTextContent('没有找到匹配的 Agent');
  await user.click(dialog.getByRole('button', { name: '清除搜索' }));
  expect(search).toHaveFocus();
  await user.type(search, ' @FER ');
  const result = dialog.getByRole('link');
  expect(result).toHaveAttribute('href', '/chat/a2');
  await user.click(result);
  expect(location.pathname).toBe('/chat/a2');
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});

it('only dismisses on an outside click when the pointer also started outside', () => {
  const onClose = vi.fn();
  render(<NewChatDialog chats={[summary]} onClose={onClose} />);
  const dialog = screen.getByRole('dialog');
  fireEvent.pointerDown(screen.getByRole('searchbox'));
  fireEvent.pointerUp(dialog);
  fireEvent.click(dialog);
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.pointerDown(dialog);
  fireEvent.pointerUp(dialog);
  fireEvent.click(dialog);
  expect(onClose).toHaveBeenCalledOnce();
});

it('closes before handing off to Agent creation when no active contacts remain', async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  const onCreate = vi.fn();
  const { rerender } = render(<NewChatDialog chats={[archived]} onClose={onClose} />);
  expect(screen.getByRole('status')).toHaveTextContent('还没有可以私聊的 Agent');
  expect(screen.queryByRole('button', { name: '新建 Agent' })).toBeNull();
  rerender(<NewChatDialog chats={[archived]} onClose={onClose} onCreate={onCreate} />);
  await user.click(screen.getByRole('button', { name: '新建 Agent' }));
  expect(onClose).toHaveBeenCalledBefore(onCreate);
  expect(onCreate).toHaveBeenCalledTimes(1);
});
