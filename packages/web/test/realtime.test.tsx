import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentRun, ApprovalRequest, AutonomousStatus, Comment, SseEvent } from '@z/shared';
import { agent, makePost, settings as baseSettings, skill } from './fixtures';
import { applyEvent, snapshot, indexRuns } from '../src/realtime';
import { useEventStream } from '../src/useEventStream';
import { useGarden } from '../src/useGarden';

const post = makePost();
const run: AgentRun = {
  id: 'r1', agentId: 'a1', postId: post.id, status: 'running', triggerType: 'comment',
  currentStep: '读取文件', logTail: '初始', createdAt: post.createdAt, startedAt: post.createdAt,
  finishedAt: null, errorMessage: null, triggerCommentId: null, permissionOverride: null, promptText: '',
};
const settings = { ...baseSettings, lanEnabled: true };
function initial() {
  return snapshot({ tab: 'all' }, [agent()], settings, { items: [post], nextCursor: null });
}
afterEach(() => { vi.useRealTimers(); });

const autonomous: AutonomousStatus = {
  agentId: 'a1', enabled: true, paused: false, running: true, nextWakeupAt: null, lastRun: null,
  todayWakeups: 1, maxWakeupsPerDay: 4, todayPosts: 0, maxPostsPerDay: 2, globalTodayPosts: 0, globalDailyPostLimit: 5,
};

it('keeps autonomous status separate for each Agent and independent of ordinary runs and the feed', () => {
  const state = initial();
  const data = autonomous;
  const running = applyEvent(state, { type: 'autonomous.status', data });
  const other = { ...data, agentId: 'a2' };
  const both = applyEvent(running, { type: 'autonomous.status', data: other });
  const done = { ...data, running: false, todayPosts: 1, globalTodayPosts: 1 };
  const next = applyEvent(both, { type: 'autonomous.status', data: done });
  expect(running.autonomousByAgent).toEqual({ a1: data });
  expect(next.autonomousByAgent).toEqual({ a1: done, a2: other });
  expect(next.posts).toBe(state.posts);
  expect(next.runs).toBe(state.runs);
  expect(next.work).toBe(state.work);
});

it('streams autonomous status directly and revalidates on autonomous posts or global settings changes', async () => {
  let stream: EventTarget;
  vi.stubGlobal('EventSource', class extends EventTarget {
    onopen?: () => void;
    constructor() { super(); stream = this; queueMicrotask(() => this.onopen?.()); }
    close() {}
  });
  vi.stubGlobal('fetch', async (path: string) => Response.json(path === '/api/settings' ? settings
    : path === '/api/agents' ? [agent()] : path.startsWith('/api/feed') ? { items: [], nextCursor: null } : []));
  const view = { tab: 'all', agentId: 'a1' } as const;
  const { result } = renderHook(() => useGarden(view, false));
  await waitFor(() => expect(result.current.state?.view).toBe(view));
  const emit = (event: SseEvent) => act(() => {
    stream.dispatchEvent(new MessageEvent(event.type, { data: JSON.stringify(event) }));
  });
  const initialRevision = result.current.autonomousRevision;
  emit({ type: 'autonomous.status', data: autonomous });
  expect(result.current.state?.autonomousByAgent?.a1).toEqual(autonomous);
  emit({ type: 'post.created', data: post });
  expect(result.current.autonomousRevision).toBe(initialRevision);
  emit({ type: 'post.created', data: makePost({ id: 'auto', source: 'autonomous' }) });
  expect(result.current.autonomousRevision).toBe(initialRevision + 1);
  emit({ type: 'settings.updated', data: { ...settings, autonomous: { ...settings.autonomous, paused: true } } });
  expect(result.current.autonomousRevision).toBe(initialRevision + 2);
});

it('replaces the curated skills on every skills.updated event', () => {
  const state = initial();
  expect(state.skills).toEqual([]);
  const next = applyEvent(state, { type: 'skills.updated', data: [skill] });
  expect(next.skills).toEqual([skill]);
  expect(applyEvent(next, { type: 'skills.updated', data: [] }).skills).toEqual([]);
  expect(next.posts).toBe(state.posts);
});

it('keeps the equipped agents in sync when another tab changes an Agent', () => {
  const state = { ...initial(), skills: [skill] };
  const equipped = agent({ id: 'a2', skillIds: ['s1'] });
  const next = applyEvent(state, { type: 'agent.created', data: equipped });
  expect(next.skills[0]?.agentIds).toEqual(['a2']);
  const echo = applyEvent(next, { type: 'agent.updated', data: equipped });
  expect(echo.skills).toBe(next.skills);
  const removed = applyEvent(echo, { type: 'agent.updated', data: { ...equipped, skillIds: [] } });
  expect(removed.skills[0]?.agentIds).toEqual([]);
});

it('clears only the confirmed post, comment and approval dots and retains the pending decision', () => {
  const approval: ApprovalRequest = {
    id: 'ap', unreadKey: 'approval:ap', postId: post.id, commentId: 'c1', agentId: 'a1', runId: null,
    title: '请确认', planSummary: '方案', proposedActions: [], decisionNote: null, status: 'pending',
    createdAt: post.createdAt, decidedAt: null,
  };
  const comment: Comment = { ...post, id: 'c1', unreadKey: 'comment:c1', postId: post.id, runId: null,
    isHidden: false, parentCommentId: null, body: '建议', approvalRequests: [approval] };
  const state = initial();
  state.posts = [{ ...post, needsAttention: true, unreadKey: 'post:p1',
    comments: [comment, { ...comment, id: 'c2', unreadKey: 'comment:c2', approvalRequests: [] }] }];
  const next = applyEvent(state, { type: 'notifications.updated', data: { unreadCount: 1, pendingApprovalCount: 1,
    seenIds: ['post:p1', 'comment:c1', 'approval:ap'] } });
  const updated = next.posts[0]!;
  expect(updated.needsAttention).toBe(true);
  expect(updated.unreadKey).toBeUndefined();
  expect(updated.comments[0]!.unreadKey).toBeUndefined();
  expect(updated.comments[0]!.approvalRequests[0]).toMatchObject({ status: 'pending', unreadKey: undefined });
  expect(updated.comments[1]!.unreadKey).toBe('comment:c2');
  const done = applyEvent(next, { type: 'notifications.updated',
    data: { unreadCount: 0, pendingApprovalCount: 1, seenIds: ['comment:c2'] } });
  expect(done.posts[0]!.needsAttention).toBe(false);
  expect(done.pendingApprovalCount).toBe(1);
});

it('keeps the latest notification count through a delayed confirmation and preserves pending chat approvals', () => {
  const state = initial();
  state.chat = { agent: agent(), turns: [], activeRuns: [], approvals: [{
    id: 'dm', unreadKey: 'approval:dm', postId: null, commentId: null, agentId: 'a1', runId: null, title: '请确认',
    planSummary: '方案', proposedActions: [], decisionNote: null, status: 'pending', createdAt: post.createdAt, decidedAt: null,
  }] };
  const receipt: SseEvent = { type: 'notifications.updated',
    data: { unreadCount: 0, pendingApprovalCount: 1, seenIds: ['approval:dm'] } };
  const next = applyEvent(state, receipt);
  expect(next.chat?.approvals[0]).toMatchObject({ unreadKey: undefined, status: 'pending' });
  const newer = applyEvent(next, { type: 'notifications.updated', data: { unreadCount: 2, pendingApprovalCount: 1 } });
  expect(applyEvent(newer, receipt).unreadCount).toBe(2);
});

it('merges HTTP echoes and SSE events, routes approvals to comments, and clears attention while preserving the feed', () => {
  const comment: Comment = { ...post, id: 'c1', postId: post.id, runId: null, isHidden: false, parentCommentId: null, body: '建议' };
  const approval: ApprovalRequest = {
    id: 'ap', postId: post.id, commentId: 'c1', agentId: 'a1', runId: null, title: '请确认',
    planSummary: '方案', proposedActions: [], decisionNote: null, status: 'pending', createdAt: post.createdAt, decidedAt: null,
  };
  const events: SseEvent[] = [
    { type: 'post.created', data: post },
    { type: 'comment.created', data: comment }, { type: 'comment.created', data: comment },
    { type: 'approval.created', data: approval },
    { type: 'approval.updated', data: { ...approval, status: 'approved' } },
    { type: 'agent.status', data: agent({ runtimeStatus: 'running' }) },
    { type: 'settings.updated', data: { ...settings, lanEnabled: false } },
  ];
  const state = events.reduce(applyEvent, initial());
  expect(state.posts).toHaveLength(1);
  expect(state.posts[0]!.comments).toHaveLength(1);
  expect(state.posts[0]!.comments[0]!.approvalRequests.map(a => a.status)).toEqual(['approved']);
  expect(state.agents[0]!.runtimeStatus).toBe('running');
  expect(state.settings.lanEnabled).toBe(false);
  const cleared = applyEvent(state, { type: 'attention.count', data: { count: 0 } });
  expect(cleared.posts).toMatchObject([{ id: post.id, needsAttention: false }]);
});

it('propagates a changed WSL tool binding to the profile, chat list and active chat', () => {
  const state = initial();
  state.chat = { agent: agent(), turns: [], activeRuns: [], approvals: [] };
  state.chats = [{ agent: agent(), lastTurn: null, activeRuns: [], pendingApprovals: 0, unreadOrPending: false }];
  const updated = agent({ adapterType: 'acp', adapterConfig: { providerId: 'kimi_code', wslDistro: 'Ubuntu' } });
  const next = applyEvent(state, { type: 'agent.updated', data: updated });
  expect(next.agents[0]).toEqual(updated);
  expect(next.chats[0]?.agent).toEqual(updated);
  expect(next.chat?.agent).toEqual(updated);
});

it('keeps a bounded incremental tail, ignores stale database log snapshots and retires completed runs', () => {
  let state = applyEvent(initial(), { type: 'run.status', data: run });
  const posts = state.posts;
  state = applyEvent(state, { type: 'run.log', data: { runId: 'r1', agentId: 'a1', chunk: '日志' } });
  expect(state.posts).toBe(posts);
  state = applyEvent(state, { type: 'run.status', data: { ...run, currentStep: '写入' } });
  expect(state.runLogs.r1).toBe('初始日志');
  const { activeRunsByAgent, activeRunsByPost } = indexRuns(state.runs);
  expect(activeRunsByAgent.a1?.[0]?.currentStep).toBe('写入');
  expect(activeRunsByPost.p1).toHaveLength(1);
  state = applyEvent(state, { type: 'run.log', data: { runId: 'r1', agentId: 'a1', chunk: 'x'.repeat(60000) } });
  expect(state.runLogs.r1!.length).toBeLessThan(60000);
  state = applyEvent(state, { type: 'run.status', data: { ...run, status: 'succeeded' } });
  expect(state.runLogs.r1).toBeUndefined();
  expect(indexRuns(state.runs).activeRunsByPost.p1).toBeUndefined();
});

it('keeps live approval pauses and their streamed logs until the turn has finished', () => {
  let state = applyEvent(initial(), { type: 'run.status', data: run });
  state = applyEvent(state, { type: 'run.log', data: { runId: 'r1', agentId: 'a1', chunk: '日志' } });
  const paused = { ...run, status: 'awaiting_approval' as const };
  state = applyEvent(state, { type: 'run.status', data: paused });
  expect(indexRuns(state.runs).activeRunsByAgent.a1).toEqual([paused]);
  expect(state.runLogs.r1).toBe('初始日志');
  state = applyEvent(state, { type: 'run.status', data: { ...paused, finishedAt: post.createdAt } });
  expect(state.runs.r1).toBeUndefined();
  expect(state.runLogs.r1).toBeUndefined();
});

it('keeps stable step identities through tool pairs, repeated commands and timeline trimming', () => {
  let state = initial();
  function step(currentStep: string) {
    state = applyEvent(state, { type: 'run.status', data: { ...run, currentStep } });
  }
  step('read · 开始');
  step('read · 完成');
  step('read · 开始');
  step('read · 完成');
  expect(state.work[0]?.steps.map(item => item.label)).toEqual(['读取文件', '读取文件']);
  step('rg private');
  step('rg private');
  step('cat private');
  step('pnpm test');
  const prior = state.work[0]!.steps;
  expect(prior).toHaveLength(5);
  step('apply_patch');
  expect(state.work[0]!.steps.slice(0, 4)).toEqual(prior.slice(1));
  expect(state.work[0]!.steps.at(-1)).toEqual({ id: 6, label: '编辑文件' });
  expect(JSON.stringify(state.work)).not.toContain('private');
});

it('does not open a work panel for stale post data or repeated terminal events', () => {
  const ended = { ...run, status: 'cancelled' as const, finishedAt: run.startedAt };
  const latePost = { ...post, activeRuns: [run] };
  let state = applyEvent(initial(), { type: 'post.updated', data: latePost });
  expect(state.work).toEqual([]);
  state = applyEvent(state, { type: 'run.status', data: ended });
  expect(state.work).toEqual([]);
  state = applyEvent(state, { type: 'run.status', data: run });
  state = applyEvent(state, { type: 'run.status', data: ended });
  expect(state.work[0]?.expiresAt).toBeDefined();
  expect(applyEvent(state, { type: 'run.status', data: ended }).work).toBe(state.work);
  expect(applyEvent(state, { type: 'post.updated', data: latePost }).work).toBe(state.work);
});

it('maintains author filters and chronological order when old posts are updated', () => {
  const state = { ...initial(), view: { tab: 'agents' as const, agentId: 'a1' } };
  const other = makePost({ id: 'other', authorAgentId: 'a2' });
  const first = applyEvent(state, { type: 'post.created', data: other });
  expect(first.posts).toEqual([post]);
  const next = applyEvent(first, { type: 'post.created', data: makePost({ id: 'p2', createdAt: '2026-12-20T00:00:00Z' }) });
  expect(applyEvent(next, { type: 'post.updated', data: post }).posts.map(p => p.id)).toEqual(['p2', 'p1']);
});

it('counts a background DM approval once when SSE overlaps a snapshot and a decision is echoed', () => {
  const pending = { ...run, postId: null, triggerType: 'direct_message' as const, status: 'awaiting_approval' as const };
  const approval: ApprovalRequest = {
    id: 'approval', postId: null, commentId: null, agentId: 'a1', runId: run.id, title: '确认',
    planSummary: '方案', proposedActions: [], decisionNote: null, status: 'pending', createdAt: post.createdAt, decidedAt: null,
  };
  let state = initial();
  state.chats = [{ agent: agent(), lastTurn: null, activeRuns: [pending, { ...pending, id: 'other' }],
    pendingApprovals: 2, unreadOrPending: true }];
  state = applyEvent(state, { type: 'approval.created', data: approval });
  expect(state.chats[0]!.pendingApprovals).toBe(2);
  const decided = { ...approval, status: 'approved' as const };
  state = applyEvent(state, { type: 'approval.updated', data: decided });
  state = applyEvent(state, { type: 'run.status', data: { ...pending, status: 'succeeded' } });
  state = applyEvent(state, { type: 'approval.updated', data: decided });
  expect(state.chats[0]!.pendingApprovals).toBe(1);
});

it('reads named {type,data} frames, backs off, resynchronizes after reconnect and closes on unmount', () => {
  vi.useFakeTimers();
  const streams: FakeSource[] = [];
  class FakeSource extends EventTarget {
    constructor(public url: string) { super(); streams.push(this); }
    close = vi.fn();
    onerror?: () => void;
    onopen?: () => void;
  }
  vi.stubGlobal('EventSource', FakeSource);
  const receive = vi.fn();
  const sync = vi.fn();
  const view = renderHook(() => useEventStream(receive, sync));
  const source = streams[0]!;
  expect(source.url).toBe('/api/events');
  const update = { type: 'notifications.updated', data: { unreadCount: 9, pendingApprovalCount: 3 } };
  act(() => {
    source.onopen!();
    source.dispatchEvent(new MessageEvent(update.type, { data: JSON.stringify(update) }));
    source.onerror!();
  });
  expect(receive).toHaveBeenCalledWith(update);
  expect(source.close).toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1000));
  expect(streams).toHaveLength(2);
  act(() => { streams[1]!.onerror!(); vi.advanceTimersByTime(1000); });
  expect(streams).toHaveLength(2);
  act(() => { vi.advanceTimersByTime(1000); streams[2]!.onopen!(); });
  expect(sync).toHaveBeenCalledOnce();
  view.unmount();
  expect(streams[2]!.close).toHaveBeenCalled();
});

it('replaces lists and notification counts and updates hidden replies and bookmarks by type and id', () => {
  const list = { id: 'l', name: '花匠', description: '', agentIds: ['a1'], pinOrder: 0, isPinned: true,
    createdAt: post.createdAt, updatedAt: post.createdAt };
  const comment: Comment = { ...post, postId: post.id, runId: null, isHidden: false, parentCommentId: null };
  const turn = { id: post.id, role: 'assistant' as const, agentId: 'a1', isBookmarked: false, attachments: [],
    content: '早上好', createdAt: post.createdAt, segmentIndex: 1, meta: {}, runId: null };
  const state = initial();
  state.chat = { agent: agent(), turns: [turn], approvals: [], activeRuns: [] };
  state.chats = [{ agent: agent(), lastTurn: turn, unreadOrPending: false, pendingApprovals: 0, activeRuns: [] }];
  const events: SseEvent[] = [
    { type: 'lists.updated', data: [list] },
    { type: 'skills.updated', data: [] },
    { type: 'notifications.updated', data: { unreadCount: 17, pendingApprovalCount: 4 } },
    { type: 'comment.created', data: comment },
    { type: 'comment.updated', data: { ...comment, isHidden: true } },
    { type: 'bookmark.updated', data: { targetId: post.id, targetType: 'comment', bookmarked: true } },
  ];
  let next = events.reduce(applyEvent, state);
  expect(next).toMatchObject({ lists: [list], unreadCount: 17, pendingApprovalCount: 4,
    posts: [{ isBookmarked: false, comments: [{ isHidden: true, isBookmarked: true }] }] });
  for (const targetType of ['post', 'turn'] as const) {
    next = applyEvent(next, { type: 'bookmark.updated', data: { targetId: post.id, targetType, bookmarked: true } });
  }
  expect(next.chat?.turns[0]?.isBookmarked).toBe(true);
  expect(next.chats[0]?.lastTurn?.isBookmarked).toBe(true);
  expect(next.posts[0]?.isBookmarked).toBe(true);
  expect(applyEvent(next, { type: 'lists.updated', data: [] }).lists).toEqual([]);
  expect(state.posts[0]?.comments).toEqual([]);
});

it('filters live posts by agent author, list membership or a hashtag in either the post or a comment', () => {
  const human = makePost({ id: 'human', authorAgentId: null, authorType: 'human', authorAgent: null, body: '#无关' });
  const event = { type: 'post.created' as const, data: human };
  const base = { ...initial(), posts: [] };
  expect(applyEvent({ ...base, view: { tab: 'agents' } }, event).posts).toEqual([]);
  const list = { id: 'l', name: '花匠', description: '', agentIds: ['a1'], pinOrder: 0, isPinned: true,
    createdAt: post.createdAt, updatedAt: post.createdAt };
  const byList = { ...base, view: { tab: 'all' as const, listId: 'l' }, lists: [list] };
  expect(applyEvent(byList, event).posts).toEqual([]);
  expect(applyEvent(byList, { ...event, data: { ...human, mentionedAgentIds: ['a1'] } }).posts).toHaveLength(1);
  expect(applyEvent(byList, { ...event, data: post }).posts).toHaveLength(1);
  const byTag = { ...base, view: { tab: 'all' as const, tag: 'web' } };
  expect(applyEvent(byTag, event).posts).toEqual([]);
  const comment = { ...post, postId: human.id, runId: null, isHidden: false, parentCommentId: null, body: '新消息#Web' };
  const live = applyEvent(byTag, { type: 'post.updated', data: { ...human, comments: [comment] } });
  expect(live.posts).toHaveLength(1);
  expect(applyEvent(live, { type: 'post.updated', data: human }).posts).toHaveLength(0);
});

it('keeps newer approval and bookmark events when an earlier visibility write returns', () => {
  const comment: Comment = { ...post, id: 'c', postId: post.id, runId: null, isHidden: false, parentCommentId: null };
  const events: SseEvent[] = [
    { type: 'comment.created', data: comment },
    { type: 'approval.created', data: { id: 'ap', postId: post.id, commentId: 'c', agentId: 'a1', runId: null,
      title: '请确认', planSummary: '方案', proposedActions: [], decisionNote: null, status: 'pending',
      createdAt: post.createdAt, decidedAt: null } },
    { type: 'bookmark.updated', data: { targetId: 'c', targetType: 'comment', bookmarked: true } },
    { type: 'comment.updated', data: { ...comment, isHidden: true } },
  ];
  expect(events.reduce(applyEvent, initial()).posts[0]?.comments[0]).toMatchObject({
    isHidden: true, isBookmarked: true, approvalRequests: [{ id: 'ap', status: 'pending' }],
  });
});
