import type { AgentRun, ApprovalRequest, Attachment, ChatDetail, ChatSummary, ConversationTurn, ModelCatalog, SseEvent } from '@z/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatPage } from '../src/ChatPage';
import { clearModelsCache } from '../src/providerCache';
import { applyEvent, snapshot } from '../src/realtime';
import { agent, settings, skill } from './fixtures';
import { mockVisibility } from './visibility';

afterEach(() => localStorage.clear());

it('expires week-old drafts on chat entry without deleting other storage or legacy drafts', () => {
  const old = JSON.stringify({ body: '旧草稿', files: [], updatedAt: Date.now() - 7 * 86400000 });
  localStorage.setItem('z:chat-draft:a1', old);
  localStorage.setItem('z:chat-draft:archived', old);
  localStorage.setItem('z:chat-draft:a2', JSON.stringify({ body: '保留', files: [] }));
  localStorage.setItem('other', old);
  show();
  expect(draft()).toHaveValue('');
  expect(localStorage.getItem('z:chat-draft:a1')).toBeNull();
  expect(localStorage.getItem('z:chat-draft:archived')).toBeNull();
  expect(JSON.parse(localStorage.getItem('z:chat-draft:a2')!)).toMatchObject({ body: '保留', updatedAt: expect.any(Number) });
  expect(localStorage.getItem('other')).toBe(old);
});

const ivy = agent({ adapterType: 'codex_cli', workspacePath: '/garden', handleAliases: ['原名'],
  adapterConfig: { model: 'garden-1', reasoningEffort: 'high' } });
const now = ivy.createdAt;
const turn: ConversationTurn = {
  isBookmarked: false, id: 't1', agentId: ivy.id, role: 'user', content: '帮我校对', segmentIndex: 1, runId: 'r1',
  createdAt: now, attachments: [], meta: {},
};
const run: AgentRun = {
  id: 'r1', agentId: ivy.id, triggerType: 'direct_message', postId: null, triggerCommentId: null,
  promptText: turn.content, status: 'running', currentStep: '校对中', logTail: '已读取 2 个文件',
  errorMessage: null, permissionOverride: null, startedAt: now, finishedAt: null, createdAt: now,
};
const approval: ApprovalRequest = {
  id: 'approval', agentId: ivy.id, postId: null, commentId: null, runId: run.id, status: 'pending',
  title: '校对完毕', planSummary: '将修改写入原文', proposedActions: ['保存文档'],
  createdAt: now, decisionNote: null, decidedAt: null,
};
const photo: Attachment = {
  id: 'f1', ownerId: 't1', ownerType: 'turn', originalName: '截图.png', mimeType: 'image/png',
  sizeBytes: 2048, storedRelPath: '2026-12/f1.png', localSourcePath: null, isImage: true,
  createdAt: now, url: '/api/uploads/f1',
};
const summary: ChatSummary = { agent: ivy, lastTurn: turn, pendingApprovals: 1, activeRuns: [], unreadOrPending: true };
const chats = [summary, { ...summary, agent: agent({ id: 'a2', handle: 'fern', displayName: '蕨菜' }),
  lastTurn: null, pendingApprovals: 0, unreadOrPending: false }];
const agents = chats.map(chat => chat.agent);
const fernChat = { agentId: 'a2', detail: { agent: chats[1]!.agent, activeRuns: [], turns: [], approvals: [] } };
const draft = () => screen.getByRole('textbox', { name: '写私聊消息' });

function show(changes: Partial<ChatDetail> = {}) {
  const detail: ChatDetail = { agent: ivy, activeRuns: [], turns: [turn], approvals: [], ...changes };
  const props = { agentId: ivy.id, agents, chats, detail, onEvent: vi.fn<(event: SseEvent) => void>() };
  return { ...render(<ChatPage {...props} />), props, user: userEvent.setup() };
}

it('starts a conversation from either entry and opens the agent setup for a new workspace', async () => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const user = userEvent.setup();
  const onCreate = vi.fn();
  const { rerender } = render(<ChatPage agents={agents} chats={chats} onEvent={vi.fn()} onCreate={onCreate} />);
  expect(screen.getByRole('heading', { name: '开始对话' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: '新聊天' }));
  const dialog = within(screen.getByRole('dialog', { name: '新聊天' }));
  await user.click(dialog.getByRole('button', { name: '关闭' }));
  await user.click(screen.getByRole('button', { name: '发起新聊天' }));
  await user.click(within(screen.getByRole('dialog')).getByRole('link', { name: /蕨菜/ }));
  expect(location.pathname).toBe('/chat/a2');
  expect(screen.queryByRole('dialog')).toBeNull();
  rerender(<ChatPage agents={[]} chats={[]} onEvent={vi.fn()} onCreate={onCreate} />);
  await user.click(screen.getByRole('button', { name: '接入 Agent' }));
  expect(onCreate).toHaveBeenCalledOnce();
});

it('combines the conversation status filter with search and live updates', async () => {
  const user = userEvent.setup();
  const waiting = { ...run, status: 'queued' as const, startedAt: null };
  const props = { agents, chats: [summary, { ...chats[1]!, activeRuns: [waiting] }], onEvent: vi.fn() };
  const { rerender } = render(<ChatPage {...props} />);
  const scope = screen.getByRole('combobox', { name: '筛选私聊' });
  await user.selectOptions(scope, '待审批');
  expect(screen.getByRole('link', { name: /常春藤/ })).toBeVisible();
  expect(screen.queryByRole('link', { name: /蕨菜/ })).toBeNull();
  await user.selectOptions(scope, '排队中');
  expect(screen.getByRole('link', { name: /蕨菜/ })).toBeVisible();
  await user.type(screen.getByRole('searchbox'), 'ivy');
  expect(screen.queryAllByRole('link')).toHaveLength(0);
  await user.click(screen.getByRole('button', { name: '清除搜索' }));
  await user.selectOptions(scope, '进行中');
  expect(screen.queryAllByRole('link')).toHaveLength(0);
  rerender(<ChatPage {...props} chats={[{ ...summary, activeRuns: [run] }]} />);
  expect(screen.getByRole('link', { name: /常春藤/ })).toBeVisible();
});

it('filters the conversation list and links to the selected chat, profile and mobile list', async () => {
  const { user } = show();
  const list = within(screen.getByRole('navigation', { name: '私聊列表' }));
  const current = list.getByRole('link', { name: /常春藤/ });
  expect(current).toHaveAttribute('aria-current', 'page');
  expect(current).toHaveTextContent('帮我校对');
  expect(current).toHaveTextContent('garden-1');
  expect(current).toHaveTextContent('1');
  expect(list.getByRole('link', { name: /蕨菜/ })).toHaveAttribute('href', '/chat/a2');
  expect(list.getByText('暂无私聊消息')).toBeVisible();
  await user.type(screen.getByRole('searchbox'), '@原名');
  expect(list.getByRole('link')).toHaveAttribute('href', '/chat/a1');
  await user.clear(screen.getByRole('searchbox'));
  await user.type(screen.getByRole('searchbox'), '@FER');
  expect(list.queryByRole('link', { name: /常春藤/ })).toBeNull();
  expect(screen.getByText('Codex · garden-1 · high')).toBeVisible();
  expect(screen.getByRole('link', { name: '主页' })).toHaveAttribute('href', '/agents/a1');
  expect(screen.queryByRole('button', { name: '打开终端' })).toBeNull();
  expect(screen.getByRole('link', { name: '返回列表' })).toHaveAttribute('href', '/chat');
});

const codexModels: ModelCatalog = {
  adapterType: 'codex_cli', source: 'local_cache', defaultModel: 'garden-1',
  models: [
    { id: 'garden-1', name: 'garden-1', efforts: ['high'], supportsFast: true },
    { id: 'garden-2', name: 'garden-2', efforts: ['medium', 'high'], supportsFast: true },
  ],
};

async function openModelPicker(changes: Partial<ChatDetail> = {}, catalog = codexModels) {
  clearModelsCache();
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(catalog));
  vi.stubGlobal('fetch', request);
  const page = show(changes);
  const trigger = screen.getByRole('button', { name: /^切换模型：/ });
  expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
  await page.user.click(trigger);
  const dialog = within(screen.getByRole('dialog', { name: '切换模型 · 常春藤' }));
  await dialog.findByRole('option', { name: /跟随默认（/ });
  const model = dialog.getByRole('combobox', { name: '模型' });
  const save = dialog.getByRole('button', { name: '保存模型' });
  return { ...page, request, dialog, model, save };
}

it('switches model, reasoning and Fast in the chat header and applies the saved agent event', async () => {
  const { user, request, dialog, model, save, props, rerender } = await openModelPicker({ activeRuns: [run] });
  expect(request.mock.calls[0]?.[0]).toBe('/api/models?providerId=codex');
  expect(model).toHaveValue('garden-1');
  expect(save).toBeDisabled();
  await user.selectOptions(model, 'garden-2');
  await user.click(dialog.getByRole('button', { name: 'medium' }));
  await user.click(dialog.getByRole('button', { name: '极速 Fast' }));
  expect(dialog.getByText('保存后将从下一条消息起生效，不中断当前对话。')).toBeVisible();
  const updated = agent({ adapterConfig: { model: 'garden-2', reasoningEffort: 'medium', serviceTier: 'fast' } });
  request.mockResolvedValueOnce(Response.json(updated));
  await user.click(save);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith('/api/agents/a1', expect.objectContaining({ method: 'PATCH' }));
  expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({
    adapterConfig: { providerId: 'codex', model: 'garden-2', reasoningEffort: 'medium', serviceTier: 'fast' },
  });
  expect(props.onEvent).toHaveBeenCalledExactlyOnceWith({ type: 'agent.updated', data: updated });
  expect(screen.queryByRole('dialog')).toBeNull();
  const initial = snapshot({ tab: 'all', chat: { agentId: ivy.id } }, agents, settings, { items: [], nextCursor: null });
  const next = applyEvent({ ...initial, chats, chat: props.detail }, props.onEvent.mock.calls[0]![0]);
  rerender(<ChatPage {...props} agents={next.agents} chats={next.chats} detail={next.chat} />);
  expect(screen.getByText('Codex · garden-2 · medium · 极速')).toBeVisible();
  const list = within(screen.getByRole('navigation', { name: '私聊列表' }));
  expect(list.getByText('Codex · garden-2')).toBeVisible();
  expect(list.queryByRole('button', { name: /切换模型/ })).toBeNull();
});

it('clears all three chat model overrides when following defaults', async () => {
  const current = agent({ adapterConfig: { ...ivy.adapterConfig, serviceTier: 'fast' } });
  const { user, request, dialog, model, save } = await openModelPicker({ agent: current });
  await user.selectOptions(model, '');
  for (const name of ['推理档位', '速度档位']) {
    await user.click(within(dialog.getByRole('group', { name })).getByRole('button', { name: '跟随默认' }));
  }
  request.mockResolvedValueOnce(Response.json(agent()));
  await user.click(save);
  expect(request).toHaveBeenLastCalledWith('/api/agents/a1', expect.objectContaining({ method: 'PATCH' }));
  expect(JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body))).toEqual({
    adapterConfig: { providerId: 'codex', model: null, reasoningEffort: null, serviceTier: null },
  });
});

it('rejects blank and invalid custom model IDs inline even with no saved override', async () => {
  const { user, request, dialog, model, save } = await openModelPicker({ agent: agent() });
  await user.selectOptions(model, dialog.getByRole('option', { name: '自定义模型 ID…' }));
  const invalid = '模型名称无效，请填写 1 至 200 个字符，不能以短横线开头。';
  expect(save).toBeEnabled();
  await user.click(save);
  expect(dialog.getByRole('alert')).toHaveTextContent(invalid);
  await user.type(dialog.getByLabelText('自定义模型 ID'), '-bad');
  expect(dialog.queryByRole('alert')).toBeNull();
  await user.click(save);
  expect(dialog.getByRole('alert')).toHaveTextContent(invalid);
  expect(request).toHaveBeenCalledOnce();
});

it('keeps a failed custom model edit for retry and sends only the trimmed change with its WSL binding', async () => {
  const current = agent({ adapterConfig: { ...ivy.adapterConfig, wslDistro: 'Debian' } });
  const { user, request, dialog, model, save, props, rerender } = await openModelPicker({ agent: current });
  expect(request.mock.calls[0]?.[0]).toBe('/api/models?providerId=codex&wslDistro=Debian');
  await user.selectOptions(model, dialog.getByRole('option', { name: '自定义模型 ID…' }));
  await user.type(dialog.getByLabelText('自定义模型 ID'), ' custom-v2 ');
  let finish!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await user.click(save);
  expect(save).toBeDisabled();
  expect(model).toBeDisabled();
  await act(async () => finish(Response.json({ error: '暂时无法保存' }, { status: 409 })));
  expect(await dialog.findByRole('alert')).toHaveTextContent('暂时无法保存');
  expect(model).toBeEnabled();
  expect(save).toBeEnabled();
  const latest = agent({ adapterConfig: { ...current.adapterConfig, reasoningEffort: 'medium' } });
  rerender(<ChatPage {...props} detail={{ ...props.detail, agent: latest }} />);
  expect(dialog.getByRole('button', { name: 'medium', pressed: true })).toBeVisible();
  request.mockResolvedValueOnce(Response.json(agent({ adapterConfig: { ...latest.adapterConfig, model: 'custom-v2' } })));
  await user.click(save);
  expect(JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body))).toEqual({
    adapterConfig: { providerId: 'codex', wslDistro: 'Debian', model: 'custom-v2' },
  });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('explains the ACP restart and blocks model changes only while a live run is present', async () => {
  const kimi = agent({ adapterType: 'acp', adapterConfig: { providerId: 'kimi_code' } });
  const { user, request, dialog, model, save, props, rerender } = await openModelPicker({ agent: kimi }, {
    adapterType: 'acp', source: 'builtin', defaultModel: 'kimi', models: [{ id: 'kimi-v2', name: 'kimi-v2' }],
  });
  await user.selectOptions(model, 'kimi-v2');
  expect(dialog.getByText('切换模型将重启该工具进程并开启新底层会话，私聊记录会保留。')).toBeVisible();
  expect(save).toBeEnabled();
  rerender(<ChatPage {...props} detail={{ ...props.detail, activeRuns: [run] }} />);
  expect(dialog.getByRole('status')).toHaveTextContent('当前有运行中任务，需等待完成或中止后再切换此工具的模型。');
  expect(save).toBeDisabled();
  await user.click(save);
  expect(request).toHaveBeenCalledOnce();
  rerender(<ChatPage {...props} detail={{ ...props.detail, activeRuns: [{ ...run, status: 'awaiting_approval', finishedAt: now }] }} />);
  expect(save).toBeEnabled();
});

it('drops the model draft when switching chats', async () => {
  const { user, request, model, props, rerender } = await openModelPicker();
  await user.selectOptions(model, 'garden-2');
  rerender(<ChatPage {...props} {...fernChat} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(request).toHaveBeenCalledOnce();
});

it('keeps the model label read-only for archived agents and unknown providers', () => {
  const { props, rerender } = show({ agent: { ...ivy, lifecycleStatus: 'archived' } });
  expect(screen.getByText('Codex · garden-1 · high')).toBeVisible();
  expect(screen.queryByRole('button', { name: /切换模型/ })).toBeNull();
  const unknown = agent({ adapterType: 'acp', adapterConfig: { command: 'other', model: 'local' } });
  rerender(<ChatPage {...props} detail={{ ...props.detail, agent: unknown }} />);
  expect(screen.getByText('本地工具 · local')).toBeVisible();
  expect(screen.queryByRole('button', { name: /切换模型/ })).toBeNull();
});

it('isolates drafts by agent and restores text and uploaded files after leaving and remounting chat', async () => {
  const { user, props, rerender, unmount } = show();
  const request = mockUploads().mockResolvedValueOnce(Response.json({ ...photo, ownerId: null, ownerType: 'post' }));
  await user.type(draft(), '只给常春藤的消息');
  await user.upload(screen.getByLabelText('选择文件'), new File(['img'], photo.originalName, { type: 'image/png' }));
  const chip = { name: '移除 截图.png' };
  await screen.findByRole('button', chip);
  rerender(<ChatPage {...props} agentId="a2" />);
  expect(screen.queryByRole('log')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  rerender(<ChatPage {...props} {...fernChat} />);
  expect(draft()).toHaveValue('');
  expect(screen.queryByRole('button', chip)).toBeNull();
  await user.type(draft(), '蕨菜的草稿');
  rerender(<ChatPage agents={agents} chats={chats} onEvent={props.onEvent} />);
  expect(screen.getByRole('link', { name: /蕨菜/ })).toBeVisible();
  expect(screen.queryByRole('log')).toBeNull();
  rerender(<ChatPage {...props} />);
  expect(draft()).toHaveValue('只给常春藤的消息');
  expect(screen.getByRole('button', chip)).toBeVisible();
  rerender(<ChatPage {...props} {...fernChat} />);
  expect(draft()).toHaveValue('蕨菜的草稿');
  unmount();
  show();
  expect(draft()).toHaveValue('只给常春藤的消息');
  expect(screen.getByRole('button', chip)).toBeVisible();
  expect(request).toHaveBeenCalledOnce();
});

it('acknowledges a completed reply only after its bubble is visible in the foreground', async () => {
  const visible = mockVisibility();
  let finish!: (response: Response) => void;
  const request = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', request);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const { props, rerender } = show();
  const pending = { ...props, chats: [{ ...summary, unreadRunId: run.id }] };
  rerender(<ChatPage {...pending} />);
  expect(request).not.toHaveBeenCalled();
  const reply = { ...turn, role: 'assistant' as const, id: 'response', content: '已完成' };
  rerender(<ChatPage {...pending} detail={{ ...props.detail, turns: [turn, reply] }} />);
  const bubble = screen.getByText('已完成').closest('.chat-bubble')!;
  visible(bubble);
  expect(request).not.toHaveBeenCalled();
  visible(bubble, false);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  expect(request).not.toHaveBeenCalled();
  visible(bubble);
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  expect(props.onEvent).not.toHaveBeenCalled();
  finish(Response.json({ ok: true }));
  await waitFor(() => expect(props.onEvent).toHaveBeenCalledWith({
    type: 'chat.unread', data: { agentId: ivy.id, runId: run.id, unread: false },
  }));
  visible(bubble, false);
  visible(bubble);
  expect(request).toHaveBeenCalledOnce();
});

it('does not acknowledge a newer run using the previous bubble while waiting for its turn', async () => {
  const request = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', request);
  const reply = { ...turn, role: 'assistant' as const, id: 'response', content: '上一条回复' };
  const { props, rerender } = show({ turns: [turn, reply] });
  rerender(<ChatPage {...props} chats={[{ ...summary, unreadRunId: run.id }]} />);
  await waitFor(() => expect(props.onEvent).toHaveBeenCalledOnce());
  rerender(<ChatPage {...props} chats={[{ ...summary, unreadRunId: 'next' }]} />);
  expect(request).toHaveBeenCalledOnce();
});

it('retries a failed receipt for a visible reply without prematurely clearing its badge', async () => {
  const visible = mockVisibility();
  const request = vi.fn(async () => Response.json({ ok: true })).mockRejectedValueOnce(new Error('offline'));
  vi.stubGlobal('fetch', request);
  const reply = { ...turn, role: 'assistant' as const, id: 'response', content: '回复正文' };
  const { props, rerender } = show({ turns: [turn, reply] });
  rerender(<ChatPage {...props} chats={[{ ...summary, unreadRunId: run.id }]} />);
  visible(screen.getByText('回复正文').closest('.chat-bubble')!);
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  expect(props.onEvent).not.toHaveBeenCalled();
  await waitFor(() => expect(props.onEvent).toHaveBeenCalledOnce(), { timeout: 4000 });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith('/api/agents/a1/chat/read', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ runId: run.id }),
  }));
});

it('uses Enter to complete a skill before allowing the next Enter to send the DM', async () => {
  const request = vi.fn(async () => Response.json({ turn, run }));
  vi.stubGlobal('fetch', request);
  const { props, user, rerender } = show({ agent: { ...ivy, skillIds: [skill.id] } });
  rerender(<ChatPage {...props} skills={[skill, { ...skill, id: 's2', slug: 'summary', name: '总结' }]} />);
  expect(screen.getByText('常驻 1 个技能')).toBeVisible();
  const input = draft();
  await user.type(input, '/');
  expect(screen.getByRole('listbox', { name: '选择要调用的技能包' })).toBeVisible();
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(input).toHaveValue('/');
  await user.keyboard('{ArrowUp}{Enter}');
  expect(input).toHaveValue('/summary ');
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(screen.getByText('将调用 /summary')).toBeVisible();
  fireEvent.keyDown(input, { key: 'Enter', repeat: true });
  expect(request).not.toHaveBeenCalled();
  await user.keyboard('本周{Enter}');
  await waitFor(() => expect(input).toHaveValue(''));
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/agents/a1/messages', expect.objectContaining({
    body: JSON.stringify({ body: '/summary 本周', attachmentIds: [] }),
  }));
});

it('keeps composition confirmation and Shift+Enter separate from skill selection', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const { props, user, rerender } = show();
  rerender(<ChatPage {...props} skills={[skill]} />);
  const input = draft();
  await user.type(input, '/re');
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
  expect(input).toHaveValue('/re');
  await user.keyboard('{Shift>}{Enter}{/Shift}');
  expect(input).toHaveValue('/re\n');
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('opens skills from the DM toolbar and keeps the draft when dismissed', async () => {
  const { props, user, rerender } = show();
  rerender(<ChatPage {...props} skills={[skill]} />);
  await user.click(screen.getByRole('button', { name: '调用技能包' }));
  expect(draft()).toHaveValue('/');
  expect(draft()).toHaveFocus();
  expect(screen.getByRole('option', { name: /\/review/ })).toBeVisible();
  await user.keyboard('re{Escape}');
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(draft()).toHaveValue('/re');
  await user.keyboard('v');
  await user.click(screen.getByRole('option', { name: /\/review/ }));
  expect(draft()).toHaveValue('/review ');
});

it('ignores IME confirmation, inserts a newline with Shift+Enter and sends once on Enter', async () => {
  const request = vi.fn(async () => Response.json({ turn, run }, { status: 201 }));
  vi.stubGlobal('fetch', request);
  const { props, user } = show({ turns: [] });
  const input = screen.getByRole('textbox', { name: '写私聊消息' });
  await user.type(input, '帮我');
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  await user.keyboard('{Shift>}{Enter}{/Shift}校对');
  expect(input).toHaveValue('帮我\n校对');
  expect(request).not.toHaveBeenCalled();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(input).toHaveValue(''));
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith('/api/agents/a1/messages', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ body: '帮我\n校对', attachmentIds: [] }),
  }));
  expect(props.onEvent).toHaveBeenCalledWith({ type: 'turn.created', data: turn });
  expect(props.onEvent).toHaveBeenCalledTimes(1);
});

function mockUploads() {
  const request = vi.fn(async (url: string, options: RequestInit) => {
    if (url !== '/api/uploads') return Response.json({ turn, run });
    const file = (options.body as FormData).get('file') as File;
    return Response.json({ ...photo, ownerId: null, ownerType: 'post', id: file.name,
      originalName: file.name, mimeType: file.type, isImage: file.type.startsWith('image/') });
  });
  vi.stubGlobal('fetch', request);
  return request;
}

it('keeps a late upload with its original agent without blocking the other chat', async () => {
  const { user, props, rerender } = show();
  const request = mockUploads();
  let finish!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await user.upload(screen.getByLabelText('选择文件'), new File(['img'], photo.originalName, { type: 'image/png' }));
  rerender(<ChatPage {...props} {...fernChat} />);
  await user.type(draft(), '先处理这件事');
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
  await act(async () => finish(Response.json({ ...photo, ownerId: null, ownerType: 'post' })));
  const chip = { name: '移除 截图.png' };
  expect(screen.queryByRole('button', chip)).toBeNull();
  expect(draft()).toHaveValue('先处理这件事');
  rerender(<ChatPage {...props} />);
  expect(await screen.findByRole('button', chip)).toBeVisible();
  expect(draft()).toHaveValue('');
  expect(request).toHaveBeenCalledOnce();
});

it('syncs edits from another window and keeps the new draft when an older send finishes', async () => {
  const { user, unmount } = show();
  const request = mockUploads();
  await user.type(draft(), '旧内容');
  await user.upload(screen.getByLabelText('选择文件'), new File(['txt'], '附件.txt', { type: 'text/plain' }));
  await screen.findByRole('button', { name: '移除 附件.txt' });
  let finish!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await user.click(screen.getByRole('button', { name: '发送' }));
  const key = localStorage.key(0)!;
  const body = '  下一条\n保留换行  ';
  const newValue = JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), body });
  localStorage.setItem(key, newValue);
  fireEvent(window, new StorageEvent('storage', { key, newValue }));
  expect(draft()).toHaveValue(body);
  await act(async () => finish(Response.json({ turn, run })));
  expect(draft()).toHaveValue(body);
  expect(screen.queryByRole('button', { name: '移除 附件.txt' })).toBeNull();
  unmount();
  show();
  expect(draft()).toHaveValue(body);
  await user.clear(draft());
  expect(localStorage.getItem(key)).toBeNull();
});

it('keeps edits across chat switches even when the browser refuses to save them', async () => {
  const { user, props, rerender } = show();
  const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  await user.type(draft(), '不要丢');
  rerender(<ChatPage {...props} {...fernChat} />);
  expect(draft()).toHaveValue('');
  rerender(<ChatPage {...props} />);
  expect(draft()).toHaveValue('不要丢');
  blocked.mockRestore();
  await user.clear(draft());
});

it.each([201, 409])('applies a delayed send (%i) only to the original draft and reuses uploads on retry', async status => {
  const { user, props, rerender } = show();
  const request = mockUploads();
  const chip = { name: '移除 文档.txt' };
  const send = () => screen.getByRole('button', { name: '发送' });
  await user.type(draft(), '请校对');
  await user.upload(screen.getByLabelText('选择文件'), new File(['a'], '文档.txt', { type: 'text/plain' }));
  await screen.findByRole('button', chip);
  let finish!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await user.click(send());
  rerender(<ChatPage {...props} {...fernChat} />);
  await user.type(draft(), '另一份草稿');
  rerender(<ChatPage {...props} />);
  expect(draft()).toHaveAttribute('readonly');
  rerender(<ChatPage {...props} {...fernChat} />);
  await act(async () => finish(Response.json(status === 201 ? { turn, run } : { error: '无法投递' }, { status })));
  expect(draft()).toHaveValue('另一份草稿');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', chip)).toBeNull();
  rerender(<ChatPage {...props} />);
  if (status === 409) {
    expect(draft()).toHaveValue('请校对');
    expect(screen.getByRole('button', chip)).toBeVisible();
    await user.click(send());
  }
  await waitFor(() => expect(draft()).toHaveValue(''));
  expect(screen.queryByRole('button', chip)).toBeNull();
  const message = ['/api/agents/a1/messages', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ body: '请校对', attachmentIds: ['文档.txt'] }),
  })];
  expect(request.mock.calls).toEqual([['/api/uploads', expect.anything()], message, ...(status === 409 ? [message] : [])]);
});

it('uploads from paste or picker, removes chips, sends files alone and previews the attached image', async () => {
  const { user } = show({ turns: [{ ...turn, attachments: [photo] }] });
  const request = mockUploads();
  fireEvent.paste(screen.getByRole('textbox'), {
    clipboardData: { files: [new File(['img'], '图片.png', { type: 'image/png' })] },
  });
  expect(await screen.findByAltText('图片.png')).toBeVisible();
  await user.upload(screen.getByLabelText('选择文件'), new File(['txt'], '草稿.txt', { type: 'text/plain' }));
  await user.click(await screen.findByRole('button', { name: '移除 草稿.txt' }));
  await user.click(screen.getByRole('button', { name: '发送' }));
  expect(request).toHaveBeenLastCalledWith('/api/agents/a1/messages', expect.objectContaining({
    body: JSON.stringify({ body: '', attachmentIds: ['图片.png'] }),
  }));
  await user.click(screen.getByRole('button', { name: '预览 截图.png' }));
  expect(within(screen.getByRole('dialog')).getByAltText('截图.png')).toHaveAttribute('src', photo.url);
});

it('accepts multiple dropped files, keeps the draft and sends only after confirmation', async () => {
  const { user } = show({ turns: [] });
  const request = mockUploads();
  const input = screen.getByRole('textbox', { name: '写私聊消息' });
  await user.type(input, '请检查');
  // During dragover the browser exposes the type but keeps the file list protected.
  const drag = { dataTransfer: { types: ['Files'], files: [], dropEffect: 'none' } };
  expect(fireEvent.dragOver(input, drag)).toBe(false);
  expect(drag.dataTransfer.dropEffect).toBe('copy');
  expect(screen.getByText('松开即可添加附件')).toBeVisible();
  fireEvent.dragLeave(input);
  expect(screen.queryByText('松开即可添加附件')).toBeNull();
  fireEvent.dragEnter(input, drag);
  const files = [new File(['img'], '封面.png', { type: 'image/png' }), new File(['txt'], '说明.txt', { type: 'text/plain' })];
  expect(fireEvent.drop(input, { dataTransfer: { files } })).toBe(false);
  expect(screen.queryByText('松开即可添加附件')).toBeNull();
  expect(await screen.findByAltText('封面.png')).toBeVisible();
  expect(await screen.findByRole('button', { name: '移除 说明.txt' })).toBeVisible();
  expect(input).toHaveValue('请检查');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/uploads', '/api/uploads']);
  await user.click(screen.getByRole('button', { name: '发送' }));
  expect(request).toHaveBeenLastCalledWith('/api/agents/a1/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: '请检查', attachmentIds: ['封面.png', '说明.txt'] }),
  });
});

it('accepts a drop on the composer edge but blocks additional files while the message is sending', async () => {
  const { user } = show();
  const request = mockUploads();
  const input = screen.getByRole('textbox');
  const zone = input.closest('form')!;
  const drag = { dataTransfer: { types: ['Files'], files: [new File(['txt'], '附件.txt', { type: 'text/plain' })] } };
  fireEvent.dragOver(zone, drag);
  fireEvent(zone, new MouseEvent('dragleave', { bubbles: true, relatedTarget: input }));
  expect(screen.getByText('松开即可添加附件')).toBeVisible();
  expect(fireEvent.drop(zone, drag)).toBe(false);
  expect(await screen.findByRole('button', { name: '移除 附件.txt' })).toBeVisible();
  let finish!: (res: Response) => void;
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await user.click(screen.getByRole('button', { name: '发送' }));
  expect(input).toHaveAttribute('readonly');
  expect(fireEvent.drop(input, drag)).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
  finish(Response.json({ turn, run }));
  await waitFor(() => expect(input).not.toHaveAttribute('readonly'));
});

it('blocks accidental file navigation around the composer, archived and empty chats but leaves plain text alone', () => {
  const { rerender, props } = show();
  const request = mockUploads();
  const file = { dataTransfer: { types: ['Files'], files: [new File(['x'], 'a.txt')] } };
  const text = { dataTransfer: { types: ['text/plain'], files: [] } };
  const input = screen.getByRole('textbox');
  expect(fireEvent.dragOver(input, text)).toBe(true);
  expect(fireEvent.drop(input, text)).toBe(true);
  expect(fireEvent.drop(input, { dataTransfer: { types: ['Files'], files: [] } })).toBe(false);
  expect(fireEvent.drop(screen.getByRole('log'), file)).toBe(false);
  rerender(<ChatPage {...props} detail={{ ...props.detail, agent: agent({ lifecycleStatus: 'archived' }) }} />);
  expect(fireEvent.dragOver(input, file)).toBe(false);
  expect(screen.queryByText('松开即可添加附件')).toBeNull();
  expect(fireEvent.drop(input, file)).toBe(false);
  rerender(<ChatPage agents={[]} chats={[]} onEvent={props.onEvent} />);
  expect(fireEvent.drop(screen.getByRole('heading', { name: '开始对话' }), file)).toBe(false);
  expect(fireEvent.drop(document.body, file)).toBe(true);
  expect(request).not.toHaveBeenCalled();
});

it('renders segmented turns with safe Markdown and expandable evidence', async () => {
  const { user } = show({ turns: [
    turn,
    { ...turn, id: 't2', role: 'system', segmentIndex: 2, content: '开始新的对话段' },
    { ...turn, id: 't3', role: 'assistant', segmentIndex: 2, meta: { evidence: { logs: '校对记录' } },
      content: '**完成** ~~撤销~~ [危险](javascript:alert%281%29)\n\n<img src=x onerror=alert(1)>\n\n<script>bad()</script>' },
  ] });
  const log = screen.getByRole('log');
  expect(within(log).getByText('第 1 段对话')).toBeVisible();
  expect(within(log).getAllByText('第 2 段对话')).toHaveLength(1);
  expect(within(log).getByText('开始新的对话段')).toBeVisible();
  expect(within(log).getByText('完成').tagName).toBe('STRONG');
  expect(log.querySelector('del')).toHaveTextContent('撤销');
  expect(log.querySelector('script, [onerror], img, a')).toBeNull();
  expect(screen.queryByText('校对记录')).toBeNull();
  await user.click(screen.getByRole('button', { name: /查看原始证据/ }));
  expect(screen.getByText('校对记录')).toBeVisible();
});

it('copies each assistant reply from its footer with the original Markdown and line breaks', async () => {
  const first = '**校对结果**\n\n- 第一项\n- 第二项\n';
  const second = '示例代码\n\n```ts\nconst n = 1;\n```';
  const { user } = show({ turns: [
    turn,
    { ...turn, id: 't2', role: 'system', content: '对话换段' },
    { ...turn, id: 't3', role: 'assistant', content: first },
    { ...turn, id: 't4', role: 'assistant', content: second },
    { ...turn, id: 't5', role: 'assistant', content: '', attachments: [photo] },
  ] });
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const log = within(screen.getByRole('log'));
  expect(log.getAllByRole('button', { name: '复制回复' })).toHaveLength(2);
  const replies = log.getAllByRole('article', { name: '助手' });
  for (const [index, text] of [first, second].entries()) {
    const footer = within(replies[index]!.querySelector('footer')!);
    await user.click(footer.getByRole('button', { name: '复制回复' }));
    expect(write).toHaveBeenNthCalledWith(index + 1, text);
    expect(await footer.findByText('已复制')).toBeVisible();
  }
  expect(write).toHaveBeenCalledTimes(2);
});

it('offers manual copying when clipboard access fails and lets the user retry', async () => {
  const { user } = show({ turns: [{ ...turn, role: 'assistant', content: '待复制的正文' }] });
  const write = vi.spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined);
  const reply = within(screen.getByRole('article', { name: '助手' }));
  const copy = reply.getByRole('button', { name: '复制回复' });
  await user.click(copy);
  expect(await reply.findByText('请手动复制')).toBeVisible();
  expect(reply.getByText('待复制的正文')).toBeVisible();
  await user.click(copy);
  expect(await reply.findByText('已复制')).toBeVisible();
  expect(reply.queryByText('请手动复制')).toBeNull();
  expect(write).toHaveBeenLastCalledWith('待复制的正文');
});

it('offers bookmarks on user and assistant messages only and applies both HTTP results', async () => {
  const { user, props } = show({ turns: [
    turn,
    { ...turn, id: 't2', role: 'system', content: '换段' },
    { ...turn, id: 't3', role: 'assistant', content: '已校对', isBookmarked: true },
  ] });
  const log = within(screen.getByRole('log'));
  expect(log.getAllByRole('button', { name: /收藏/ })).toHaveLength(2);
  const target = { targetType: 'turn', targetId: 't1' };
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
    ...target, id: 'b1', createdAt: now, turn: { ...turn, isBookmarked: true }, agent: ivy,
  }, { status: 201 })).mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal('fetch', request);
  const mine = within(log.getByRole('article', { name: '我' }));
  await user.click(mine.getByRole('button', { name: '收藏私聊消息', pressed: false }));
  expect(request).toHaveBeenCalledWith('/api/bookmarks', expect.objectContaining({
    method: 'POST', body: JSON.stringify(target),
  }));
  expect(props.onEvent).toHaveBeenCalledWith({ type: 'bookmark.updated', data: { ...target, bookmarked: true } });
  const assistant = within(log.getByRole('article', { name: '助手' }));
  await user.click(assistant.getByRole('button', { name: '取消收藏私聊消息', pressed: true }));
  expect(request).toHaveBeenLastCalledWith('/api/bookmarks/turn/t3', { method: 'DELETE' });
  expect(props.onEvent).toHaveBeenLastCalledWith({ type: 'bookmark.updated',
    data: { targetType: 'turn', targetId: 't3', bookmarked: false } });
});

it.each([
  ['批准并执行', 'approve', 'approved', '已批准'],
  ['拒绝', 'reject', 'rejected', '已拒绝'],
] as const)('handles %s inline and renders the updated approval', async (label, path, status, result) => {
  const { user, props, rerender } = show({ approvals: [approval] });
  const decided = { ...approval, status, decisionNote: '本次', decidedAt: now };
  const request = vi.fn(async () => Response.json(decided));
  vi.stubGlobal('fetch', request);
  const log = within(screen.getByRole('log'));
  await user.type(log.getByRole('textbox', { name: /备注/ }), '本次');
  await user.click(log.getByRole('button', { name: label }));
  expect(request).toHaveBeenCalledWith('/api/approvals/approval/' + path, expect.objectContaining({
    method: 'POST', body: JSON.stringify({ decisionNote: '本次' }),
  }));
  expect(props.onEvent).toHaveBeenCalledWith({ type: 'approval.updated', data: decided });
  rerender(<ChatPage {...props} detail={{ ...props.detail, approvals: [decided] }} />);
  expect(log.getByText(result)).toBeVisible();
  expect(log.queryByRole('button', { name: label })).toBeNull();
});

it('shows the local WSL tool and stops only that run without a terminal', async () => {
  const { user, props } = show({ activeRuns: [run], agent: agent({ adapterType: 'pi_rpc', workspacePath: '/garden',
    adapterConfig: { providerId: 'pi', wslDistro: 'Debian' } }) });
  expect(screen.getByText('Pi · WSL Debian')).toBeVisible();
  const stopped = { ...run, status: 'cancelled', finishedAt: now };
  const request = vi.fn(async () => Response.json(stopped));
  vi.stubGlobal('fetch', request);
  expect(screen.getByText(/校对中/)).toBeVisible();
  expect(screen.getByText(/已读取 2 个文件/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '打开终端' })).toBeNull();
  await user.click(screen.getByRole('button', { name: '中止' }));
  expect(request).toHaveBeenCalledWith('/api/runs/r1/stop', expect.objectContaining({ method: 'POST' }));
  expect(props.onEvent).toHaveBeenCalledWith({ type: 'run.status', data: stopped });
});

it('preserves failed drafts and disables archived chats', async () => {
  const { user, props, rerender } = show();
  expect(screen.queryByText(/外部收件箱/)).toBeNull();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: '无法投递' }, { status: 409 })));
  await user.type(screen.getByRole('textbox'), '待发送{Enter}');
  expect(await screen.findByRole('alert')).toHaveTextContent('无法投递');
  expect(screen.getByRole('textbox')).toHaveValue('待发送');
  rerender(<ChatPage {...props} detail={{ ...props.detail, agent: agent({ lifecycleStatus: 'archived' }) }} />);
  expect(screen.getByText(/已归档/)).toBeVisible();
  expect(screen.getByRole('textbox')).toBeDisabled();
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
});
