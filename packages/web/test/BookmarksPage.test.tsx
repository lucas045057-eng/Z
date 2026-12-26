import type { BookmarkItem, Comment, ConversationTurn } from '@z/shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { BookmarksPage } from '../src/BookmarksPage';
import { agent, makePost, settings as baseSettings } from './fixtures';

const ivy = agent();
const settings = { ...baseSettings, humanProfile: { displayName: '小桃', avatar: '🍑' } };
const post = makePost({ body: '**栽培笔记** [危险](javascript:alert%281%29)\n\n<img src=x onerror=alert(1)>', isBookmarked: true });
const comment: Comment = {
  id: 'c1', postId: post.id, parentCommentId: null, authorType: 'human', authorAgent: null,
  authorAgentId: null, body: '记得浇水', createdAt: ivy.createdAt, runId: null, mentionedAgentIds: [],
  approvalRequests: [], attachments: [], evidence: {}, isHidden: false, isBookmarked: true,
};
const turn: ConversationTurn = {
  id: 't1', role: 'assistant', agentId: ivy.id, segmentIndex: 1, content: '剪掉枯叶', createdAt: ivy.createdAt,
  runId: null, attachments: [], meta: {}, isBookmarked: true,
};
const createdAt = '2026-12-20T03:20:00.000Z';
const items: BookmarkItem[] = [
  { id: 'b1', targetType: 'post', targetId: post.id, post, createdAt },
  { id: 'b2', targetType: 'comment', targetId: comment.id, comment, postId: post.id, postBodyExcerpt: '原文', createdAt },
  { id: 'b3', targetType: 'turn', targetId: turn.id, turn, agent: ivy, createdAt },
  { id: 'b4', targetType: 'turn', targetId: 't2', turn: { ...turn, role: 'user', id: 't2', content: '能剪枝吗' }, agent: ivy, createdAt },
];

function show() {
  const props = { revision: 0, agents: [ivy], settings, onEvent: vi.fn() };
  return { ...render(<BookmarksPage {...props} />), props, user: userEvent.setup() };
}

it('updates bookmarked authors by ID and keeps human authors and historical content intact', async () => {
  const request = vi.fn(async () => Response.json(items));
  vi.stubGlobal('fetch', request);
  const { props, rerender } = show();
  expect(await screen.findByText('剪掉枯叶')).toBeVisible();
  const renamed = agent({ displayName: '新名字', avatar: '🌙', lifecycleStatus: 'archived' });
  rerender(<BookmarksPage {...props} agents={[renamed]} />);
  expect(screen.getAllByText('新名字')).toHaveLength(2);
  expect(screen.getAllByText('🌙')).toHaveLength(2);
  expect(screen.getAllByText('小桃')).toHaveLength(2);
  expect(screen.getByText('剪掉枯叶')).toBeVisible();
  rerender(<BookmarksPage {...props} agents={[]} />);
  expect(screen.getAllByText('常春藤')).toHaveLength(2);
  expect(request).toHaveBeenCalledOnce();
});

it('shows hydrated authors, safe Markdown and direct source links for all four filters', async () => {
  const request = vi.fn(async (url: string) => {
    const type = new URL(url, 'http://localhost').searchParams.get('type');
    return Response.json(items.filter(item => type === 'all' || item.targetType === type));
  });
  vi.stubGlobal('fetch', request);
  const { user, container } = show();
  expect(screen.getByRole('tab', { name: '全部', selected: true })).toBeVisible();
  expect((await screen.findByText('栽培笔记')).tagName).toBe('STRONG');
  expect(container.querySelector('script, [onerror], img, a[href^="javascript:"]')).toBeNull();
  const rows = screen.getAllByRole('article');
  expect(rows).toHaveLength(4);
  for (const [index, name, href] of [[0, '常春藤', '/posts/p1'], [1, '小桃', '/posts/p1#comment-c1'],
    [2, '常春藤', '/chat/a1'], [3, '小桃', '/chat/a1']] as const) {
    expect(within(rows[index]!).getByText(name)).toBeVisible();
    expect(rows[index]!.querySelector('a[href="' + href + '"]')).toBeVisible();
    expect(rows[index]!.querySelector('time[datetime]')).toBeVisible();
  }
  for (const [label, count, body] of [['动态', 1, '栽培笔记'], ['评论', 1, '记得浇水'],
    ['私聊', 2, '剪掉枯叶'], ['全部', 4, '栽培笔记']] as const) {
    await user.click(screen.getByRole('tab', { name: label }));
    expect(await screen.findByText(body)).toBeVisible();
    expect(screen.getAllByRole('article')).toHaveLength(count);
  }
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/bookmarks?type=all', '/api/bookmarks?type=post',
    '/api/bookmarks?type=comment', '/api/bookmarks?type=turn', '/api/bookmarks?type=all']);
});

it('keeps a bookmark on failure and removes it after a successful retry, even without SSE', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json(items.slice(1, 2)))
    .mockResolvedValueOnce(Response.json({ error: '暂时无法取消收藏' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal('fetch', request);
  const { user, props } = show();
  await user.click(await screen.findByRole('button', { name: '取消收藏' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法取消收藏');
  expect(screen.getByText('记得浇水')).toBeVisible();
  expect(props.onEvent).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '取消收藏' }));
  expect(request).toHaveBeenLastCalledWith('/api/bookmarks/comment/c1', expect.objectContaining({ method: 'DELETE' }));
  await waitFor(() => expect(screen.queryByRole('article')).toBeNull());
  expect(props.onEvent).toHaveBeenCalledWith({ type: 'bookmark.updated',
    data: { targetType: 'comment', targetId: 'c1', bookmarked: false } });
  expect(screen.getByText(/还没有收藏/)).toBeVisible();
});

it('shows category-specific empty states, then fetches the active filter on a realtime update', async () => {
  const request = vi.fn(async () => Response.json([]));
  vi.stubGlobal('fetch', request);
  const { user, rerender, props } = show();
  expect(await screen.findByText(/还没有收藏/)).toBeVisible();
  for (const label of ['动态', '评论', '私聊']) {
    await user.click(screen.getByRole('tab', { name: label }));
    expect(await screen.findByText(new RegExp('还没有收藏.*' + label))).toBeVisible();
  }
  request.mockResolvedValueOnce(Response.json(items.slice(2)));
  rerender(<BookmarksPage {...props} revision={1} />);
  expect(await screen.findByText('剪掉枯叶')).toBeVisible();
  expect(request).toHaveBeenLastCalledWith('/api/bookmarks?type=turn', expect.anything());
});

it('renders long lists in batches and preserves the expanded range after refresh', async () => {
  const many = Array.from({ length: 31 }, (_, index) => ({
    ...items[0], id: 'b' + index, targetId: 'p' + index, post: makePost({ id: 'p' + index, body: '笔记 ' + index }),
  }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(many)).mockResolvedValueOnce(Response.json(many.slice(1))));
  const { user, props, rerender } = show();
  await user.click(await screen.findByRole('button', { name: '加载更多' }));
  expect(screen.getByText('笔记 30')).toBeVisible();
  rerender(<BookmarksPage {...props} revision={1} />);
  await waitFor(() => expect(screen.queryByText('笔记 0')).toBeNull());
  expect(screen.getByText('笔记 30')).toBeVisible();
});

it('excludes links beyond the preview so keyboard users cannot focus clipped content', async () => {
  const body = ' **开头** ' + '很长的正文'.repeat(500) + ' [正文末尾](https://example.org/last)';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json([{ ...items[0], post: makePost({ body }) }])));
  show();
  expect(await screen.findByText('开头')).toBeVisible();
  expect(screen.queryByRole('link', { name: '正文末尾' })).toBeNull();
  expect(screen.getByRole('link', { name: '查看动态' })).toHaveAttribute('href', '/posts/p1');
});
