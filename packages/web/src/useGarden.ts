import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Agent, AgentList, AgentRun, AppSettingsPublic, ChatDetail, ChatSummary, NotificationsResponse,
  Post, Skill, SseEvent, Todo, WorkRun,
} from '@z/shared';
import { api, ApiError, errorText } from './api';
import { appendPage, applyEvent, indexRuns, isLiveRun, snapshot, type Counts, type Garden, type Page, type View } from './realtime';
import { useEventStream } from './useEventStream';
import { workItem } from './work';

function readPage(view: View, signal: AbortSignal, cursor?: string) {
  const query = new URLSearchParams();
  if (view.agentId) query.set('agentId', view.agentId);
  if (view.authorType) query.set('authorType', view.authorType);
  if (view.category) query.set('category', view.category);
  if (view.listId) query.set('listId', view.listId);
  if (view.tag) query.set('tag', view.tag);
  if (view.tab !== 'all' || !query.size) query.set('tab', view.tab);
  if (cursor) query.set('cursor', cursor);
  return api<Page>('/api/feed?' + query, { signal });
}

async function firstPage(view: View, signal: AbortSignal) {
  if (view.chat || view.page) return { items: [], nextCursor: null };
  if (view.postId) {
    const item = await api<Post>('/api/posts/' + encodeURIComponent(view.postId), { signal });
    return { items: [item], nextCursor: null };
  }
  try {
    return await readPage(view, signal);
  } catch (error) {
    // A deleted list has its own empty state, including when deletion races GET /api/lists.
    if (view.listId && error instanceof ApiError && error.status === 404) {
      return { items: [], nextCursor: null, deleted: true };
    }
    throw error;
  }
}

async function load(view: View, signal: AbortSignal, pageCount: number, fetchNotifications: boolean, showWork: boolean) {
  const [agents, settings, page, runs, lists, skills, notifications, chats, chat, active, todos] = await Promise.all([
    api<Agent[]>('/api/agents', { signal }),
    api<AppSettingsPublic>('/api/settings', { signal }),
    firstPage(view, signal),
    view.agentId ? api<AgentRun[]>('/api/agents/' + encodeURIComponent(view.agentId) + '/runs', { signal }) : [],
    api<AgentList[]>('/api/lists', { signal }),
    api<Skill[]>('/api/skills', { signal }),
    fetchNotifications ? api<NotificationsResponse>('/api/notifications?tab=all', { signal }) : undefined,
    api<ChatSummary[]>('/api/chats', { signal }).catch(error => {
      if (view.chat) throw error;
      return [];
    }),
    view.chat?.agentId ? api<ChatDetail>('/api/agents/' + encodeURIComponent(view.chat.agentId) + '/chat', { signal })
      : undefined,
    showWork ? api<WorkRun[]>('/api/runs/active', { signal }).catch(() => undefined) : undefined,
    api<Todo[]>('/api/todos', { signal }).catch(() => undefined),
  ]);
  let state: Garden = {
    ...snapshot(view, agents, settings, page), chats, chat, todos, skills,
    lists: 'deleted' in page ? lists.filter(list => list.id !== view.listId) : lists,
    unreadCount: notifications?.unreadCount ?? 0, pendingApprovalCount: notifications?.pendingApprovalCount ?? 0,
    initialNotifications: view.page === 'notifications' ? notifications : undefined,
  };
  for (let index = 1; index < pageCount && state.nextCursor; index++) {
    state = appendPage(state, await readPage(view, signal, state.nextCursor));
  }
  for (const run of runs) {
    if (isLiveRun(run)) state = applyEvent(state, { type: 'run.status', data: run });
  }
  if (showWork) {
    // The current feed alone misses scheduled runs, private messages and posts on other pages.
    const visibleRuns = active ?? Object.values({
      ...state.runs, ...Object.fromEntries(chats.flatMap(chat => chat.activeRuns).map(run => [run.id, run])),
    });
    state.work = visibleRuns.map(run => workItem(run));
  }
  return state;
}

function affectsNotifications(event: SseEvent) {
  return (event.type === 'notifications.updated' && !event.data.seenIds?.length) || event.type === 'approval.created'
    || event.type === 'approval.updated' || event.type === 'run.status';
}

export function useGarden(view: View, showWork: boolean) {
  const [state, setState] = useState<Garden>();
  const [error, setError] = useState('');
  const [paging, setPaging] = useState(false);
  const [revision, setRevision] = useState(0);
  const [activityRevision, setActivityRevision] = useState(0);
  const [autonomousRevision, setAutonomousRevision] = useState(0);
  const [notificationsRevision, setNotificationsRevision] = useState(0);
  const [bookmarksRevision, setBookmarksRevision] = useState(0);
  const pageCount = useRef(1);
  const countsRevision = useRef(-1);
  const request = useRef<AbortController | null>(null);
  const pending = useRef<SseEvent[] | null>(null);
  const refresh = useCallback(() => setRevision(n => n + 1), []);
  const onCounts = useCallback((counts: Counts) => {
    setState(current => current && { ...current, ...counts });
  }, []);
  const onEvent = useCallback((event: SseEvent) => {
    if (event.type === 'post.created' || event.type === 'post.updated' || event.type === 'comment.created') {
      setActivityRevision(n => n + 1);
    }
    // Another Agent's autonomous post also changes the site-wide daily total.
    if (event.type === 'settings.updated' || (event.type === 'post.created' && event.data.source === 'autonomous')) {
      setAutonomousRevision(n => n + 1);
    }
    if (affectsNotifications(event)) setNotificationsRevision(n => n + 1);
    if (event.type === 'bookmark.updated') setBookmarksRevision(n => n + 1);
    // The SSE endpoint has no replay cursor. Keep changes that race the HTTP snapshot.
    pending.current?.push(event);
    setState(current => {
      if (!current) return;
      const next = applyEvent(current, event);
      return current.initialNotifications && affectsNotifications(event)
        ? { ...next, initialNotifications: undefined } : next;
    });
  }, []);
  const { ready, offline } = useEventStream(onEvent, refresh);
  const indexes = useMemo(() => indexRuns(state?.runs ?? {}), [state?.runs]);

  // Expire only the results whose own display window ended, even when a
  // different task starts or another branch is waiting for approval.
  const deadline = state?.work.reduce((time, item) => Math.min(time, item.expiresAt ?? Infinity), Infinity);
  useEffect(() => {
    if (!deadline || !Number.isFinite(deadline)) return;
    const timer = setTimeout(() => {
      const now = Math.max(Date.now(), deadline);
      setState(current => current && {
        ...current, work: current.work.filter(item => !item.expiresAt || item.expiresAt > now),
      });
    }, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline]);

  useEffect(() => { pageCount.current = 1; }, [view]);
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    request.current = controller;
    const events: SseEvent[] = [];
    pending.current = events;
    setError('');
    setPaging(false);
    // The API returns full notification history. Reuse live counts between route changes.
    const fetchNotifications = view.page === 'notifications' || countsRevision.current !== revision;
    load(view, controller.signal, pageCount.current, fetchNotifications, showWork).then(initial => {
      if (controller.signal.aborted) return;
      if (view.listId && events.some(event => event.type === 'lists.updated')) {
        // The list metadata and its initial feed may have been read on opposite sides of an edit.
        refresh();
        return;
      }
      if (events.some(affectsNotifications)) initial.initialNotifications = undefined;
      countsRevision.current = revision;
      const snapshot = events.reduce(applyEvent, initial);
      setState(current => fetchNotifications || !current ? snapshot : {
        ...snapshot, unreadCount: current.unreadCount, pendingApprovalCount: current.pendingApprovalCount,
      });
    }).catch(e => {
      if (!controller.signal.aborted) setError(errorText(e));
    }).finally(() => { if (pending.current === events) pending.current = null; });
    return () => controller.abort();
  }, [view, revision, ready, refresh, showWork]);

  // A member edit can add older posts beyond the current cursor. Pin/order edits need no feed reload.
  const members = useRef<{ view: View; ids: string } | undefined>(undefined);
  useEffect(() => {
    if (!view.listId || state?.view !== view) return;
    const list = state.lists.find(item => item.id === view.listId);
    if (!list) return;
    const ids = list.agentIds.join(',');
    if (members.current?.view === view && members.current.ids !== ids) refresh();
    members.current = { view, ids };
  }, [view, state?.view, state?.lists, refresh]);

  async function more() {
    const signal = request.current?.signal;
    if (!signal || !state?.nextCursor || paging || pending.current) return;
    const events: SseEvent[] = [];
    pending.current = events;
    setPaging(true);
    setError('');
    try {
      const page = await readPage(view, signal, state.nextCursor);
      if (signal.aborted) return;
      pageCount.current++;
      // Replay against the pre-request state to avoid duplicating streamed log chunks.
      setState(events.reduce(applyEvent, appendPage(state, page)));
    } catch (e) { if (!signal.aborted) setError(errorText(e)); }
    finally {
      if (pending.current === events) pending.current = null;
      if (!signal.aborted) setPaging(false);
    }
  }
  return { state, onEvent, onCounts, offline, error, refresh, paging, more,
    notificationsRevision: notificationsRevision + revision, bookmarksRevision: bookmarksRevision + revision,
    profileRevision: activityRevision + revision, autonomousRevision: autonomousRevision + revision, ...indexes };
}
