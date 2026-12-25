import type { AgentRun, ApprovalRequest, NotificationItem, NotificationsResponse } from '@z/shared';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { NotificationsPage } from '../src/NotificationsPage';
import { agent } from './fixtures';
import { mockVisibility } from './visibility';

const ivy = agent();
const base = { agent: ivy, createdAt: ivy.createdAt, read: false };
const approval: ApprovalRequest = {
  id: 'feed', agentId: ivy.id, postId: 'p1', commentId: 'c1', runId: null, title: '修改说明文档',
  planSummary: '补充安装步骤', proposedActions: ['写入文档'], status: 'pending',
  decisionNote: null, createdAt: ivy.createdAt, decidedAt: null,
};
const dm = { ...approval, id: 'dm', postId: null, commentId: null, title: '提交修改' };
const run: AgentRun = {
  id: 'r1', agentId: ivy.id, postId: null, triggerType: 'cron', triggerCommentId: null, promptText: '',
  status: 'failed', currentStep: '', logTail: '', errorMessage: '简报生成超时', permissionOverride: null,
  startedAt: null, finishedAt: ivy.createdAt, createdAt: ivy.createdAt,
};
const items: NotificationItem[] = [
  { ...base, id: 'approval:feed', kind: 'approval', approval, href: '/posts/p1#comment-c1' },
  { ...base, id: 'approval:dm', kind: 'approval', approval: dm, href: '/chat/a1' },
  { ...base, id: 'approval:old', kind: 'approval', read: true, href: '/posts/p1',
    approval: { ...approval, id: 'old', title: '旧方案', status: 'approved', decidedAt: ivy.createdAt } },
  { ...base, id: 'run_failed:r1', kind: 'run_failed', run, href: '/agents/a1' },
  { ...base, id: 'post:p2', kind: 'post', body: '今天的简报', postId: 'p2', href: '/posts/p2' },
  { ...base, id: 'comment:c2', kind: 'comment', body: '文档已备份', postId: 'p2', commentId: 'c2', href: '/posts/p2#comment-c2' },
];
const initial: NotificationsResponse = { items, unreadCount: 4, pendingApprovalCount: 2 };

function show(snapshot?: NotificationsResponse) {
  const visible = mockVisibility();
  const props = { revision: 0, agents: [ivy], onEvent: vi.fn(), onCounts: vi.fn(), initial: snapshot };
  return { ...render(<NotificationsPage {...props} />), props, visible, user: userEvent.setup() };
}

it('updates the author without discarding pending approval notes or the original snapshot', async () => {
  const { user, props, rerender } = show(initial);
  const note = screen.getAllByRole('textbox', { name: '审批备注' })[0]!;
  await user.type(note, '保留目录');
  rerender(<NotificationsPage {...props} agents={[agent({ displayName: '新名字', avatar: '🌙' })]} />);
  expect(screen.getAllByText('新名字')).toHaveLength(items.length);
  expect(screen.getAllByText('🌙')).toHaveLength(items.length);
  expect(note).toHaveValue('保留目录');
  expect(note).toHaveFocus();
  rerender(<NotificationsPage {...props} agents={[]} />);
  expect(screen.getAllByText('常春藤')).toHaveLength(items.length);
});

it('opens sources and shows just pending approvals or activity on the two filtered tabs', async () => {
  const request = vi.fn(async (url: string) => {
    const tab = new URL(url, 'http://localhost').searchParams.get('tab');
    return Response.json({ ...initial, items: items.filter(item => tab === 'all' ||
      (tab === 'approvals' ? item.kind === 'approval' : item.kind !== 'approval')) });
  });
  vi.stubGlobal('fetch', request);
  const { user, container } = show();
  expect(screen.getByRole('tab', { name: '全部', selected: true })).toBeVisible();
  expect(await screen.findAllByText('动态审批')).toHaveLength(2);
  expect(screen.getByText('私聊审批')).toBeVisible();
  expect(screen.getByText('旧方案')).toBeVisible();
  expect(screen.getByText('今天的简报')).toBeVisible();
  expect(screen.getByText('文档已备份')).toBeVisible();
  expect(container.querySelector('time')).toHaveAttribute('datetime', ivy.createdAt);
  for (const href of ['/posts/p1#comment-c1', '/chat/a1', '/agents/a1', '/posts/p2', '/posts/p2#comment-c2']) {
    expect(container.querySelector('a[href="' + href + '"]')).toBeVisible();
  }
  await user.click(screen.getByRole('tab', { name: '待审批' }));
  expect(await screen.findByText('修改说明文档')).toBeVisible();
  expect(screen.getByText('提交修改')).toBeVisible();
  expect(screen.queryByText('旧方案')).toBeNull();
  expect(screen.queryByText('简报生成超时')).toBeNull();
  await user.click(screen.getByRole('tab', { name: '提及与回复' }));
  expect(await screen.findByText('文档已备份')).toBeVisible();
  expect(screen.getByText('今天的简报')).toBeVisible();
  expect(screen.queryByText('简报生成超时')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  await user.click(screen.getByRole('tab', { name: '全部' }));
  expect(await screen.findByText('简报生成超时')).toBeVisible();
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    '/api/notifications?tab=all', '/api/notifications?tab=approvals',
    '/api/notifications?tab=mentions', '/api/notifications?tab=all',
  ]);
});

it('decides both feed and DM requests inline and forwards the server decisions', async () => {
  const approved = { ...approval, status: 'approved', decidedAt: ivy.createdAt, decisionNote: '保留原文' };
  const rejected = { ...dm, status: 'rejected', decidedAt: ivy.createdAt };
  const request = vi.fn(async (url: string) => Response.json(url.endsWith('approve') ? approved : rejected));
  vi.stubGlobal('fetch', request);
  const { user, props } = show(initial);
  expect(request).not.toHaveBeenCalled();
  await user.type(screen.getAllByRole('textbox', { name: '审批备注' })[0]!, '保留原文');
  await user.click(screen.getByRole('button', { name: '批准执行' }));
  expect(request).toHaveBeenCalledWith('/api/approvals/feed/approve', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ decisionNote: '保留原文' }),
  }));
  expect(props.onEvent).toHaveBeenCalledWith({ type: 'approval.updated', data: approved });
  expect(await screen.findByText('保留原文')).toBeVisible();
  expect(screen.getByRole('button', { name: '批准并执行' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: '拒绝' }));
  expect(request).toHaveBeenCalledWith('/api/approvals/dm/reject', expect.objectContaining({ method: 'POST' }));
  expect(props.onEvent).toHaveBeenCalledWith({ type: 'approval.updated', data: rejected });
  expect(await screen.findByText('已拒绝')).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('only dismisses visible rows, batching across kinds without deciding a pending request', async () => {
  const request = vi.fn(async (_url: string, options: RequestInit) => {
    const { ids } = JSON.parse(String(options.body));
    return Response.json({ seenIds: ids, unreadCount: 2, pendingApprovalCount: 2 });
  });
  vi.stubGlobal('fetch', request);
  const { user, props, visible } = show(initial);
  expect(screen.queryByRole('button', { name: /标为已读/ })).toBeNull();
  const dots = screen.getAllByLabelText('未读');
  expect(dots).toHaveLength(5);
  const note = screen.getAllByRole('textbox')[0]!;
  await user.type(note, '请保留');
  visible(dots[0]!);
  visible(dots[2]!);
  visible(dots[3]!, false);
  visible(dots[2]!);
  await waitFor(() => expect(screen.getAllByLabelText('未读')).toHaveLength(3));
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/notifications/seen', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ ids: ['approval:feed', 'run_failed:r1'] }),
  }));
  expect(props.onEvent).toHaveBeenCalledWith({ type: 'notifications.updated', data: {
    seenIds: ['approval:feed', 'run_failed:r1'], unreadCount: 2, pendingApprovalCount: 2,
  } });
  expect(note).toHaveValue('请保留');
  expect(note).toHaveFocus();
  expect(screen.getByRole('button', { name: '批准执行' })).toBeVisible();
  expect(screen.getByRole('button', { name: '批准并执行' })).toBeVisible();
});

it('discards an older refresh that finishes after a newer revision without losing the approval draft', async () => {
  let finish!: (response: Response) => void;
  const old = new Promise<Response>(resolve => { finish = resolve; });
  vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(old).mockResolvedValueOnce(Response.json({
    ...initial, items: items.slice(0, 1), unreadCount: 1, pendingApprovalCount: 1,
  })));
  const { user, props, rerender } = show(initial);
  await user.type(screen.getAllByRole('textbox')[0]!, '暂存备注');
  rerender(<NotificationsPage {...props} revision={1} />);
  rerender(<NotificationsPage {...props} revision={2} />);
  await waitFor(() => expect(screen.queryByText('提交修改')).toBeNull());
  await act(async () => finish(Response.json(initial)));
  expect(screen.getByRole('textbox')).toHaveValue('暂存备注');
  expect(props.onCounts).toHaveBeenCalledTimes(1);
  expect(props.onCounts).toHaveBeenLastCalledWith({ unreadCount: 1, pendingApprovalCount: 1 });
});

it('leaves dots untouched in a background tab or behind a dialog and retries a failed confirmation', async () => {
  const request = vi.fn()
    .mockRejectedValueOnce(new Error('断网'))
    .mockResolvedValueOnce(Response.json({ seenIds: ['comment:c2'], unreadCount: 4, pendingApprovalCount: 2 }));
  vi.stubGlobal('fetch', request);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const { visible, props } = show(initial);
  const dot = screen.getAllByLabelText('未读').at(-1)!;
  visible(dot);
  const modal = document.createElement('dialog');
  document.body.appendChild(modal);
  try {
    modal.open = true;
    visibility.mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(request).not.toHaveBeenCalled();
    modal.open = false;
    act(() => { modal.dispatchEvent(new Event('close')); });
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    expect(dot).toBeVisible();
    expect(props.onEvent).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(dot).not.toBeInTheDocument());
    expect(request).toHaveBeenCalledTimes(2);
    expect(screen.getAllByLabelText('未读')).toHaveLength(4);
  } finally { modal.remove(); }
});

it('a late receipt cannot clear a newer reply or an offscreen post in the same thread', async () => {
  let finish!: (response: Response) => void;
  const write = new Promise<Response>(resolve => { finish = resolve; });
  const newer = { ...base, id: 'comment:c3', kind: 'comment', body: '新到的消息',
    postId: 'p2', commentId: 'c3', href: '/posts/p2#comment-c3' };
  const after = { ...initial, items: [newer, ...items.slice(-2)], unreadCount: 1, pendingApprovalCount: 0 };
  const request = vi.fn().mockReturnValueOnce(write).mockResolvedValueOnce(Response.json(after));
  vi.stubGlobal('fetch', request);
  const { visible, props, rerender } = show(initial);
  visible(screen.getAllByLabelText('未读').at(-1)!);
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  rerender(<NotificationsPage {...props} revision={1} />);
  expect(await screen.findByText('新到的消息')).toBeVisible();
  await act(async () => finish(Response.json({ seenIds: ['comment:c2'], unreadCount: 1, pendingApprovalCount: 0 })));
  expect(screen.getAllByLabelText('未读')).toHaveLength(2);
  expect(screen.getByText('新到的消息').closest('article')?.querySelector('.inbox-unread')).toBeTruthy();
  expect(screen.getByText('今天的简报').closest('article')?.querySelector('.inbox-unread')).toBeTruthy();
  expect(props.onCounts).toHaveBeenLastCalledWith({ unreadCount: 1, pendingApprovalCount: 0 });
});

it('removes dots on another device’s receipt without refetching the list or losing a draft', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const { rerender, props, user } = show(initial);
  const note = screen.getAllByRole('textbox')[0]!;
  await user.type(note, '草稿');
  rerender(<NotificationsPage {...props} seenIds={new Set(['post:p2', 'approval:feed'])} />);
  expect(screen.getAllByLabelText('未读')).toHaveLength(3);
  expect(note).toHaveValue('草稿');
  expect(request).not.toHaveBeenCalled();
});
