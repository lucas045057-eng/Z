import type { AgentRun, ApprovalRequest, Attachment, Comment, Post } from '@z/shared';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import Moments from '../src/Moments';
import { PostCard } from '../src/PostCard';
import { snapshot } from '../src/realtime';
import { agent, makePost } from './fixtures';
import { mockVisibility } from './visibility';

const now = '2026-12-19T01:30:00.000Z';
const approval: ApprovalRequest = {
  id: 'ap1', postId: 'p1', agentId: 'a1', commentId: null, runId: null, status: 'pending',
  title: '整理文档', planSummary: '将旧文件移入归档目录', proposedActions: ['移动说明文件'],
  createdAt: now, decisionNote: null, decidedAt: null,
};
const run: AgentRun = {
  id: 'r1', postId: 'p1', agentId: 'a1', triggerType: 'comment', triggerCommentId: null,
  promptText: '执行检查', status: 'running', currentStep: '校对文档', logTail: '初始日志',
  errorMessage: null, permissionOverride: null, startedAt: now, finishedAt: null, createdAt: now,
};
const comment: Comment = {
  id: 'c1', postId: 'p1', isBookmarked: false, isHidden: false, parentCommentId: null, authorType: 'agent', authorAgentId: 'a1',
  authorAgent: agent(), body: '**确认完成**，交给 @苔藓', runId: null, createdAt: now,
  attachments: [], mentionedAgentIds: [], evidence: {}, approvalRequests: [],
};
const humanComment: Comment = { ...comment, id: 'c2', authorType: 'human', authorAgentId: null,
  authorAgent: null, body: '继续整理' };
const file: Attachment = {
  id: 'f1', ownerId: 'p1', ownerType: 'post', originalName: '记录.txt', mimeType: 'text/plain',
  sizeBytes: 2048, storedRelPath: '2026-12/f1.txt', localSourcePath: 'E:/记录.txt',
  isImage: false, createdAt: now, url: '/api/uploads/f1',
};

function show(changes: Partial<Post> = {}, expandComments?: boolean) {
  const props = {
    post: makePost(changes), expandComments, agents: [agent(), agent({ id: 'a2', handle: '苔藓', displayName: '苔藓' })],
    human: { displayName: '园丁', avatar: '🌱' }, runLogs: {}, onEvent: vi.fn(),
  };
  const view = render(<PostCard {...props} />);
  return { ...view, props, user: userEvent.setup() };
}

function respond(value: unknown, status = 200) {
  const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(value, { status }));
  vi.stubGlobal('fetch', request);
  return request;
}

describe('动态卡片', () => {
  it('renders GFM while blocking raw HTML, unsafe links and remote tracking pixels', () => {
    const { container } = show({
      body: [
        '<script>window.injected=true</script>', '', '<img src=x onerror=alert(1)>', '',
        '~~旧版~~ [新文档](https://example.com/doc) [邮件](mailto:garden@example.com)',
        '[危险](javascript:alert%281%29) [伪装](data:text/html,abc) ![像素](https://example.com/pixel)',
      ].join('\n'),
    });
    expect(container.querySelector('script, [onerror], img[src*="pixel"]')).toBeNull();
    expect(container.querySelector('del')).toHaveTextContent('旧版');
    expect(screen.queryByRole('link', { name: /危险|伪装/ })).toBeNull();
    const link = screen.getByRole('link', { name: '新文档' });
    expect(link).toHaveAttribute('href', 'https://example.com/doc');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByRole('link', { name: '邮件' })).toHaveAttribute('href', 'mailto:garden@example.com');
  });

  it('links formatted mentions without changing code, addresses or existing linked images', () => {
    const { container } = show({
      body: '请 **@苔藓** 确认，`@苔藓`，mail@苔藓 [![成果](https://example.com/preview)](https://example.com/full)',
    });
    expect(screen.getByRole('link', { name: '@苔藓' })).toHaveAttribute('href', '/agents/a2');
    expect(container.querySelector('code')).toHaveTextContent('@苔藓');
    expect(container.querySelector('a a')).toBeNull();
    expect(screen.getByRole('link', { name: '成果' })).toHaveAttribute('href', 'https://example.com/full');
  });

  it('keeps the original text and destination of a mention after renaming an agent', () => {
    const { props, rerender } = show({ body: '请 @ivy 确认' });
    rerender(<PostCard {...props} agents={[agent({ handle: '新版', handleAliases: ['ivy'] })]} />);
    expect(screen.getByRole('link', { name: '@ivy' })).toHaveAttribute('href', '/agents/a1');
  });

  it('uses live profile and status updates over stale author snapshots', () => {
    const { props, rerender } = show({ source: 'cron' });
    const renamed = agent({ displayName: '竹叶', runtimeStatus: 'running' });
    rerender(<PostCard {...props} agents={[renamed]} />);
    expect(screen.getByRole('link', { name: /竹叶$/ })).toHaveAttribute('href', '/agents/a1');
    expect(screen.queryByText('定时简报')).toBeNull();
    expect(screen.getByText(/干活中/)).toBeVisible();
    rerender(<PostCard {...props} post={makePost({
      source: 'human', category: 'memo', authorType: 'human', authorAgent: null, authorAgentId: null,
    })} />);
    expect(screen.getByText('园丁')).toBeVisible();
    expect(screen.getByText('备忘')).toBeVisible();
    expect(screen.queryByText(/干活中/)).toBeNull();
  });

  it('links the timestamp separately from the author without a category badge', () => {
    show({ id: 'post-42', category: 'info' });
    expect(screen.getByRole('link', { name: /常春藤$/ })).toHaveAttribute('href', '/agents/a1');
    expect(screen.queryByText('信息获取')).toBeNull();
    const detail = screen.getByRole('link', { name: /查看动态详情/ });
    expect(detail).toHaveAttribute('href', '/posts/post-42');
    expect(detail.querySelector('time')).toHaveAttribute('datetime', now);
  });

  it('keeps evidence collapsed and shows structured links, files, diffs and errors on demand', async () => {
    const { user } = show({ evidence: {
      links: [{ title: '变更记录', url: 'http://example.com' }, 'javascript:alert(1)'],
      filesChanged: [{ path: 'src/index.ts' }], gitDiff: '-旧名称\n+新名称',
      artifacts: [{ name: '构建产物', path: '/tmp/out.zip' }], logs: ['编译中'],
      toolCalls: [{ name: '检查', args: ['文档'] }], error: '文件不存在',
    } });
    const button = screen.getByRole('button', { name: /查看原始证据/ });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('src/index.ts')).toBeNull();
    await user.click(button);
    expect(screen.getByRole('link', { name: '变更记录' })).toHaveAttribute('href', 'http://example.com');
    expect(screen.queryByRole('link', { name: /javascript/ })).toBeNull();
    for (const text of ['src/index.ts', '+新名称', '-旧名称', '构建产物', '编译中', '文件不存在']) {
      expect(screen.getByText(text)).toBeVisible();
    }
    expect(screen.getByText(/"args"/)).toHaveTextContent('文档');
    await user.click(button);
    expect(screen.queryByText('src/index.ts')).toBeNull();
  });

  it.each([
    ['批准执行', 'approve', 'approved', '已批准'],
    ['拒绝', 'reject', 'rejected', '已拒绝'],
  ] as const)('submits %s and displays the returned decision', async (button, path, status, result) => {
    const decided = { ...approval, status, decisionNote: '仅本次', decidedAt: now };
    const request = respond(decided);
    const { user, props, rerender } = show({ approvalRequests: [approval] });
    expect(screen.getByText('移动说明文件')).toBeVisible();
    await user.type(screen.getByRole('textbox', { name: /备注/ }), '  仅本次  ');
    await user.click(screen.getByRole('button', { name: button }));
    await waitFor(() => expect(props.onEvent).toHaveBeenCalledWith({ type: 'approval.updated', data: decided }));
    expect(request).toHaveBeenCalledWith('/api/approvals/ap1/' + path, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ decisionNote: '仅本次' }),
    }));
    rerender(<PostCard {...props} post={makePost({ approvalRequests: [decided] })} />);
    expect(screen.getByText(result)).toBeVisible();
    expect(screen.queryByRole('button', { name: button })).toBeNull();
  });

  it('clears the visible post separately from its collapsed and offscreen replies', async () => {
    const visible = mockVisibility();
    const receipt = { unreadCount: 1, pendingApprovalCount: 0, seenIds: ['post:p1'] };
    const request = respond(receipt);
    const reply = { ...comment, unreadKey: 'comment:c1' };
    const { user, props, rerender } = show({ unreadKey: 'post:p1', comments: [reply] });
    expect(screen.queryByRole('button', { name: /标为已处理|已阅/ })).toBeNull();
    expect(screen.queryByTitle('重新标为待处理')).toBeNull();
    const toggle = screen.getByRole('button', { name: /评论 1/ });
    expect(within(toggle).getByLabelText('有未读评论')).toBeVisible();
    expect(screen.queryByText('确认完成')).toBeNull();
    visible(screen.getByRole('article'));
    visible(toggle);
    visible(screen.getByLabelText('未读动态').closest('header')!);
    await waitFor(() => expect(props.onEvent).toHaveBeenCalledWith({ type: 'notifications.updated', data: receipt }));
    expect(request).toHaveBeenCalledWith('/api/notifications/seen', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ ids: ['post:p1'] }),
    }));

    rerender(<PostCard {...props} post={makePost({ needsAttention: true, comments: [reply] })} />);
    expect(screen.queryByLabelText('未读动态')).toBeNull();
    expect(screen.getByLabelText('有未读评论')).toBeVisible();
    await user.click(toggle);
    expect(screen.queryByLabelText('有未读评论')).toBeNull();
    const header = screen.getByLabelText('未读评论').closest('header')!;
    visible(header, false);
    expect(request).toHaveBeenCalledOnce();
    request.mockResolvedValueOnce(Response.json({ ...receipt, unreadCount: 0, seenIds: ['comment:c1'] }));
    visible(header);
    await waitFor(() => expect(props.onEvent).toHaveBeenCalledTimes(2));
    expect(request).toHaveBeenLastCalledWith('/api/notifications/seen', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ ids: ['comment:c1'] }),
    }));
    rerender(<PostCard {...props} post={makePost({ comments: [comment], needsAttention: false })} />);
    expect(screen.queryByLabelText('未读评论')).toBeNull();
  });

  it('ignores hidden comments and replies that only intersected while the page was in the background', async () => {
    const visible = mockVisibility();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const request = respond({ unreadCount: 2, pendingApprovalCount: 0, seenIds: ['comment:c3'] });
    const { container, props } = show({ comments: [
      { ...comment, unreadKey: 'comment:c1' },
      { ...comment, id: 'c2', unreadKey: 'comment:c2', isHidden: true },
      { ...comment, id: 'c3', unreadKey: 'comment:c3' },
    ] }, true);
    const background = container.querySelector('#comment-c1 > header')!;
    visible(background);
    visible(background, false);
    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    const placeholder = container.querySelector('#comment-c2 > header')!;
    expect(placeholder).toHaveTextContent('已隐藏');
    visible(placeholder);
    visible(container.querySelector('#comment-c3 > header')!);
    await waitFor(() => expect(props.onEvent).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith('/api/notifications/seen', expect.objectContaining({
      body: JSON.stringify({ ids: ['comment:c3'] }),
    }));
  });

  it('clears only the visible approval dot and preserves the pending action and note on a collapsed comment', async () => {
    const visible = mockVisibility();
    const pending = { ...approval, commentId: 'c1' };
    const reply = { ...comment, unreadKey: 'comment:c1' };
    const receipt = { unreadCount: 1, pendingApprovalCount: 1, seenIds: ['approval:ap1'] };
    const request = respond(receipt);
    const { props, user, rerender } = show({ comments: [
      { ...reply, approvalRequests: [{ ...pending, unreadKey: 'approval:ap1' }] },
    ] });
    await user.type(screen.getByLabelText('审批备注'), '请保留原件');
    visible(screen.getByText('来自 常春藤 的待审批请求'));
    visible(screen.getByLabelText('未读审批').closest('h3')!);
    await waitFor(() => expect(props.onEvent).toHaveBeenCalledWith({ type: 'notifications.updated', data: receipt }));
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith('/api/notifications/seen', expect.objectContaining({
      body: JSON.stringify({ ids: ['approval:ap1'] }),
    }));
    rerender(<PostCard {...props} post={makePost({ comments: [{ ...reply, approvalRequests: [pending] }] })} />);
    expect(screen.queryByLabelText('未读审批')).toBeNull();
    expect(screen.getByLabelText('有未读评论')).toBeVisible();
    expect(screen.getByLabelText('审批备注')).toHaveValue('请保留原件');
    expect(screen.getByRole('button', { name: '拒绝' })).toBeEnabled();
    request.mockResolvedValueOnce(Response.json({ ...pending, status: 'approved', decisionNote: '请保留原件' }));
    await user.click(screen.getByRole('button', { name: '批准执行' }));
    expect(request).toHaveBeenLastCalledWith('/api/approvals/ap1/approve', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ decisionNote: '请保留原件' }),
    }));
  });

  it('keeps a live approval stoppable alongside its approval card', async () => {
    const { user, props } = show({ activeRuns: [{ ...run, status: 'awaiting_approval' }], approvalRequests: [approval] });
    const request = respond({ ...run, status: 'cancelled', finishedAt: now });
    expect(screen.getByRole('button', { name: /等待审批.*查看日志/ })).toBeVisible();
    expect(screen.getByRole('button', { name: '批准执行' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '中止' }));
    await waitFor(() => expect(props.onEvent).toHaveBeenCalledWith({ type: 'run.status',
      data: expect.objectContaining({ status: 'cancelled' }) }));
    expect(request).toHaveBeenCalledWith('/api/runs/r1/stop', expect.objectContaining({ method: 'POST' }));
  });

  it('follows live logs and stops only the running job, hiding finished turns awaiting approval', async () => {
    const cancelled = { ...run, status: 'cancelled', finishedAt: now };
    const request = respond(cancelled);
    const { user, props, rerender } = show({ activeRuns: [run, { ...run, id: 'r2', status: 'awaiting_approval', finishedAt: now }] });
    expect(screen.getByText(/正在执行.*校对文档/)).toBeVisible();
    expect(screen.getByRole('button', { name: /查看日志/ })).toHaveTextContent('Codex');
    expect(screen.queryByRole('button', { name: /终端/ })).toBeNull();
    expect(screen.queryByText('初始日志')).toBeNull();
    await user.click(screen.getByRole('button', { name: /日志/ }));
    expect(screen.getByText('初始日志')).toBeVisible();
    rerender(<PostCard {...props} runLogs={{ r1: '追加日志' }} />);
    expect(screen.getByText('追加日志')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '中止' }));
    await waitFor(() => expect(props.onEvent).toHaveBeenCalledWith({ type: 'run.status', data: cancelled }));
    expect(request).toHaveBeenCalledWith('/api/runs/r1/stop', expect.objectContaining({ method: 'POST' }));
  });

  it('shows a retryable error when a queued job cannot be stopped', async () => {
    respond({ error: '暂无权限' }, 409);
    const { user, props } = show({ activeRuns: [{ ...run, status: 'queued' }] });
    expect(screen.getByText(/排队中/)).toBeVisible();
    const button = screen.getByRole('button', { name: '中止' });
    await user.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('暂无权限');
    expect(button).toBeEnabled();
    expect(props.onEvent).not.toHaveBeenCalled();
  });

  it('starts collapsed on the feed and offers a top-level reply while reading comments', async () => {
    const { user } = show({ comments: [comment] });
    const toggle = screen.getByRole('button', { name: '评论 1', expanded: false });
    expect(screen.queryByRole('region', { name: '评论区' })).toBeNull();
    expect(screen.queryByText('确认完成')).toBeNull();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('确认完成')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '写回复' }));
    expect(screen.getByLabelText('写评论')).toHaveFocus();
    await user.click(toggle);
    expect(screen.queryByLabelText('写评论')).toBeNull();
    expect(screen.queryByText('确认完成')).toBeNull();
  });

  it('expands the detail thread before scrolling to a linked comment on initial load', () => {
    history.replaceState(null, '', '/posts/p1#comment-c1');
    const scroll = vi.fn();
    const previous = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      const state = snapshot({ tab: 'all', postId: 'p1' }, [agent()],
        { humanProfile: { displayName: '园丁', avatar: '🌱' }, lanEnabled: false, serverPort: 4310 },
        { items: [makePost({ comments: [comment] })], nextCursor: null });
      render(<Moments state={state} activeRunsByPost={{}} onEvent={vi.fn()} />);
      expect(screen.getByRole('button', { name: '评论 1', expanded: true })).toBeVisible();
      const anchor = document.getElementById('comment-c1');
      expect(anchor).toHaveTextContent('确认完成');
      expect(scroll.mock.contexts[0]).toBe(anchor);
    } finally {
      Element.prototype.scrollIntoView = previous;
    }
  });

  it('keeps only pending approvals actionable while collapsed or hidden and preserves the note', async () => {
    const pending = { ...approval, commentId: 'c1' };
    const decided = { ...pending, id: 'ap2', status: 'rejected' as const, title: '已否决的方案' };
    const item = { ...comment, approvalRequests: [pending, decided] };
    const { user, props, rerender } = show({ comments: [item] });
    expect(screen.getByText('来自 常春藤 的待审批请求')).toBeVisible();
    expect(screen.queryByText('确认完成')).toBeNull();
    expect(screen.queryByText('已否决的方案')).toBeNull();
    await user.type(screen.getByLabelText('审批备注'), '只改一份');
    const toggle = screen.getByRole('button', { name: '评论 1' });
    await user.click(toggle);
    expect(screen.getByRole('button', { name: '批准执行' })).toBeVisible();
    expect(screen.getByText('已否决的方案')).toBeVisible();
    rerender(<PostCard {...props} post={makePost({ comments: [{ ...item, isHidden: true }] })} />);
    expect(screen.getByRole('button', { name: '显示' })).toBeVisible();
    expect(screen.queryByText('确认完成')).toBeNull();
    expect(screen.queryByText('已否决的方案')).toBeNull();
    expect(screen.getByLabelText('审批备注')).toHaveValue('只改一份');
    await user.click(toggle);
    expect(screen.getByText('来自 常春藤 的待审批请求')).toBeVisible();
    const result = { ...pending, status: 'approved', decisionNote: '只改一份', decidedAt: now };
    const request = respond(result);
    await user.click(screen.getByRole('button', { name: '批准执行' }));
    expect(request).toHaveBeenCalledWith('/api/approvals/ap1/approve', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ decisionNote: '只改一份' }),
    }));
    expect(props.onEvent).toHaveBeenCalledWith({ type: 'approval.updated', data: result });
  });

  it('hides and restores only agent comments using the persisted server state', async () => {
    const { user, props, rerender } = show({ comments: [comment, humanComment] }, true);
    const hidden = { ...comment, isHidden: true };
    const request = respond(hidden);
    await user.click(screen.getByRole('button', { name: '隐藏' }));
    expect(request).toHaveBeenCalledWith('/api/comments/c1/hidden', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ isHidden: true }),
    }));
    expect(props.onEvent).toHaveBeenCalledWith({ type: 'comment.updated', data: hidden });
    rerender(<PostCard {...props} post={makePost({ comments: [hidden, humanComment] })} />);
    expect(document.getElementById('comment-c1')).toHaveTextContent('已隐藏 常春藤 的一条回复 · 显示');
    expect(screen.queryByText('确认完成')).toBeNull();
    expect(screen.getByText('继续整理')).toBeVisible();
    expect(screen.queryByRole('button', { name: '隐藏' })).toBeNull();
    request.mockResolvedValueOnce(Response.json(comment));
    await user.click(screen.getByRole('button', { name: '显示' }));
    expect(request).toHaveBeenLastCalledWith('/api/comments/c1/hidden', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ isHidden: false }),
    }));
    expect(props.onEvent).toHaveBeenLastCalledWith({ type: 'comment.updated', data: comment });
    rerender(<PostCard {...props} />);
    expect(screen.getByText('确认完成')).toBeVisible();
  });

  it.each(['第一行\n二\n三\n四\n五\n六\n第七行', '长'.repeat(241)])(
    'folds only long agent replies, never short or human replies (%#)', async body => {
      const { user } = show({ comments: [
        { ...comment, body }, { ...humanComment, body }, { ...comment, id: 'c3', body: '很短' },
      ] }, true);
      const expand = screen.getByRole('button', { name: '展开全文', expanded: false });
      expect(document.getElementById('comment-c1')).toContainElement(expand);
      await user.click(expand);
      await user.click(screen.getByRole('button', { name: '收起', expanded: true }));
      expect(screen.getByRole('button', { name: '展开全文', expanded: false })).toBeVisible();
    });

  it.each([['post', '动态', 'p1'], ['comment', '评论', 'c1']] as const)(
    'adds and removes a %s bookmark without waiting for the event stream', async (targetType, label, targetId) => {
      const { user, props, rerender } = show({ comments: [comment] }, true);
      const target = { targetType, targetId };
      const savedComment = { ...comment, isBookmarked: true };
      const savedPost = targetType === 'post' ? { ...props.post, isBookmarked: true }
        : { ...props.post, comments: [savedComment] };
      const request = respond({ ...target, id: 'b1', createdAt: now, ...(targetType === 'post'
        ? { post: savedPost } : { comment: savedComment, postId: 'p1', postBodyExcerpt: '今日进度' }) }, 201);
      await user.click(screen.getByRole('button', { name: '收藏' + label, pressed: false }));
      expect(request).toHaveBeenCalledWith('/api/bookmarks', expect.objectContaining({
        method: 'POST', body: JSON.stringify(target),
      }));
      expect(props.onEvent).toHaveBeenCalledWith({ type: 'bookmark.updated', data: { ...target, bookmarked: true } });
      rerender(<PostCard {...props} post={savedPost} />);
      request.mockResolvedValueOnce(Response.json({ ok: true }));
      await user.click(screen.getByRole('button', { name: '取消收藏' + label, pressed: true }));
      expect(request).toHaveBeenLastCalledWith('/api/bookmarks/' + targetType + '/' + targetId, { method: 'DELETE' });
      expect(props.onEvent).toHaveBeenLastCalledWith({ type: 'bookmark.updated', data: { ...target, bookmarked: false } });
    });

  it('keeps a failed bookmark toggle retryable without emitting a success event', async () => {
    respond({ error: '书签目标不存在' }, 404);
    const { user, props } = show();
    await user.click(screen.getByRole('button', { name: '收藏动态' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('书签目标不存在');
    expect(screen.getByRole('button', { name: '收藏动态', pressed: false })).toBeEnabled();
    expect(props.onEvent).not.toHaveBeenCalled();
  });

  it('renders mentions, evidence and approvals in the relevant comment and submits a nested reply', async () => {
    const reply = { ...humanComment, parentCommentId: 'c1' };
    const request = respond(reply, 201);
    const { user, props } = show({ comments: [{ ...comment, evidence: { logs: '运行成功' },
      approvalRequests: [{ ...approval, commentId: 'c1' }] }] }, true);
    const thread = within(screen.getByRole('region', { name: '评论区' }));
    expect(thread.getByText('确认完成').tagName).toBe('STRONG');
    expect(thread.getByRole('link', { name: '@苔藓' })).toHaveAttribute('href', '/agents/a2');
    expect(thread.getByRole('button', { name: '批准执行' })).toBeVisible();
    await user.click(thread.getByRole('button', { name: /查看原始证据/ }));
    expect(thread.getByText('运行成功')).toBeVisible();
    await user.click(thread.getByRole('button', { name: '回复' }));
    await user.type(screen.getByLabelText('写评论'), '继续整理');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(props.onEvent).toHaveBeenCalledWith({ type: 'comment.created', data: reply }));
    expect(request).toHaveBeenCalledWith('/api/posts/p1/comments', expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
      body: '继续整理', parentCommentId: 'c1',
    });
    expect(screen.queryByLabelText('写评论')).toBeNull();
  });

  it('opens an ordinary comment composer without a parent', async () => {
    const request = respond({ ...comment, authorType: 'human', authorAgent: null, authorAgentId: null, body: '谢谢' });
    const { user, props } = show();
    await user.click(screen.getByRole('button', { name: '评论 0', expanded: false }));
    expect(screen.getByLabelText('写评论')).toHaveFocus();
    await user.type(screen.getByLabelText('写评论'), '谢谢');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(props.onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'comment.created' })));
    const body = JSON.parse(String(request.mock.calls[0]?.[1]?.body));
    expect(body.body).toBe('谢谢');
    expect(body.parentCommentId ?? null).toBeNull();
  });

  it('downloads files and navigates a fullscreen attachment preview by keyboard', async () => {
    const photos = ['一', '二'].map(id => ({
      ...file, id, isImage: true, originalName: id + '.png', mimeType: 'image/png', url: '/api/uploads/' + id,
    }));
    const { user } = show({ attachments: [file, ...photos] });
    const download = screen.getByRole('link', { name: /记录.txt/ });
    expect(download).toHaveAttribute('href', '/api/uploads/f1');
    expect(download).toHaveAttribute('download', '记录.txt');
    await user.click(screen.getByRole('button', { name: /一.png/ }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByRole('img', { name: '一.png' })).toBeVisible();
    await user.keyboard('{ArrowRight}');
    expect(dialog.getByRole('img', { name: '二.png' })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
