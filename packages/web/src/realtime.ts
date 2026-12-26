import { extractHashtags } from '@z/shared';
import type { Agent, AgentList, AgentRun, AppSettingsPublic, AutonomousStatus, ChatDetail, ChatSummary, FeedTab,
  NotificationsResponse, Post, Skill, SseEvent, Todo } from '@z/shared';
import { updateWork, type WorkItem } from './work';

export interface View {
  tab: FeedTab;
  listId?: string;
  tag?: string;
  page?: 'notifications' | 'bookmarks' | 'lists' | 'skills' | 'missing';
  agentId?: string;
  postId?: string;
  chat?: { agentId?: string };
  authorType?: Post['authorType'];
  category?: Post['category'];
}

export interface Page { items: Post[]; nextCursor: string | null }
export type Counts = Pick<NotificationsResponse, 'unreadCount' | 'pendingApprovalCount'>;
export interface Garden extends Counts {
  view: View;
  agents: Agent[];
  chats: ChatSummary[];
  chat?: ChatDetail;
  settings: AppSettingsPublic;
  posts: Post[];
  lists: AgentList[];
  skills: Skill[];
  todos?: Todo[];
  initialNotifications?: NotificationsResponse;
  seenNotificationIds?: ReadonlySet<string>;
  nextCursor: string | null;
  runs: Record<string, AgentRun>;
  autonomousByAgent?: Record<string, AutonomousStatus>;
  work: WorkItem[];
  runLogs: Record<string, string>;
}

export function isLiveRun(run: AgentRun) {
  // A native permission prompt pauses a live turn. A post-turn plan already has a finish time.
  return run.status === 'queued' || run.status === 'running'
    || (run.status === 'awaiting_approval' && run.finishedAt === null);
}

export function indexRuns(runs: Garden['runs']) {
  const activeRunsByAgent: Record<string, AgentRun[]> = {};
  const activeRunsByPost: Record<string, AgentRun[]> = {};
  for (const run of Object.values(runs)) {
    (activeRunsByAgent[run.agentId] ??= []).push(run);
    if (run.postId) (activeRunsByPost[run.postId] ??= []).push(run);
  }
  return { activeRunsByAgent, activeRunsByPost };
}

export function snapshot(view: View, agents: Agent[], settings: AppSettingsPublic, page: Page): Garden {
  const { humanProfile, autonomous, lanEnabled, serverPort } = settings;
  return appendPage({
    view, agents, chats: [], settings: { humanProfile, autonomous, lanEnabled, serverPort }, posts: [], nextCursor: null,
    lists: [], skills: [], unreadCount: 0, pendingApprovalCount: 0, runs: {}, runLogs: {}, work: [],
  }, page);
}

export function appendPage(state: Garden, page: Page): Garden {
  const ids = new Set(state.posts.map(item => item.id));
  const added = page.items.filter(item => !ids.has(item.id));
  const runs = { ...state.runs };
  const runLogs = { ...state.runLogs };
  for (const item of added) {
    for (const run of item.activeRuns.filter(isLiveRun)) {
      runs[run.id] ??= run;
      runLogs[run.id] ??= run.logTail;
    }
  }
  return { ...state, runs, runLogs, posts: [...state.posts, ...added], nextCursor: page.nextCursor };
}

// Mirror the server's list and tag indexes so the stream cannot leak unrelated posts into a filtered feed.
function matches({ view, lists }: Garden, post: Post) {
  const { tab, postId, agentId, authorType, category, listId, tag } = view;
  if (postId) return post.id === postId;
  if (post.isArchived || (agentId && post.authorAgentId !== agentId)) return false;
  if ((authorType && post.authorType !== authorType) || (category && post.category !== category)) return false;
  if (tab === 'agents' && post.authorType !== 'agent') return false;
  if (listId) {
    const members = lists.find(list => list.id === listId)?.agentIds;
    if (!members?.some(id => id === post.authorAgentId || post.mentionedAgentIds.includes(id))) return false;
  }
  return !tag || extractHashtags(post.body).includes(tag)
    || post.comments.some(comment => extractHashtags(comment.body).includes(tag));
}

function upsert<T extends { id: string }>(list: T[], item: T) {
  return list.some(x => x.id === item.id) ? list.map(x => x.id === item.id ? item : x) : [...list, item];
}

function updateEquippedAgents(skills: Skill[], agent: Agent) {
  let next = skills;
  for (const [i, skill] of skills.entries()) {
    const equipped = agent.skillIds.includes(skill.id);
    if (skill.agentIds.includes(agent.id) === equipped) continue;
    if (next === skills) next = skills.slice();
    const agentIds = equipped ? [...skill.agentIds, agent.id] : skill.agentIds.filter(id => id !== agent.id);
    next[i] = { ...skill, agentIds };
  }
  return next;
}

function updatePost(state: Garden, post: Post, created: boolean): Garden {
  if (state.view.chat || state.view.page) return state;
  const previous = state.posts.find(p => p.id === post.id);
  // An HTTP create response can arrive after the stream already added comments and runs.
  if (created && previous) return state;
  const visible = matches(state, post);
  if (!visible && !previous) return state;
  let posts: Post[];
  if (!visible) posts = state.posts.filter(p => p.id !== post.id);
  else if (previous) posts = upsert(state.posts, post);
  else {
    const index = state.posts.findIndex(item => item.createdAt <= post.createdAt);
    if (index < 0 && state.nextCursor) return state;
    posts = state.posts.slice();
    posts.splice(index < 0 ? posts.length : index, 0, post);
  }
  let next = { ...state, posts };
  for (const run of post.activeRuns) {
    if (isLiveRun(run) && !state.runs[run.id]) next = applyEvent(next, { type: 'run.status', data: run });
  }
  // A delayed post response can still list a finished task. The global panel
  // follows the active-runs snapshot and the run event stream directly.
  return { ...next, work: state.work };
}

function updateSummary(state: Garden, id: string, change: (item: ChatSummary) => Partial<ChatSummary>, agent?: Agent) {
  const current = state.chats.find(item => item.agent.id === id);
  if (agent?.lifecycleStatus === 'archived') return state.chats.filter(item => item.agent.id !== id);
  if (!current && !agent) return state.chats;
  const item = current ?? { agent: agent!, lastTurn: null, activeRuns: [], pendingApprovals: 0, unreadOrPending: false };
  const next = { ...item, ...change(item) };
  next.unreadOrPending = next.pendingApprovals > 0 || next.activeRuns.length > 0 || next.agent.runtimeStatus === 'awaiting_approval';
  const chats = current ? state.chats.map(old => old === current ? next : old) : [...state.chats, next];
  if (next.lastTurn !== item.lastTurn || next.agent !== item.agent || !current) {
    chats.sort((a, b) => Date.parse(b.lastTurn?.createdAt ?? b.agent.updatedAt)
      - Date.parse(a.lastTurn?.createdAt ?? a.agent.updatedAt));
  }
  return chats;
}

function updateChatRuns(active: AgentRun[], run: AgentRun) {
  if (!isLiveRun(run) && run.status !== 'awaiting_approval') return active.filter(item => item.id !== run.id);
  const previous = active.find(item => item.id === run.id);
  return upsert(active, previous ? { ...run, logTail: previous.logTail || run.logTail } : run);
}

function clearSeen(state: Garden, ids: string[]) {
  const seen = new Set(ids);
  function clear<T extends { unreadKey?: string }>(item: T): T {
    return item.unreadKey && seen.has(item.unreadKey) ? { ...item, unreadKey: undefined } : item;
  }
  function message<T extends Pick<Post, 'unreadKey' | 'approvalRequests'>>(item: T): T {
    const next = clear(item);
    return item.approvalRequests.some(a => a.unreadKey && seen.has(a.unreadKey))
      ? { ...next, approvalRequests: item.approvalRequests.map(clear) } : next;
  }
  const posts = state.posts.map(post => {
    const next = message(post);
    const comments = post.comments.map(message);
    if (next === post && comments.every((comment, i) => comment === post.comments[i])) return post;
    return { ...next, comments, needsAttention: !!next.unreadKey || comments.some(c => c.unreadKey) };
  });
  const chat = state.chat && { ...state.chat, approvals: state.chat.approvals.map(clear) };
  // The notification panel owns its fetched rows. Keep confirmations across filter changes
  // so even a snapshot that started before the acknowledgement cannot restore a dot.
  const seenNotificationIds = state.view.page === 'notifications'
    ? new Set([...state.seenNotificationIds ?? [], ...ids]) : seen;
  return { posts, chat, seenNotificationIds };
}

export function applyEvent(state: Garden, event: SseEvent): Garden {
  switch (event.type) {
    case 'agent.created':
    case 'agent.updated':
    case 'agent.status': {
      const agent = event.data;
      const chats = updateSummary(state, agent.id, () => ({ agent }), agent);
      const chat = state.chat?.agent.id === agent.id ? { ...state.chat, agent } : state.chat;
      const skills = event.type === 'agent.status' ? state.skills : updateEquippedAgents(state.skills, agent);
      return { ...state, agents: upsert(state.agents, agent), chats, chat, skills };
    }
    case 'turn.created': {
      const turn = event.data;
      const active = state.chat;
      const chat = active?.agent.id === turn.agentId && !active.turns.some(item => item.id === turn.id)
        ? { ...active, turns: [...active.turns, turn] } : active;
      const chats = updateSummary(state, turn.agentId, ({ lastTurn }) => ({
        lastTurn: lastTurn && Date.parse(lastTurn.createdAt) > Date.parse(turn.createdAt) ? lastTurn : turn,
      }));
      return { ...state, chats, chat };
    }
    case 'chat.unread': {
      const { agentId, runId, unread } = event.data;
      const chats = updateSummary(state, agentId, item => {
        // A delayed read response must not clear a newer reply in this chat.
        if (!unread && item.unreadRunId !== runId) return {};
        return { unreadRunId: unread ? runId : undefined };
      });
      return { ...state, chats };
    }
    case 'autonomous.status':
      return { ...state, autonomousByAgent: { ...state.autonomousByAgent, [event.data.agentId]: event.data } };
    case 'settings.updated':
      return { ...state, settings: event.data };
    case 'attention.count':
      // A bulk read only sends a count. The notification badge has its own authoritative event.
      return event.data.count ? state : { ...state,
        posts: state.posts.map(p => p.needsAttention ? { ...p, needsAttention: false } : p) };
    case 'post.created':
    case 'post.updated':
      return updatePost(state, event.data, event.type === 'post.created');
    case 'lists.updated':
      return { ...state, lists: event.data };
    case 'skills.updated':
      return { ...state, skills: event.data };
    case 'todos.updated':
      return { ...state, todos: event.data };
    case 'notifications.updated': {
      const { seenIds, unreadCount, pendingApprovalCount } = event.data;
      // An HTTP echo can arrive after its SSE confirmation and a newer badge count.
      if (seenIds?.length && seenIds.every(id => state.seenNotificationIds?.has(id))) return state;
      return { ...state, unreadCount, pendingApprovalCount, ...(seenIds?.length && clearSeen(state, seenIds)) };
    }
    case 'bookmark.updated': {
      const { targetId, targetType, bookmarked: isBookmarked } = event.data;
      function mark<T extends { id: string; isBookmarked: boolean }>(item: T) {
        return item.id === targetId && item.isBookmarked !== isBookmarked ? { ...item, isBookmarked } : item;
      }
      if (targetType === 'turn') {
        const chat = state.chat && { ...state.chat, turns: state.chat.turns.map(mark) };
        const chats = state.chats.map(item => item.lastTurn?.id === targetId
          ? { ...item, lastTurn: mark(item.lastTurn) } : item);
        return { ...state, chat, chats };
      }
      if (targetType === 'post') return { ...state, posts: state.posts.map(mark) };
      return { ...state, posts: state.posts.map(post => post.comments.some(c => c.id === targetId)
        ? { ...post, comments: post.comments.map(mark) } : post) };
    }
    case 'comment.updated': {
      // This event is a visibility edit. A delayed HTTP echo must not replace newer approvals or bookmarks.
      const { id, postId, isHidden } = event.data;
      return { ...state, posts: state.posts.map(post => post.id === postId
        ? { ...post, comments: post.comments.map(item => item.id === id ? { ...item, isHidden } : item) } : post) };
    }
    case 'comment.created': {
      const comment = event.data;
      return { ...state, posts: state.posts.map(p => p.id !== comment.postId || p.comments.some(c => c.id === comment.id)
        ? p : { ...p, comments: [...p.comments, comment] }) };
    }
    case 'approval.created':
    case 'approval.updated': {
      const approval = event.data;
      if (approval.postId === null) {
        const chat = state.chat?.agent.id === approval.agentId
          ? { ...state.chat, approvals: upsert(state.chat.approvals, approval) } : state.chat;
        const chats = updateSummary(state, approval.agentId, item => ({
          // Each paused DM run has exactly one pending card. Replacing its contribution
          // also handles a replayed snapshot or a late HTTP echo after switching chats.
          pendingApprovals: chat?.agent.id === approval.agentId
            ? chat.approvals.filter(card => card.status === 'pending').length
            : item.activeRuns.filter(run => run.id !== approval.runId && run.status === 'awaiting_approval').length
              + Number(approval.status === 'pending'),
        }));
        return { ...state, chat, chats };
      }
      return { ...state, posts: state.posts.map(p => {
        if (p.id !== approval.postId) return p;
        if (!approval.commentId) return { ...p, approvalRequests: upsert(p.approvalRequests, approval) };
        return { ...p, comments: p.comments.map(c => c.id === approval.commentId
          ? { ...c, approvalRequests: upsert(c.approvalRequests, approval) } : c) };
      }) };
    }
    case 'run.status': {
      const run = event.data;
      const work = updateWork(state.work, run, state.runs[run.id]?.currentStep);
      const runs = { ...state.runs };
      const runLogs = { ...state.runLogs };
      if (isLiveRun(run)) {
        runs[run.id] = run;
        // Step changes may carry a slightly older logTail while the server buffers writes.
        runLogs[run.id] ??= run.logTail;
      } else {
        delete runs[run.id];
        delete runLogs[run.id];
      }
      if (run.postId === null && (run.triggerType === 'direct_message' || run.triggerType === 'approval_followup')) {
        const chats = updateSummary(state, run.agentId, item => ({ activeRuns: updateChatRuns(item.activeRuns, run) }));
        const chat = state.chat?.agent.id === run.agentId
          ? { ...state.chat, activeRuns: updateChatRuns(state.chat.activeRuns, run) } : state.chat;
        return { ...state, runs, runLogs, work, chat, chats };
      }
      return { ...state, runs, runLogs, work };
    }
    case 'run.log': {
      const { runId, chunk, agentId } = event.data;
      const tail = ((state.runLogs[runId] ?? '') + chunk).slice(-32768);
      let chat = state.chat;
      if (chat?.agent.id === agentId && chat.activeRuns.some(run => run.id === runId)) {
        chat = { ...chat, activeRuns: chat.activeRuns.map(run => run.id === runId
          ? { ...run, logTail: (run.logTail + chunk).slice(-32768) } : run) };
      }
      return { ...state, chat, runLogs: { ...state.runLogs, [runId]: tail } };
    }
  }
}
