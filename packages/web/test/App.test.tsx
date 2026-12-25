import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { it, vi, expect } from 'vitest';
import type { AgentList, AgentRun, ApprovalRequest, ChatSummary, ConversationTurn, SseEvent } from '@z/shared';
import { WorkRunSchema } from '@z/shared';
import { App } from '../src/App';
import { agent, makePost, skill } from './fixtures';
import { mockVisibility } from './visibility';

const desktop = vi.hoisted(() => {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => media);
  return media;
});

function setup(intercept?: (url: URL) => Promise<Response> | undefined) {
  let stream: EventTarget;
  class Source extends EventTarget {
    onopen?: () => void;
    constructor() { super(); stream = this; queueMicrotask(() => this.onopen?.()); }
    close() {}
  }
  vi.stubGlobal('EventSource', Source);
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const fetch = vi.fn(async (path: string) => {
    const url = new URL(path, location.origin);
    const override = intercept?.(url);
    if (override) return override;
    switch (url.pathname) {
      case '/api/auth/status': return Response.json({ isLoopback: true, authenticated: true, requiresPin: false, lanEnabled: false });
      case '/api/agents': return Response.json([agent(), agent({ id: 'a2', handle: 'old', displayName: '旧助手', lifecycleStatus: 'archived' })]);
      case '/api/runs/active':
      case '/api/chats':
      case '/api/lists':
      case '/api/skills':
      case '/api/bookmarks': return Response.json([]);
      case '/api/todos': return Response.json([{ id: 'todo-1', text: '准备周报', done: false }]);
      case '/api/notifications': return Response.json({ items: [], unreadCount: 8, pendingApprovalCount: 2 });
      case '/api/settings': return Response.json({ humanProfile: { displayName: '我', avatar: '🌱' }, lanEnabled: false, serverPort: 4310 });
      case '/api/feed': {
        const more = url.searchParams.get('cursor') === 'page2';
        return Response.json({ items: more ? [makePost({ id: 'p2', body: '上周进度' })] : [makePost()],
          attentionCount: 2, nextCursor: more ? null : 'page2' });
      }
      case '/api/search': return Response.json([{ entityId: 'p3', postId: 'p3', entityType: 'post', body: '日历调整', evidenceNames: '', agentName: '园丁' }]);
      case '/api/posts/p3': return Response.json(makePost({ id: 'p3', body: '日历调整详情' }));
      case '/api/agents/a1/runs': return Response.json([]);
      default: throw new Error('未预期的请求 ' + path);
    }
  });
  vi.stubGlobal('fetch', fetch);
  render(<App />);
  const emit = (event: SseEvent) => act(() => {
    stream.dispatchEvent(new MessageEvent(event.type, { data: JSON.stringify(event) }));
  });
  return { user: userEvent.setup(), fetch, emit };
}

it('opens 技能包 from the main navigation and keeps the catalog live', async () => {
  const { user, emit } = setup(url => url.pathname === '/api/skills' ? Promise.resolve(Response.json([skill])) : undefined);
  const link = await screen.findByRole('link', { name: '技能包' });
  await user.click(link);
  expect(location.pathname).toBe('/skills');
  expect(link).toHaveAttribute('aria-current', 'page');
  expect(await screen.findByRole('heading', { level: 1, name: /技能包/ })).toBeVisible();
  expect(screen.getByText(skill.name)).toBeVisible();
  emit({ type: 'skills.updated', data: [] });
  expect(screen.getByText('还没有技能包')).toBeVisible();
  expect(screen.queryByText(skill.name)).toBeNull();
});

it('forwards streamed skills to the home composer and open comment threads', async () => {
  const { user, emit } = setup();
  await screen.findByText('今日进度');
  await user.type(screen.getByLabelText('写动态'), '/');
  expect(screen.queryByRole('listbox')).toBeNull();
  emit({ type: 'skills.updated', data: [skill] });
  expect(screen.getByRole('option')).toHaveTextContent(skill.name);
  await user.click(screen.getByRole('button', { name: /评论 0/ }));
  await user.type(screen.getByLabelText('写评论'), '/');
  expect(screen.getByRole('option')).toHaveTextContent('/review');
});

it('links old names in chat history without adding archived agents to the contact list', async () => {
  history.replaceState(null, '', '/chat/a1');
  const ivy = agent();
  const archived = agent({ id: 'a2', displayName: '旧助手', handle: '归档', handleAliases: ['原名'], lifecycleStatus: 'archived' });
  const turn: ConversationTurn = {
    id: 't', agentId: ivy.id, role: 'assistant', content: '已交给 @原名', segmentIndex: 1,
    attachments: [], meta: {}, runId: null, isBookmarked: false, createdAt: ivy.createdAt,
  };
  const { user, emit } = setup(url => {
    if (url.pathname === '/api/agents') return Promise.resolve(Response.json([ivy, archived]));
    if (url.pathname === '/api/chats') return Promise.resolve(Response.json([
      { agent: ivy, lastTurn: turn, activeRuns: [], pendingApprovals: 0, unreadOrPending: false },
    ]));
    if (url.pathname === '/api/agents/a1/chat') return Promise.resolve(Response.json({
      agent: ivy, turns: [turn], activeRuns: [], approvals: [],
    }));
  });
  const log = within(await screen.findByRole('log'));
  expect(log.getByRole('link', { name: '@原名' })).toHaveAttribute('href', '/agents/a2');
  emit({ type: 'agent.updated', data: { ...archived, handle: '新名', handleAliases: ['原名', '归档'] } });
  expect(log.getByRole('link', { name: '@原名' })).toHaveAttribute('href', '/agents/a2');
  const list = within(screen.getByRole('navigation', { name: '私聊列表' }));
  expect(list.getAllByRole('link')).toHaveLength(1);
  await user.click(list.getByRole('button', { name: '发起新聊天' }));
  const dialog = within(screen.getByRole('dialog', { name: '新聊天' }));
  expect(dialog.getByRole('link')).toHaveAttribute('href', '/chat/a1');
});

it('opens 私聊 from navigation and merges racing SSE turns, streaming logs and inline approvals', async () => {
  const ivy = agent();
  const run: AgentRun = {
    id: 'r', agentId: ivy.id, postId: null, triggerType: 'direct_message', status: 'running',
    promptText: '你在忙吗', startedAt: ivy.createdAt, createdAt: ivy.createdAt, finishedAt: null,
    triggerCommentId: null, errorMessage: null, currentStep: '查询日程', logTail: '', permissionOverride: null,
  };
  const summary: ChatSummary = { agent: ivy, lastTurn: null, activeRuns: [run], pendingApprovals: 0, unreadOrPending: true };
  const turn: ConversationTurn = {
    isBookmarked: false, id: 'reply', agentId: ivy.id, role: 'assistant', content: '日程 **已确认**', segmentIndex: 1,
    attachments: [], meta: {}, runId: run.id, createdAt: ivy.createdAt,
  };
  const approval: ApprovalRequest = {
    id: 'ap', agentId: ivy.id, postId: null, commentId: null, runId: run.id, title: '修改日程',
    planSummary: '将会议顺延', proposedActions: [], status: 'pending', decisionNote: null,
    decidedAt: null, createdAt: ivy.createdAt,
  };
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  const { user, emit, fetch } = setup(url => {
    if (url.pathname === '/api/chats') return Promise.resolve(Response.json([summary]));
    if (url.pathname === '/api/agents/a1/chat') return delayed;
  });
  const nav = within(await screen.findByRole('navigation', { name: '主导航' }));
  const link = await nav.findByRole('link', { name: '私聊' });
  expect(link).toHaveAttribute('href', '/chat');
  await user.click(link);
  expect(link).toHaveAttribute('aria-current', 'page');
  expect(screen.queryByRole('complementary')).toBeNull();
  // The first visit also loads the Markdown renderer. Wait for that chunk before querying the chat UI.
  await act(() => vi.dynamicImportSettled());
  const list = within(await screen.findByRole('navigation', { name: '私聊列表' }));
  expect(list.getByText('Codex')).toBeVisible();
  await user.click(await list.findByRole('link', { name: /常春藤/ }));
  expect(location.pathname).toBe('/chat/a1');
  expect(link).toHaveAttribute('aria-current', 'page');
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/agents/a1/chat', expect.anything()));
  emit({ type: 'turn.created', data: turn });
  await act(async () => finish(Response.json({ agent: ivy, turns: [], activeRuns: [run], approvals: [] })));
  const transcript = within(await screen.findByRole('log'));
  expect(screen.queryByRole('button', { name: /终端/ })).toBeNull();
  emit({ type: 'turn.created', data: turn });
  expect(transcript.getAllByText('已确认')).toHaveLength(1);
  expect(list.getByText(turn.content)).toBeVisible();
  emit({ type: 'run.log', data: { runId: run.id, agentId: ivy.id, chunk: '正在读取日历' } });
  emit({ type: 'run.status', data: { ...run, currentStep: '核对冲突' } });
  expect(transcript.getByText('正在读取日历')).toBeVisible();
  expect(transcript.getByText('核对冲突')).toBeVisible();
  emit({ type: 'approval.created', data: approval });
  emit({ type: 'run.status', data: { ...run, status: 'awaiting_approval', finishedAt: ivy.updatedAt } });
  expect(transcript.getByRole('button', { name: '批准并执行' })).toBeVisible();
  expect(list.getByLabelText('1 个待审批')).toBeVisible();
  expect(link).toHaveAccessibleName('私聊');
  expect(nav.getByRole('link', { name: /通知.*8/ })).toBeVisible();
  emit({ type: 'approval.updated', data: { ...approval, status: 'approved' } });
  emit({ type: 'run.status', data: { ...run, status: 'succeeded', finishedAt: ivy.updatedAt } });
  emit({ type: 'agent.updated', data: agent({ adapterConfig: { model: 'mini' } }) });
  expect(transcript.getByText('已批准')).toBeVisible();
  expect(list.getByText('Codex · mini')).toBeVisible();
  expect(nav.getByRole('link', { name: '私聊' })).toBeVisible();
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/chat'))).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url]) => url.startsWith('/api/notifications'))).toHaveLength(1);
});

it('keeps the work panel, shortcuts and tabs in sync across routes and live status changes', async () => {
  const { user, emit } = setup();
  const shortcuts = within(await screen.findByRole('navigation', { name: '我的 Agent' }));
  expect(shortcuts.queryByText('旧助手')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Agent 工作状态' })).toBeNull();
  emit({ type: 'run.status', data: dm });
  emit({ type: 'agent.status', data: agent({ runtimeStatus: 'running' }) });
  const panel = within(screen.getByRole('region', { name: 'Agent 工作状态' }));
  expect(panel.queryByText('旧助手')).toBeNull();
  expect(panel.getByRole('status')).toHaveTextContent('运行中');
  expect(panel.getByRole('button', { name: /常春藤.*运行中/, expanded: true })).toBeVisible();
  expect(panel.getByText('读取文件')).toBeVisible();
  await user.click(shortcuts.getByRole('link', { name: /常春藤/ }));
  await screen.findByRole('heading', { name: '常春藤' });
  emit({ type: 'notifications.updated', data: { unreadCount: 15, pendingApprovalCount: 4 } });
  const nav = within(screen.getByRole('navigation', { name: '主导航' }));
  expect(nav.getByRole('link', { name: /通知.*15/ })).toHaveAttribute('title', '还有 4 条待审批');
  await user.click(nav.getByRole('link', { name: /通知.*15/ }));
  expect(location.pathname).toBe('/notifications');
  expect(await screen.findByRole('tab', { name: /提及与回复/ })).toBeVisible();
  await user.click(nav.getByRole('link', { name: '首页' }));
  expect(screen.getByRole('tab', { name: '全部' })).toHaveAttribute('aria-selected', 'true');
});

const dm: AgentRun = {
  id: 'dm', agentId: 'a1', postId: null, triggerType: 'direct_message', status: 'running',
  promptText: '私密需求', startedAt: agent().createdAt, createdAt: agent().createdAt, finishedAt: null,
  triggerCommentId: null, errorMessage: null, currentStep: 'cat confidential.txt', logTail: '执行日志', permissionOverride: null,
};

it('counts completed unread conversations until the corresponding reply enters the viewport', async () => {
  const visible = mockVisibility();
  const ivy = agent();
  const other = agent({ id: 'a2', displayName: '蕨菜', handle: 'fern' });
  const reply: ConversationTurn = {
    isBookmarked: false, id: 'answer', agentId: ivy.id, role: 'assistant', content: '处理完成', segmentIndex: 1,
    attachments: [], meta: {}, runId: dm.id, createdAt: ivy.createdAt,
  };
  const chats: ChatSummary[] = [
    { agent: ivy, lastTurn: null, activeRuns: [dm], pendingApprovals: 0, unreadOrPending: true },
    { agent: other, lastTurn: null, activeRuns: [], pendingApprovals: 0, unreadOrPending: false },
  ];
  let acknowledge!: () => void;
  const delay = new Promise<void>(resolve => { acknowledge = resolve; });
  const { user, emit, fetch } = setup(url => {
    if (url.pathname === '/api/chats') return Promise.resolve(Response.json(chats));
    if (url.pathname === '/api/agents/a1/chat') {
      return Promise.resolve(Response.json({ agent: ivy, turns: [reply], activeRuns: [], approvals: [] }));
    }
    if (url.pathname === '/api/agents/a1/chat/read') return delay.then(() => Response.json({ ok: true }));
  });
  const nav = within(await screen.findByRole('navigation', { name: '主导航' }));
  await screen.findByLabelText('写动态');
  const link = nav.getByRole('link', { name: '私聊' });
  emit({ type: 'run.status', data: { ...dm, status: 'queued' } });
  emit({ type: 'run.status', data: dm });
  emit({ type: 'turn.created', data: reply });
  expect(link).toHaveAccessibleName('私聊');
  emit({ type: 'run.status', data: { ...dm, status: 'succeeded', finishedAt: ivy.updatedAt } });
  const receipt = { agentId: ivy.id, runId: dm.id, unread: true };
  emit({ type: 'chat.unread', data: receipt });
  emit({ type: 'chat.unread', data: receipt });
  expect(link).toHaveAccessibleName(/私聊.*1/);
  emit({ type: 'chat.unread', data: { ...receipt, agentId: other.id, runId: 'other' } });
  emit({ type: 'chat.unread', data: { ...receipt, unread: false, runId: 'earlier' } });
  expect(link).toHaveAccessibleName(/私聊.*2/);
  chats[0] = { ...chats[0]!, activeRuns: [], lastTurn: reply, unreadRunId: dm.id, unreadOrPending: false };
  chats[1] = { ...chats[1]!, unreadRunId: 'other' };
  await user.click(link);
  const list = within(await screen.findByRole('navigation', { name: '私聊列表' }));
  expect(list.getAllByLabelText('有未读回复')).toHaveLength(2);
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/chat/read'))).toBe(false);
  await user.click(list.getByRole('link', { name: /常春藤/ }));
  const log = within(await screen.findByRole('log'));
  expect(link).toHaveAccessibleName(/私聊.*2/);
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/chat/read'))).toBe(false);
  visible(log.getByText('处理完成').closest('.chat-bubble')!);
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/agents/a1/chat/read', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ runId: dm.id }),
  })));
  emit({ type: 'turn.created', data: { ...reply, id: 'second', runId: 'newer', content: '第二条回复' } });
  emit({ type: 'chat.unread', data: { ...receipt, runId: 'newer' } });
  await act(async () => { acknowledge(); await delay; });
  expect(link).toHaveAccessibleName(/私聊.*2/);
  visible(log.getByText('第二条回复').closest('.chat-bubble')!);
  await waitFor(() => expect(link).toHaveAccessibleName(/私聊.*1/));
  expect(fetch).toHaveBeenCalledWith('/api/agents/a1/chat/read', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ runId: 'newer' }),
  }));
  expect(list.getAllByLabelText('有未读回复')).toHaveLength(1);
  expect(list.getByRole('link', { name: /蕨菜/ })).toHaveAccessibleName(/有未读回复/);
  emit({ type: 'chat.unread', data: { agentId: other.id, runId: 'other', unread: false } });
  expect(link).toHaveAccessibleName('私聊');
  expect(nav.getByRole('link', { name: /通知.*8/ })).toBeVisible();
});

it('opens mobile work on arrival, allows manual collapse and moves to the rail without losing a draft', async () => {
  desktop.matches = false;
  try {
    const { user, fetch, emit } = setup();
    await user.type(await screen.findByLabelText('写动态'), '待发布');
    const name = 'Agent 工作状态';
    expect(screen.queryByRole('region', { name })).toBeNull();
    expect(screen.queryByRole('complementary')).toBeNull();
    emit({ type: 'run.status', data: dm });
    const compact = within(screen.getByRole('region', { name }));
    expect(compact.getByRole('status')).toHaveTextContent('运行中');
    expect(compact.getByText('读取文件')).toBeVisible();
    await user.click(compact.getByRole('button', { name, expanded: true }));
    emit({ type: 'run.status', data: { ...dm, currentStep: 'rg article' } });
    expect(compact.queryByText('读取文件')).toBeNull();
    await user.click(compact.getByRole('button', { name: '全部停止' }));
    await user.click(within(screen.getByRole('dialog', { name: '停止全部任务' })).getByRole('button', { name: '取消' }));
    await user.click(compact.getByRole('button', { name, expanded: false }));
    expect(compact.getByText('检索信息')).toBeVisible();
    expect(compact.getByRole('link', { name: '查看私聊' })).toHaveAttribute('href', '/chat/a1');
    desktop.matches = true;
    act(() => { desktop.dispatchEvent(new Event('change')); });
    const panel = screen.getByRole('region', { name });
    expect(screen.getByRole('complementary')).toContainElement(panel);
    expect(within(panel).getByText('读取文件')).toBeVisible();
    expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByLabelText('写动态')).toHaveValue('待发布');
    expect(fetch.mock.calls.filter(([url]) => url === '/api/runs/active')).toHaveLength(1);
  } finally {
    desktop.matches = true;
  }
});

it('stays hidden with no agents, idle agents or previous errors and briefly shows a new failure', async () => {
  const { emit } = setup(url => url.pathname === '/api/agents' ? Promise.resolve(Response.json([])) : undefined);
  await screen.findByText('今日进度');
  const region = () => screen.queryByRole('region', { name: 'Agent 工作状态' });
  expect(region()).toBeNull();
  emit({ type: 'agent.created', data: agent() });
  expect(region()).toBeNull();
  const writer = agent({ id: 'a2', handle: 'writer', displayName: '文案', runtimeStatus: 'error' });
  emit({ type: 'agent.created', data: writer });
  expect(region()).toBeNull();
  vi.useFakeTimers();
  try {
    const task = { ...dm, agentId: writer.id };
    emit({ type: 'run.status', data: task });
    emit({ type: 'agent.status', data: { ...writer, runtimeStatus: 'running' } });
    const panel = within(screen.getByRole('region', { name: 'Agent 工作状态' }));
    expect(panel.queryByText('常春藤')).toBeNull();
    emit({ type: 'run.status', data: { ...task, status: 'failed', errorMessage: '原始错误', finishedAt: new Date().toISOString() } });
    emit({ type: 'agent.status', data: writer });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(panel.getByRole('button', { name: /文案.*执行失败/, expanded: false })).toBeVisible();
    expect(panel.queryByText('原始错误')).toBeNull();
    expect(panel.queryByRole('link', { name: '查看通知' })).toBeNull();
    expect(panel.queryByRole('button', { name: /停止/ })).toBeNull();
    act(() => { vi.advanceTimersByTime(4500); });
    expect(region()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('expires completed results without clearing new work or a pending approval with a finish time', async () => {
  const { emit } = setup();
  await screen.findByText('今日进度');
  const writer = agent({ id: 'a2', displayName: '文案', handle: 'writer' });
  emit({ type: 'agent.created', data: writer });
  vi.useFakeTimers();
  try {
    emit({ type: 'run.status', data: dm });
    emit({ type: 'agent.status', data: agent({ runtimeStatus: 'running' }) });
    const finish = () => ({ ...dm, status: 'succeeded' as const, finishedAt: new Date().toISOString() });
    emit({ type: 'run.status', data: finish() });
    emit({ type: 'agent.status', data: agent() });
    act(() => { vi.advanceTimersByTime(1000); });
    const region = () => screen.getByRole('region', { name: 'Agent 工作状态' });
    expect(within(region()).getByRole('status')).toHaveTextContent('已完成');
    act(() => { vi.advanceTimersByTime(4500); });
    expect(screen.queryByRole('region', { name: 'Agent 工作状态' })).toBeNull();

    emit({ type: 'run.status', data: { ...dm, id: 'second' } });
    emit({ type: 'run.status', data: { ...finish(), id: 'second' } });
    act(() => { vi.advanceTimersByTime(1000); });
    emit({ type: 'run.status', data: { ...dm, id: 'third', triggerType: 'cron' } });
    emit({ type: 'agent.status', data: agent({ runtimeStatus: 'running' }) });
    emit({ type: 'run.status', data: { ...dm, id: 'plan', agentId: writer.id,
      status: 'awaiting_approval', finishedAt: new Date().toISOString() } });
    emit({ type: 'agent.status', data: { ...writer, runtimeStatus: 'awaiting_approval' } });
    act(() => { vi.advanceTimersByTime(5500); });
    const panel = within(region());
    expect(panel.getByRole('button', { name: /常春藤.*运行中.*定时任务/, expanded: true })).toBeVisible();
    expect(panel.getByRole('button', { name: /文案.*待审批/, expanded: true })).toBeVisible();
    expect(panel.getByRole('link', { name: '查看主页' })).toHaveAttribute('href', '/agents/a1');
    expect(panel.getByRole('link', { name: '去审批' })).toHaveAttribute('href', '/notifications');
  } finally {
    vi.useRealTimers();
  }
});

function setupParallelWork() {
  const agents = [
    agent({ runtimeStatus: 'running' }),
    agent({ id: 'a2', handle: 'writer', displayName: '文案', runtimeStatus: 'running' }),
    agent({ id: 'a3', handle: 'editor', displayName: '编辑', runtimeStatus: 'awaiting_approval' }),
    agent({ id: 'a4', handle: 'idle', displayName: '空闲助手' }),
    agent({ id: 'a5', handle: 'old', displayName: '历史错误', runtimeStatus: 'error' }),
  ];
  const writer: AgentRun = { ...dm, id: 'writer', agentId: 'a2', postId: 'p3', triggerType: 'comment', currentStep: 'write' };
  const active = WorkRunSchema.array().parse([
    dm, writer,
    { ...dm, id: 'approval', agentId: 'a3', postId: null, status: 'awaiting_approval', finishedAt: dm.createdAt },
    { ...dm, id: 'waiting', status: 'queued', triggerType: 'cron', currentStep: '', startedAt: null },
  ]);
  return setup(url => {
    if (url.pathname === '/api/agents') return Promise.resolve(Response.json(agents));
    if (url.pathname === '/api/runs/active') return Promise.resolve(Response.json(active));
    const run = [dm, writer].find(item => url.pathname === '/api/runs/' + item.id + '/stop');
    if (run) return Promise.resolve(Response.json({ ...run, status: 'cancelled', finishedAt: run.createdAt }));
  });
}

it('shows parallel private and public work and stops only the confirmed run, preserving its queue', async () => {
  const { user, fetch } = setupParallelWork();
  const panel = within(await screen.findByRole('region', { name: 'Agent 工作状态' }));
  expect(await panel.findByText('2 个 Agent 并行工作')).toBeVisible();
  expect(panel.queryByRole('definition')).toBeNull();
  expect(panel.queryByText('空闲助手')).toBeNull();
  expect(panel.queryByText('历史错误')).toBeNull();
  for (const [name, href] of [
    [/常春藤.*运行中.*私聊/, '/chat/a1'], [/文案.*运行中/, '/chat/a2'], [/编辑.*待审批/, '/chat/a3'],
  ] as const) {
    const toggle = panel.getByRole('button', { name });
    expect(toggle).toBeVisible();
    const chat = within(toggle.parentElement!).getByRole('link', { name: '查看私聊' });
    expect(chat.parentElement?.parentElement).toBe(toggle.parentElement);
    expect(chat).toHaveAttribute('href', href);
    expect(chat).toHaveAttribute('aria-label', '查看私聊');
    expect(chat).toHaveAttribute('title', '查看私聊');
    expect(chat.querySelector('svg')).toBeVisible();
    expect(chat).toHaveTextContent(/^$/);
  }
  expect(panel.queryByRole('link', { name: '私聊' })).toBeNull();
  expect(panel.getByText('另有 1 项排队')).toBeVisible();
  expect(panel.getByRole('link', { name: '查看动态' })).toHaveAttribute('href', '/posts/p3');
  expect(panel.getByRole('link', { name: '去审批' })).toHaveAttribute('href', '/notifications');
  expect(panel.getByRole('button', { name: '停止 文案' })).toBeVisible();
  expect(panel.queryByRole('button', { name: '停止 编辑' })).toBeNull();
  const stop = panel.getByRole('button', { name: '停止 常春藤' });
  expect(within(stop.parentElement!).getByRole('link', { name: '查看私聊' })).toHaveAttribute('href', '/chat/a1');
  await user.click(stop);
  const dialog = () => within(screen.getByRole('dialog', { name: '停止任务' }));
  await user.click(dialog().getByRole('button', { name: '取消' }));
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/stop'))).toBe(false);
  await user.click(stop);
  await user.click(dialog().getByRole('button', { name: '确认停止' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/stop'))).toEqual([['/api/runs/dm/stop', { method: 'POST' }]]);
  expect(panel.getByRole('button', { name: /常春藤.*排队中.*定时任务/ })).toBeVisible();
  expect(panel.queryByRole('button', { name: '停止 常春藤' })).toBeNull();
  expect(panel.getByRole('button', { name: /文案.*运行中/ })).toBeVisible();
});

it('stops only the running tasks selected when the confirmation opened', async () => {
  const { user, emit, fetch } = setupParallelWork();
  const panel = within(await screen.findByRole('region', { name: 'Agent 工作状态' }));
  await user.click(panel.getByRole('button', { name: '全部停止' }));
  const dialog = within(screen.getByRole('dialog', { name: '停止全部任务' }));
  expect(dialog.getByRole('button', { name: '取消' })).toBeVisible();
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/stop'))).toBe(false);
  emit({ type: 'run.status', data: { ...dm, id: 'late', agentId: 'a4' } });
  await user.click(dialog.getByRole('button', { name: '确认停止' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(fetch.mock.calls.map(([url]) => url).filter(url => url.endsWith('/stop')).sort())
    .toEqual(['/api/runs/dm/stop', '/api/runs/writer/stop']);
  expect(panel.getByRole('button', { name: /常春藤.*排队中/ })).toBeVisible();
  expect(panel.getByRole('button', { name: /编辑.*待审批/ })).toBeVisible();
  expect(panel.getByRole('button', { name: '停止 空闲助手' })).toBeVisible();
});

it('keeps a failed stop visible and retries only that task', async () => {
  const { user, fetch } = setupParallelWork();
  const panel = within(await screen.findByRole('region', { name: 'Agent 工作状态' }));
  await user.click(panel.getByRole('button', { name: '全部停止' }));
  const dialog = within(screen.getByRole('dialog', { name: '停止全部任务' }));
  fetch.mockResolvedValueOnce(Response.json({ error: '服务繁忙' }, { status: 503 }));
  await user.click(dialog.getByRole('button', { name: '确认停止' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent('服务繁忙');
  expect(dialog.getByText('常春藤')).toBeVisible();
  expect(dialog.queryByText(/文案/)).toBeNull();
  await user.click(dialog.getByRole('button', { name: '确认停止' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(fetch.mock.calls.map(([url]) => url).filter(url => url.endsWith('/stop')))
    .toEqual(['/api/runs/dm/stop', '/api/runs/writer/stop', '/api/runs/dm/stop']);
});

it('merges live steps with a late snapshot, keeps the branch collapsed and hides raw commands', async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const { user, emit, fetch } = setup(url => url.pathname === '/api/runs/active' ? pending : undefined);
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/runs/active', expect.anything()));
  emit({ type: 'run.status', data: { ...dm, currentStep: 'rg confidential' } });
  await act(async () => finish(Response.json([WorkRunSchema.parse(dm)])));
  const region = screen.getByRole('region', { name: 'Agent 工作状态' });
  const panel = within(region);
  expect(panel.getByRole('link', { name: '查看私聊' })).toHaveAttribute('href', '/chat/a1');
  expect(panel.getByText('读取文件')).toBeVisible();
  expect(panel.getByText('检索信息')).toBeVisible();
  const toggle = panel.getByRole('button', { name: /常春藤.*运行中/ });
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(panel.getByRole('button', { name: '全部停止' })).toHaveAttribute('aria-haspopup', 'dialog');
  expect(panel.queryByRole('button', { name: '停止' })).toBeNull();
  await user.click(toggle);
  emit({ type: 'run.status', data: { ...dm, currentStep: 'pnpm test -- confidential' } });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(panel.getByRole('link', { name: '查看私聊' })).toBeVisible();
  expect(panel.getByRole('button', { name: '停止 常春藤' })).toBeVisible();
  await user.click(toggle);
  expect(panel.getByText('检查结果')).toBeVisible();
  expect(region).not.toHaveTextContent(/confidential|私密需求|执行日志/);
  emit({ type: 'run.status', data: { ...dm, status: 'succeeded', finishedAt: dm.createdAt } });
  expect(panel.getByRole('status')).toHaveTextContent('已完成');
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(toggle).toHaveTextContent('0.0s');
  await user.click(toggle);
  expect(panel.getByRole('link', { name: '查看私聊' })).toBeVisible();
  expect(panel.queryByRole('button', { name: /停止/ })).toBeNull();
  expect(panel.queryByRole('link', { name: '去私聊' })).toBeNull();
  expect(fetch.mock.calls.filter(([url]) => url === '/api/runs/active')).toHaveLength(1);
});

const list: AgentList = { id: 'l1', name: '创作', agentIds: ['a2'], description: '', isPinned: true,
  pinOrder: 1, createdAt: agent().createdAt, updatedAt: agent().createdAt };

it('orders pinned home tabs, filters by list, prioritizes members, and falls back when unpinned', async () => {
  let lists = [list, { ...list, id: 'l2', name: '园艺', pinOrder: 0 }];
  const { user, fetch, emit } = setup(url => {
    if (url.pathname === '/api/lists') return Promise.resolve(Response.json(lists));
    if (url.pathname === '/api/agents') return Promise.resolve(Response.json([agent(), agent({ id: 'a2', handle: 'pen', displayName: '画笔' })]));
  });
  await screen.findByRole('tab', { name: '创作' });
  expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['全部', '园艺', '创作']);
  await user.click(screen.getByRole('tab', { name: '创作' }));
  expect(location.search).toBe('?list=l1');
  expect(screen.getByRole('link', { name: '首页' })).toHaveAttribute('aria-current', 'page');
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/feed?listId=l1', expect.anything()));
  await user.type(screen.getByLabelText('写动态'), '@');
  expect(screen.getAllByRole('option')[0]).toHaveTextContent('画笔');
  lists = [];
  emit({ type: 'lists.updated', data: lists });
  await waitFor(() => expect(location.search).toBe(''));
  expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['全部', '仅 Agent']);
});

it('shows live todos instead of trending topics and agent cards in the desktop rail', async () => {
  const { fetch, emit } = setup();
  await screen.findByText('今日进度');
  const rail = within(screen.getByRole('complementary'));
  const todos = within(rail.getByRole('region', { name: '待办事项' }));
  expect(await todos.findByText('准备周报')).toBeVisible();
  expect(rail.queryByRole('region', { name: '热门话题' })).toBeNull();
  expect(rail.queryByRole('region', { name: 'Agent 名片' })).toBeNull();
  emit({ type: 'todos.updated', data: [{ id: 'todo-2', text: '整理会议记录', done: false }] });
  expect(todos.getByText('整理会议记录')).toBeVisible();
  expect(todos.queryByText('准备周报')).toBeNull();
  emit({ type: 'post.created', data: makePost({ id: 'live' }) });
  expect(todos.getByText('整理会议记录')).toBeVisible();
  expect(fetch.mock.calls.some(([url]) => url.startsWith('/api/tags/trending'))).toBe(false);
});

it('opens the same live todo list from the mobile header without showing a sidebar', async () => {
  desktop.matches = false;
  try {
    const { user, emit } = setup();
    await screen.findByText('今日进度');
    expect(screen.queryByRole('complementary')).toBeNull();
    await user.click(screen.getByRole('button', { name: '待办事项' }));
    const dialog = within(await screen.findByRole('dialog', { name: '待办事项' }));
    expect(await dialog.findByText('准备周报')).toBeVisible();
    emit({ type: 'todos.updated', data: [{ id: 'todo-1', text: '发送周报', done: false }] });
    expect(dialog.getByText('发送周报')).toBeVisible();
    await user.click(dialog.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog', { name: '待办事项' })).toBeNull();
  } finally {
    desktop.matches = true;
  }
});

it('opens an encoded tag feed by clicking a hashtag in a post', async () => {
  const { user, fetch } = setup(url => {
    if (url.pathname === '/api/feed') return Promise.resolve(Response.json({
      items: [makePost({ body: '今天的 #花园 记录' })], nextCursor: null,
    }));
  });
  await user.click(await screen.findByRole('link', { name: '#花园' }));
  expect(location.pathname).toBe('/tags/' + encodeURIComponent('花园'));
  expect(await screen.findByLabelText('写动态')).toHaveValue('#花园 ');
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/feed?tag=' + encodeURIComponent('花园'), expect.anything()));
});

it.each([['attention', '/notifications'], ['work', '/'], ['info', '/']])('replaces the legacy %s URL', async (tab, path) => {
  history.replaceState(null, '', '/?tab=' + tab);
  const length = history.length;
  const { fetch } = setup();
  await waitFor(() => expect(location.pathname + location.search).toBe(path));
  await screen.findByRole('navigation', { name: '我的 Agent' });
  expect(history.length).toBe(length);
  expect(fetch.mock.calls.some(([url]) => url.includes('tab=' + tab))).toBe(false);
});

it('loads a list directly and handles a deleted list without showing the global timeline', async () => {
  history.replaceState(null, '', '/lists/l1');
  const { fetch, emit } = setup(url => url.pathname === '/api/lists' ? Promise.resolve(Response.json([list])) : undefined);
  expect(await screen.findByRole('heading', { name: '创作' })).toBeVisible();
  expect(screen.getByRole('link', { name: '列表' })).toHaveAttribute('aria-current', 'page');
  expect(fetch).toHaveBeenCalledWith('/api/feed?listId=l1', expect.anything());
  emit({ type: 'lists.updated', data: [] });
  expect(screen.queryByText('今日进度')).toBeNull();
  expect(screen.queryByLabelText('写动态')).toBeNull();
});

it('waits for real agent handles before telling a writer their post is private', async () => {
  let finish!: (response: Response) => void;
  const agents = new Promise<Response>(resolve => { finish = resolve; });
  setup(url => url.pathname === '/api/agents' ? agents : undefined);
  await screen.findByText('正在读取动态…');
  expect(screen.queryByLabelText('写动态')).toBeNull();
  await act(async () => { finish(Response.json([agent()])); });
  expect(await screen.findByLabelText('写动态')).toBeVisible();
});

it('keeps the selected feed on return and ignores late navigation from a submitted post', async () => {
  let finish!: (response: Response) => void;
  const posting = new Promise<Response>(resolve => { finish = resolve; });
  const { user } = setup(url => url.pathname === '/api/posts' ? posting : undefined);
  await user.click(await screen.findByRole('tab', { name: '仅 Agent' }));
  await user.type(await screen.findByLabelText('写动态'), '请记录');
  await user.click(screen.getByRole('button', { name: '发布' }));
  const shortcuts = within(screen.getByRole('navigation', { name: '我的 Agent' }));
  await user.click(shortcuts.getByRole('link', { name: /常春藤/ }));
  await screen.findByRole('heading', { name: '常春藤' });
  await act(async () => finish(Response.json(makePost({ id: 'late' }))));
  expect(location.pathname).toBe('/agents/a1');
  await user.click(screen.getByRole('link', { name: '返回' }));
  expect(await screen.findByRole('tab', { name: '仅 Agent' })).toHaveAttribute('aria-selected', 'true');
});

it('keeps newer notification counts when the HTTP snapshot arrives late', async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const { emit, fetch } = setup(url => url.pathname === '/api/notifications' ? pending : undefined);
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/notifications?tab=all', expect.anything()));
  emit({ type: 'notifications.updated', data: { unreadCount: 12, pendingApprovalCount: 5 } });
  await act(async () => finish(Response.json({ items: [], unreadCount: 2, pendingApprovalCount: 1 })));
  expect(await screen.findByRole('link', { name: /通知.*12/ })).toHaveAttribute('title', '还有 5 条待审批');
});

it('combines the global count with cursor paging and live updates without reloading the feed for each log', async () => {
  const { user, fetch, emit } = setup();
  expect(await within(await screen.findByRole('article')).findByText('今日进度')).toBeVisible();
  expect(screen.queryByText('旧助手')).toBeNull();
  expect(screen.getByRole('link', { name: /通知.*8/ })).toBeVisible();
  await user.click(screen.getByRole('button', { name: '加载更多' }));
  const timeline = within(screen.getByRole('main'));
  expect(await timeline.findByText('上周进度')).toBeVisible();
  const requests = fetch.mock.calls.length;
  emit({ type: 'run.log', data: { runId: 'r1', agentId: 'a1', chunk: '正在工作' } });
  expect(fetch).toHaveBeenCalledTimes(requests);
  emit({ type: 'post.created', data: makePost({ id: 'p4', body: '实时简报' }) });
  expect(timeline.getByText('实时简报')).toBeVisible();
  await user.click(screen.getByRole('tab', { name: '仅 Agent' }));
  await waitFor(() => expect(timeline.queryByText('上周进度')).toBeNull());
  expect(fetch.mock.calls.some(([url]) => url.includes('tab=agents'))).toBe(true);
});

it('searches on a debounce, opens a direct post view and filters the profile by author', async () => {
  const { user, fetch } = setup();
  const search = await screen.findByRole('searchbox');
  await user.type(search, '日历');
  await user.click(await screen.findByText('日历调整'));
  expect(await screen.findByText('日历调整详情')).toBeVisible();
  expect(location.pathname).toBe('/posts/p3');
  expect(fetch.mock.calls.filter(([url]) => url.startsWith('/api/search'))).toEqual([['/api/search?q=' + encodeURIComponent('日历'), expect.anything()]]);
  await user.click(within(screen.getByRole('main')).getByRole('link', { name: /常春藤/ }));
  expect(await screen.findByRole('heading', { name: '常春藤' })).toBeVisible();
  expect(location.pathname).toBe('/agents/a1');
  expect(fetch.mock.calls.some(([url]) => url.includes('agentId=a1'))).toBe(true);
});

it('links directly to different comments on the same detail page', async () => {
  const scrolled: string[] = [];
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.id); };
  try {
    const comments = ['c1', 'c2'].map(id => ({
      ...makePost(), id, postId: 'p1', body: '回复 ' + id, runId: null, isHidden: false, parentCommentId: null,
    }));
    const { user } = setup(url => {
      if (url.pathname === '/api/search') return Promise.resolve(Response.json(comments.map(c => ({
        postId: 'p1', entityId: c.id, entityType: 'comment', body: '搜索 ' + c.id, agentName: '常春藤',
      }))));
      if (url.pathname === '/api/posts/p1') return Promise.resolve(Response.json(makePost({ comments })));
    });
    for (const id of ['c1', 'c2', 'c2']) {
      scrolled.length = 0;
      await user.type(await screen.findByRole('searchbox'), id);
      const link = (await screen.findByText('搜索 ' + id)).closest('a');
      expect(link).toHaveAttribute('href', '/posts/p1#comment-' + id);
      await user.click(link!);
      await waitFor(() => expect(scrolled.at(-1)).toBe('comment-' + id));
      await user.click(screen.getByRole('button', { name: '评论 2' }));
      expect(screen.queryByText('回复 ' + id)).toBeNull();
    }
  } finally { HTMLElement.prototype.scrollIntoView = scroll; }
});

it('restores the original feed after returning from post detail through a tag', async () => {
  const { user } = setup(url => {
    if (url.pathname === '/api/feed') return Promise.resolve(Response.json({
      items: [makePost({ id: 'p3', body: '#Web' })], nextCursor: null,
    }));
  });
  await user.click(await screen.findByRole('link', { name: '#Web' }));
  await screen.findByRole('heading', { name: '#web' });
  await user.click(await screen.findByRole('link', { name: /查看动态详情/ }));
  await screen.findByText('日历调整详情');
  await user.click(screen.getByRole('link', { name: '返回' }));
  await screen.findByRole('heading', { name: '#web' });
  await user.click(screen.getByRole('link', { name: '返回' }));
  expect(await screen.findByRole('tab', { name: '全部' })).toHaveAttribute('aria-selected', 'true');
});

it('does not leave the feed on an invisible agents tab when the first list is pinned', async () => {
  history.replaceState(null, '', '/?tab=agents');
  let lists: AgentList[] = [];
  const { emit } = setup(url => url.pathname === '/api/lists' ? Promise.resolve(Response.json(lists)) : undefined);
  await screen.findByText('今日进度');
  lists = [list];
  emit({ type: 'lists.updated', data: lists });
  await waitFor(() => expect(location.search).toBe(''));
  expect(screen.getByRole('tab', { name: '全部' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tab', { name: '创作' })).toBeVisible();
});

it('reloads a filtered feed when a list membership change overtakes the first page', async () => {
  history.replaceState(null, '', '/lists/l1');
  let finish!: (response: Response) => void;
  const slow = new Promise<Response>(resolve => { finish = resolve; });
  let requests = 0;
  const updated = { ...list, agentIds: ['a1'] };
  const { emit } = setup(url => {
    if (url.pathname === '/api/lists') return Promise.resolve(Response.json([updated]));
    if (url.pathname === '/api/feed' && ++requests === 1) return slow;
  });
  await waitFor(() => expect(requests).toBe(1));
  emit({ type: 'lists.updated', data: [updated] });
  await act(async () => finish(Response.json({ items: [], nextCursor: null })));
  expect(await screen.findByText('今日进度')).toBeVisible();
  expect(requests).toBe(2);
});

it('revalidates the open inbox on notification, approval and run events, and bookmarks on changes', async () => {
  history.replaceState(null, '', '/notifications');
  const { fetch, user, emit } = setup();
  await screen.findByRole('tab', { name: '提及与回复' });
  const count = () => fetch.mock.calls.filter(([url]) => url.startsWith('/api/notifications')).length;
  expect(count()).toBe(1);
  const approval: ApprovalRequest = {
    id: 'ap', agentId: 'a1', postId: null, commentId: null, runId: 'r', title: '修改日程',
    planSummary: '将会议顺延', proposedActions: [], status: 'pending', decisionNote: null,
    decidedAt: null, createdAt: agent().createdAt,
  };
  const events: SseEvent[] = [
    { type: 'notifications.updated', data: { unreadCount: 8, pendingApprovalCount: 2 } },
    { type: 'approval.created', data: approval },
    { type: 'approval.updated', data: { ...approval, status: 'approved' } },
    { type: 'run.status', data: {
      id: 'r', agentId: 'a1', postId: null, triggerType: 'direct_message', status: 'running',
      promptText: '你在忙吗', startedAt: agent().createdAt, createdAt: agent().createdAt, finishedAt: null,
      triggerCommentId: null, errorMessage: null, currentStep: '查询日程', logTail: '', permissionOverride: null,
    } },
  ];
  for (const [i, event] of events.entries()) {
    emit(event);
    await waitFor(() => expect(count()).toBe(i + 2));
  }
  await user.click(screen.getByRole('link', { name: '书签' }));
  await screen.findByRole('tab', { name: '动态' });
  emit({ type: 'bookmark.updated', data: { targetType: 'post', targetId: 'p1', bookmarked: true } });
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url === '/api/bookmarks?type=all')).toHaveLength(2));
  expect(fetch.mock.calls.some(([url]) => url.startsWith('/api/feed'))).toBe(false);
});

it('shows a deleted-list state when the feed returns 404 despite cached list metadata', async () => {
  history.replaceState(null, '', '/lists/l1');
  setup(url => {
    if (url.pathname === '/api/lists') return Promise.resolve(Response.json([list]));
    if (url.pathname === '/api/feed') return Promise.resolve(Response.json({ error: '列表不存在' }, { status: 404 }));
  });
  expect(await screen.findByText(/列表不存在/)).toBeVisible();
  expect(screen.getByRole('link', { name: '返回列表' })).toHaveAttribute('href', '/lists');
  expect(screen.queryByLabelText('写动态')).toBeNull();
});
