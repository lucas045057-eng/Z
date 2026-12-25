import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { AppSettingsPublic, Attachment, MeResponse, SseEvent } from '@z/shared';
import { App } from '../src/App';
import { agent, makePost } from './fixtures';

const human = makePost({ id: 'mine', body: '给花浇水', source: 'human', authorType: 'human',
  authorAgentId: null, authorAgent: null, needsAttention: false });
const memo = { ...human, id: 'note', body: '换个花盆', category: 'memo' as const };
const comment = { ...human, id: 'c1', postId: 'p1', runId: null, isHidden: false, parentCommentId: null, body: '明天继续' };
const photo: Attachment = {
  id: 'pic', originalName: '阳台.png', ownerType: 'post', ownerId: 'p1', isImage: true,
  url: '/api/uploads/pic', createdAt: human.createdAt, localSourcePath: null, storedRelPath: 'pic.png',
  sizeBytes: 6000, mimeType: 'image/png',
};
const settings: AppSettingsPublic = { humanProfile: { displayName: '我', avatar: '🌱' }, lanEnabled: false, serverPort: 4310 };

function setup(path = '/me', failOnce = '') {
  history.replaceState(null, '', path);
  let stream: EventTarget;
  class Source extends EventTarget {
    onopen?: () => void;
    constructor() { super(); stream = this; queueMicrotask(() => this.onopen?.()); }
    close() {}
  }
  vi.stubGlobal('EventSource', Source);
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const archived = agent({ id: 'old', handle: 'old', displayName: '老园丁', lifecycleStatus: 'archived' });
  const me: MeResponse = {
    profile: settings.humanProfile, counts: { posts: 2, memos: 1, replies: 1, media: 2, activeAgents: 1, archivedAgents: 1 },
    replies: [{ comment, postId: 'p1', postBodyExcerpt: '今天开花了', postAuthorName: '常春藤', postAuthorAgentId: 'a1' }],
    media: [
      { attachment: photo, postId: 'p1', commentId: null, createdAt: photo.createdAt, authorName: '常春藤' },
      { attachment: { ...photo, id: 'pic2', ownerType: 'comment', ownerId: 'c1', originalName: '花蕾.png', url: '/api/uploads/pic2' },
        postId: 'p1', commentId: 'c1', createdAt: photo.createdAt, authorName: '我' },
    ],
  };
  const fetch = vi.fn(async (path: string, options: RequestInit = {}) => {
    if (path === failOnce) {
      failOnce = '';
      return Response.json({ error: '请求失败' }, { status: 500 });
    }
    switch (path) {
      case '/api/auth/status': return Response.json({ isLoopback: true, authenticated: true, requiresPin: false, lanEnabled: false });
      case '/api/agents': return Response.json([agent(), archived]);
      case '/api/chats':
      case '/api/skills':
      case '/api/lists': return Response.json([]);
      case '/api/notifications?tab=all': return Response.json({ items: [], unreadCount: 1, pendingApprovalCount: 0 });
      case '/api/todos': return Response.json([{ id: 'todo-1', text: '给水仙换水', done: false }]);
      case '/api/settings':
        if (options.method === 'PATCH') me.profile = { ...me.profile, ...JSON.parse(String(options.body)).humanProfile };
        return Response.json({ ...settings, humanProfile: me.profile });
      case '/api/me': return Response.json(me);
      case '/api/feed?tab=all': return Response.json({ items: [makePost()], nextCursor: null, attentionCount: 1 });
      case '/api/feed?authorType=human': return Response.json({ items: [human], nextCursor: 'next', attentionCount: 1 });
      case '/api/feed?authorType=human&cursor=next':
      case '/api/feed?authorType=human&category=memo': return Response.json({ items: [memo], nextCursor: null, attentionCount: 1 });
      case '/api/posts/p1': return Response.json(makePost({ comments: [comment] }));
      case '/api/agents/old/lifecycle': return Response.json({ ...archived, lifecycleStatus: 'active' });
      case '/api/agents/old': return Response.json({ ...archived, ...JSON.parse(String(options.body)) });
      case '/api/uploads?purpose=avatar': return Response.json({ ...photo, ownerType: 'agent_avatar' });
      default: throw new Error('未知请求 ' + path);
    }
  });
  vi.stubGlobal('fetch', fetch);
  render(<App />);
  function emit(event: SseEvent) {
    if (event.type === 'settings.updated') me.profile = event.data.humanProfile;
    act(() => { stream.dispatchEvent(new MessageEvent(event.type, { data: JSON.stringify(event) })); });
  }
  return { fetch, emit, me, user: userEvent.setup() };
}

it('opens 我的 from the main navigation, pages my timeline and keeps todos separate', async () => {
  const { user, emit, me } = setup('/');
  const nav = within(await screen.findByRole('navigation', { name: '主导航' }));
  const link = nav.getByRole('link', { name: '我的' });
  expect(link).toHaveAttribute('href', '/me');
  await user.click(link);
  expect(link).toHaveAttribute('aria-current', 'page');
  const main = within(screen.getByRole('main'));
  expect(await main.findByText('给花浇水', {}, { timeout: 3000 })).toBeVisible();
  expect(main.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['动态', '备忘', '回复', '媒体', 'Agent']);
  expect(main.getByRole('group', { name: '动态统计' })).toHaveTextContent(/2 动态.*1 备忘.*1 回复.*1 个 Agent/);
  expect(main.queryByText('今日进度')).toBeNull();
  const todos = within(screen.getByRole('region', { name: '待办事项' }));
  expect(await todos.findByText('给水仙换水')).toBeVisible();
  expect(main.queryByText('给水仙换水')).toBeNull();
  await user.click(main.getByRole('button', { name: '加载更多' }));
  expect(await main.findByText('换个花盆')).toBeVisible();
  await user.click(main.getByRole('tab', { name: '备忘' }));
  expect(await main.findByText('换个花盆')).toBeVisible();
  expect(main.queryByText('给花浇水')).toBeNull();
  emit({ type: 'post.created', data: makePost({ id: 'other', body: '其他人的备忘', category: 'memo' }) });
  emit({ type: 'post.created', data: human });
  me.counts.memos++;
  emit({ type: 'post.created', data: { ...memo, id: 'fresh', body: '修剪枝叶' } });
  expect(await main.findByText('修剪枝叶')).toBeVisible();
  expect(main.queryByText('其他人的备忘')).toBeNull();
  expect(main.queryByText('给花浇水')).toBeNull();
  expect(main.getByRole('group', { name: '动态统计' })).toHaveTextContent('2 备忘');
});

it('links replies and the current lightbox image to their exact source, restoring the profile tab on return', async () => {
  const { user } = setup();
  await user.click(await screen.findByRole('tab', { name: '回复' }));
  const reply = await screen.findByRole('link', { name: /明天继续/ });
  expect(reply).toHaveTextContent('今天开花了');
  expect(reply).toHaveAttribute('href', '/posts/p1#comment-c1');
  await user.click(screen.getByRole('tab', { name: '媒体' }));
  await user.click(await screen.findByRole('button', { name: '预览 阳台.png' }));
  const box = within(screen.getByRole('dialog', { name: '图片预览' }));
  expect(box.getByRole('link', { name: '查看原动态' })).toHaveAttribute('href', '/posts/p1');
  await user.click(box.getByRole('button', { name: '下一张' }));
  expect(box.getByRole('img')).toHaveAttribute('src', '/api/uploads/pic2');
  const source = box.getByRole('link', { name: '查看原动态' });
  expect(source).toHaveAttribute('href', '/posts/p1#comment-c1');
  await user.click(source);
  expect(await screen.findByText('明天继续')).toBeVisible();
  await user.click(screen.getByRole('link', { name: '返回' }));
  expect(await screen.findByRole('tab', { name: '媒体' })).toHaveAttribute('aria-selected', 'true');
});

it('keeps source and download controls available for unsupported and broken images', async () => {
  const { user, me } = setup('/me?tab=media');
  me.media[0]!.attachment = { ...photo, mimeType: 'image/tiff', originalName: '阳台.tiff' };
  const tile = await screen.findByRole('button', { name: '预览 阳台.tiff' });
  expect(within(tile).queryByRole('img')).toBeNull();
  await user.click(tile);
  const box = within(screen.getByRole('dialog', { name: '图片预览' }));
  expect(box.getByText('无法预览图片')).toBeVisible();
  expect(box.getByRole('link', { name: '下载图片' })).toHaveAttribute('href', '/api/uploads/pic');
  await user.click(box.getByRole('button', { name: '下一张' }));
  fireEvent.error(box.getByRole('img'));
  expect(box.getByText('无法预览图片')).toBeVisible();
  expect(box.getByRole('link', { name: '查看原动态' })).toHaveAttribute('href', '/posts/p1#comment-c1');
});

it('persists all profile fields, immediately updates the header and follows remote settings', async () => {
  const { user, fetch, emit } = setup();
  await user.click(await screen.findByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog', { name: '编辑资料' }));
  for (const [label, value] of Object.entries({
    显示名称: '小树', 头像: '🌳', 用户名: 'tree', 简介: '记录日常', 所在地: '杭州', 个人网站: 'https://tree.example/blog',
  })) {
    const input = form.getByLabelText(label);
    await user.clear(input);
    await user.type(input, value);
  }
  await user.click(form.getByRole('button', { name: '保存资料' }));
  expect(await screen.findByRole('heading', { name: '小树' })).toBeVisible();
  const save = fetch.mock.calls.find(([path, options]) => path === '/api/settings' && options?.method === 'PATCH');
  expect(JSON.parse(String(save?.[1]?.body))).toEqual({
    humanProfile: { displayName: '小树', avatar: '🌳', handle: 'tree', bio: '记录日常', location: '杭州', website: 'https://tree.example/blog' },
  });
  expect(screen.getByRole('link', { name: 'tree.example' })).toHaveAttribute('href', 'https://tree.example/blog');
  for (const text of ['@tree', '记录日常', '杭州', '本地 Z']) expect(screen.getByText(text)).toBeVisible();
  emit({ type: 'settings.updated', data: { ...settings, humanProfile: { displayName: '新名字', avatar: '🌻', handle: 'fresh' } } });
  expect(screen.getByRole('heading', { name: '新名字' })).toBeVisible();
  expect(screen.getByText('@fresh')).toBeVisible();
  expect(screen.queryByText('杭州')).toBeNull();
});

it('个人资料有改动时保护草稿，明确放弃后才关闭并解除刷新提醒', async () => {
  const { user, fetch } = setup();
  const canUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  await user.click(await screen.findByRole('button', { name: '编辑资料' }));
  expect(canUnload()).toBe(true);
  const bio = screen.getByLabelText('简介');
  await user.type(bio, '临时笔记');
  expect(canUnload()).toBe(false);
  await user.click(screen.getByRole('button', { name: '取消' }));
  await user.click(screen.getByRole('button', { name: '继续编辑' }));
  expect(bio).toHaveValue('临时笔记');
  await user.click(screen.getByRole('button', { name: '关闭' }));
  await user.click(screen.getByRole('button', { name: '放弃修改' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(canUnload()).toBe(true);
  expect(fetch.mock.calls.some(([, options]) => options?.method === 'PATCH')).toBe(false);
});

it('从头像打开个人编辑器，上传图片后仅保存头像路径', async () => {
  const { user, fetch } = setup();
  const avatar = await screen.findByRole('button', { name: '编辑个人头像' });
  await user.click(avatar);
  await user.upload(screen.getByLabelText('选择头像图片'), new File(['pic'], '头像.png', { type: 'image/png' }));
  expect(await screen.findByDisplayValue('/api/uploads/pic')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '保存资料' }));
  expect(avatar.querySelector('img')).toHaveAttribute('src', '/api/uploads/pic');
  const save = fetch.mock.calls.find(([path, options]) => path === '/api/settings' && options?.method === 'PATCH');
  expect(JSON.parse(String(save?.[1]?.body))).toEqual({ humanProfile: { avatar: '/api/uploads/pic' } });
});

it('个人页管理 Agent，取消不写入，改归档资料不恢复也不抢占已有名称', async () => {
  const { user, fetch } = setup();
  await user.click(await screen.findByRole('button', { name: '1 个 Agent' }));
  expect(location.search).toBe('?tab=agents');
  await user.click(screen.getByRole('button', { name: '编辑 常春藤 的资料' }));
  expect(screen.getByLabelText('Agent 名称')).toHaveValue('常春藤');
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(fetch.mock.calls.some(([, options]) => options?.method === 'PATCH')).toBe(false);
  await user.click(screen.getByRole('button', { name: '编辑 老园丁 的资料' }));
  const form = within(screen.getByRole('dialog'));
  fireEvent.change(form.getByLabelText('Agent 名称'), { target: { value: 'Ivy' } });
  expect(form.getByText('@ivy_2')).toBeVisible();
  fireEvent.change(form.getByLabelText('Agent 名称'), { target: { value: '老园丁' } });
  await user.click(form.getByRole('button', { name: '🐳' }));
  await user.click(form.getByRole('button', { name: '保存资料' }));
  const save = fetch.mock.calls.find(([path, options]) => path === '/api/agents/old' && options?.method === 'PATCH');
  expect(JSON.parse(String(save?.[1]?.body))).toEqual({ avatar: '🐳' });
  expect(screen.getByRole('button', { name: '恢复活跃' })).toBeVisible();
  expect(screen.getByText('🐳')).toBeVisible();
});

it('keeps a local bio draft and only saves that field when another device updates the open editor', async () => {
  const { user, fetch, emit } = setup();
  await user.click(await screen.findByRole('button', { name: '编辑资料' }));
  const form = within(screen.getByRole('dialog', { name: '编辑资料' }));
  await user.type(form.getByLabelText('简介'), '种花日记');
  emit({ type: 'settings.updated', data: { ...settings, humanProfile: {
    displayName: '春天', avatar: '🌷', bio: '旧简介', location: '苏州',
  } } });
  expect(form.getByLabelText('简介')).toHaveValue('种花日记');
  expect(form.getByLabelText('显示名称')).toHaveValue('春天');
  expect(form.getByLabelText('头像')).toHaveValue('🌷');
  expect(form.getByLabelText('所在地')).toHaveValue('苏州');
  await user.click(form.getByRole('button', { name: '保存资料' }));
  const save = fetch.mock.calls.find(([path, options]) => path === '/api/settings' && options?.method === 'PATCH');
  expect(JSON.parse(String(save?.[1]?.body))).toEqual({ humanProfile: { bio: '种花日记' } });
  expect(await screen.findByRole('heading', { name: '春天' })).toBeVisible();
  expect(screen.getByText('种花日记')).toBeVisible();
  expect(screen.getByText('苏州')).toBeVisible();
});

it('brings the next tab to the start of the list only after the tab bar has stuck to the top', async () => {
  const { user } = setup();
  const bar = await screen.findByRole('tablist', { name: '我的主页' });
  const panel = screen.getByRole('tabpanel');
  const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
  const barRect = vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 220, 320, 49));
  const panelRect = vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 281, 320, 800));
  await user.click(screen.getByRole('tab', { name: '回复' }));
  expect(scroll).not.toHaveBeenCalled();
  expect(window.scrollTo).not.toHaveBeenCalled();
  barRect.mockReturnValue(new DOMRect(0, 64, 320, 49));
  panelRect.mockReturnValue(new DOMRect(0, -475, 320, 1000));
  await user.click(screen.getByRole('tab', { name: '媒体' }));
  expect(scroll).toHaveBeenCalledWith(0, -588);
});

it('keeps profile changes received while switching to memos, even when an older snapshot finishes last', async () => {
  const { user, fetch, emit } = setup();
  await screen.findByRole('group', { name: '动态统计' });
  const request = fetch.getMockImplementation()!;
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  fetch.mockImplementation((path, options) => path === '/api/settings' ? delayed : request(path, options));
  await user.click(screen.getByRole('tab', { name: '备忘' }));
  emit({ type: 'settings.updated', data: { ...settings, humanProfile: { displayName: '园主', avatar: '🌷', bio: '花开了' } } });
  await act(async () => { finish(Response.json(settings)); });
  expect(await screen.findByText('换个花盆')).toBeVisible();
  expect(screen.getByRole('heading', { name: '园主' })).toBeVisible();
  expect(screen.getByText('花开了')).toBeVisible();
});

it('recovers a failed profile request and keeps the quoted author when an Agent is no longer available', async () => {
  const { user, me } = setup('/me?tab=replies', '/api/me');
  expect(await screen.findByRole('alert')).toHaveTextContent('请求失败');
  me.replies[0]!.postAuthorName = '旧园丁';
  me.replies[0]!.postAuthorAgentId = null;
  await user.click(screen.getByRole('button', { name: '重试' }));
  const reply = await screen.findByRole('link', { name: /明天继续/ });
  expect(reply).toHaveTextContent('旧园丁');
  expect(reply).toHaveAttribute('href', '/posts/p1#comment-c1');
});

it('keeps an archived agent available for retry and restores it in the sidebar', async () => {
  const { user, fetch } = setup('/me', '/api/agents/old/lifecycle');
  await user.click(await screen.findByRole('button', { name: '恢复活跃' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('请求失败');
  expect(screen.getByRole('heading', { name: '已归档的 Agent' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: '恢复活跃' }));
  expect(fetch).toHaveBeenCalledWith('/api/agents/old/lifecycle', expect.objectContaining({ method: 'POST', body: '{"status":"active"}' }));
  const shortcuts = within(screen.getByRole('navigation', { name: '我的 Agent' }));
  expect(await shortcuts.findByText('老园丁')).toBeVisible();
  expect(screen.queryByRole('heading', { name: '已归档的 Agent' })).toBeNull();
  expect(screen.getByRole('group', { name: '动态统计' })).toHaveTextContent('2 个 Agent');
});
