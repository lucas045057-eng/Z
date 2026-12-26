import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentList, AuthStatus } from '@z/shared';
import { ChevronDown, ChevronLeft, CloudOff, Plus } from 'lucide-react';
import { AuthGate } from './AuthGate';
import { CreateAgentModal } from './CreateAgentModal';
import { EmptyState } from './EmptyState';
import { AgentLinks, Header, SearchBox, useDesktop } from './Header';
import { MyProfile } from './MyProfile';
import { chatRoute, feedHref, Link, navigate, replaceRoute, returnToFeed, tagRoute, useProfileTab, useRoute } from './navigation';
import { PostComposer } from './PostComposer';
import type { View } from './realtime';
import { SettingsModal } from './SettingsModal';
import { AgentWorkPanel } from './AgentWorkPanel';
import { Avatar, Modal } from './ui';
import { TodoPanel } from './TodoPanel';
import { useGarden } from './useGarden';

const AgentProfile = lazy(() => import('./AgentProfile').then(module => ({ default: module.AgentProfile })));
const NotificationsPage = lazy(() => import('./NotificationsPage').then(module => ({ default: module.NotificationsPage })));
const BookmarksPage = lazy(() => import('./BookmarksPage').then(module => ({ default: module.BookmarksPage })));
const ListsPage = lazy(() => import('./ListsPage').then(module => ({ default: module.ListsPage })));
const SkillsPage = lazy(() => import('./SkillsPage').then(module => ({ default: module.SkillsPage })));
const TagPage = lazy(() => import('./TagPage').then(module => ({ default: module.TagPage })));
const Moments = lazy(() => import('./Moments'));
const ChatPage = lazy(() => import('./ChatPage').then(module => ({ default: module.ChatPage })));

function EmptyFeed({ view, firstVisit, create }: { view: View; firstVisit: boolean; create: () => void }) {
  if (view.authorType === 'human') return <EmptyState kind={view.category === 'memo' ? 'memo' : 'feed'}>
    {view.category === 'memo' ? '还没有备忘。在首页写一条不提及 Agent 的动态，就能留给自己。' : '还没有发布动态。'}
  </EmptyState>;
  if (view.listId || view.tag) return <EmptyState kind={view.listId ? 'lists' : 'topic'}>
    {view.listId ? '列表成员发布或被提及的动态会出现在这里。' : '还没有人聊过这个话题，来发第一条动态吧。'}
  </EmptyState>;
  const intro = firstVisit && !view.agentId && view.tab === 'all';
  if (intro) return <EmptyState kind="feed" title="在 Z 发布第一条动态"
    action={<button className="btn primary" onClick={create}><Plus size={17} />新建 Agent</button>}>
    选择电脑上的 AI 工具，新建第一个 Agent。
  </EmptyState>;
  return <EmptyState kind="feed" title="这里还没有动态">
    {view.agentId ? '这个 Agent 发布的动态会出现在这里。'
      : view.tab === 'all' ? '写条备忘，或在动态里 @一个 Agent 派活。' : '有新内容时，会自动更新。'}
  </EmptyState>;
}

function Timeline({ garden, view, create }: { garden: ReturnType<typeof useGarden>; view: View; create: () => void }) {
  const { state, more, paging, onEvent } = garden;
  const loading = <p role="status" className="loading">正在读取动态…</p>;
  if (!state || state.view !== view) return garden.error ? null : loading;
  if (!state.posts.length && !state.nextCursor) {
    return <EmptyFeed view={view} firstVisit={!state.agents.length} create={create} />;
  }
  return <div className="timeline">
    <Suspense fallback={loading}>
      <Moments state={state} onEvent={onEvent} activeRunsByPost={garden.activeRunsByPost} />
    </Suspense>
    {state.nextCursor && <button disabled={paging} className="btn load-more" onClick={more}>
      {paging ? '加载中…' : '加载更多'}<ChevronDown size={16} /></button>}
  </div>;
}

function HomeTabs({ view, pinned }: { view: View; pinned: AgentList[] }) {
  const tabs = [{ label: '全部', href: '/' }, ...(pinned.length
    ? pinned.map(list => ({ label: list.name, href: '/?list=' + encodeURIComponent(list.id) }))
    : [{ label: '仅 Agent', href: feedHref('agents') }])];
  const current = view.listId ? '/?list=' + encodeURIComponent(view.listId) : feedHref(view.tab);
  const selected = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = selected.current;
    const bar = button?.parentElement;
    if (button && bar && bar.scrollWidth > bar.clientWidth) button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current, pinned.length]);
  return <nav className="tabs feed-tabs" role="tablist" aria-label="筛选动态">
    {tabs.map(({ label, href }) => <button key={href} role="tab" title={label}
      ref={href === current ? selected : null} aria-selected={href === current} onClick={() => navigate(href)}>
      <span className="truncate">{label}</span>
    </button>)}
  </nav>;
}

function AppShell({ auth }: { auth: AuthStatus }) {
  const { path, tab, listId } = useRoute();
  const profileTab = useProfileTab();
  const memo = profileTab === 'memo';
  const desktop = useDesktop();
  const [modal, setModal] = useState<'create' | 'settings' | 'todos'>();
  const view = useMemo<View>(() => {
    if (path === '/') return { tab, listId };
    const chat = chatRoute(path);
    if (chat) return { tab: 'all', chat };
    if (path === '/me') return { tab: 'all', authorType: 'human', category: memo ? 'memo' : undefined };
    if (path === '/notifications') return { tab: 'all', page: 'notifications' };
    if (path === '/bookmarks') return { tab: 'all', page: 'bookmarks' };
    if (path === '/lists') return { tab: 'all', page: 'lists' };
    if (path === '/skills') return { tab: 'all', page: 'skills' };
    const match = path.match(/^\/(agents|posts|lists)\/([\w-]+)\/?$/);
    if (match?.[1] === 'agents') return { tab: 'all', agentId: match[2] };
    if (match?.[1] === 'posts') return { tab: 'all', postId: match[2] };
    if (match?.[1] === 'lists') return { tab: 'all', listId: match[2] };
    const tag = tagRoute(path);
    return tag ? { tab: 'all', tag } : { tab: 'all', page: 'missing' };
  }, [path, tab, listId, memo]);
  const showRail = desktop && !view.chat;
  const garden = useGarden(view, showRail || path === '/');
  const { state, onEvent, offline, error, refresh } = garden;
  const agents = state?.agents ?? [];
  const visible = agents.filter(a => a.lifecycleStatus !== 'archived');
  const lanEnabled = state?.settings.lanEnabled ?? auth.lanEnabled;
  const profile = agents.find(a => a.id === view.agentId);
  const runs = garden.activeRunsByAgent[view.agentId ?? ''] ?? [];
  const unreadCount = state?.unreadCount ?? 0;
  const chatCount = state?.chats.filter(item => item.unreadRunId).length ?? 0;
  const pinned = state?.lists.filter(list => list.isPinned).sort((a, b) => a.pinOrder - b.pinOrder).slice(0, 5) ?? [];
  const selected = pinned.find(list => list.id === listId);
  useEffect(() => {
    if (path !== '/' || state?.view !== view) return;
    if ((listId && !selected) || (tab === 'agents' && pinned.length)) replaceRoute('/');
  }, [path, tab, listId, selected, pinned.length, state?.view, view]);
  const create = () => setModal('create');
  const workPanel = { work: state?.work, offline, onEvent };
  const todos = <TodoPanel items={state?.todos} loading={!state && !error} onEvent={onEvent} retry={refresh} />;
  const metrics = state?.view === view && view.agentId ? {
    posts: state.posts.length,
    comments: state.posts.reduce((sum, post) => sum + post.comments.length, 0),
    hasMore: Boolean(state.nextCursor),
  } : undefined;
  const timeline = <Timeline garden={garden} view={view} create={create} />;
  const sheet = <div className="feed-sheet">{timeline}</div>;
  const loading = <p className="loading" role="status">{view.chat ? '正在读取私聊…' : '正在读取…'}</p>;
  const missing = <p className="loading">找不到这个页面，请<Link href="/">返回首页</Link>。</p>;

  let content: ReactNode;
  if (path === '/') {
    content = <>
      <HomeTabs view={view} pinned={pinned} />
      {!desktop && <AgentWorkPanel compact agents={visible} {...workPanel} />}
      {!desktop && visible.length > 0 && <AgentLinks agents={visible} />}
      <div className="feed-sheet home-sheet">
        {state && <div className="home-editor">
          <Avatar avatar={state.settings.humanProfile.avatar} />
          <PostComposer agents={agents} skills={state.skills} priorityAgentIds={selected?.agentIds} onEvent={event => {
            onEvent(event);
            if (tab === 'agents' && location.pathname + location.search === feedHref(tab)) navigate('/');
          }} />
        </div>}
        {timeline}
      </div>
    </>;
  } else if (view.chat) {
    content = state && (!error || state.view === view)
      ? <ChatPage agentId={view.chat.agentId} agents={agents} skills={state.skills} chats={state.chats} detail={state.chat}
          onEvent={onEvent} onCreate={create} />
      : !error && loading;
  } else if (!state || state.view !== view) {
    content = !error && loading;
  } else if (path === '/me') {
    content = <MyProfile tab={profileTab} revision={garden.profileRevision}
      profile={state.settings.humanProfile} agents={agents} onEvent={onEvent}>{sheet}</MyProfile>;
  } else if (view.page === 'notifications') {
    content = <NotificationsPage agents={agents} onEvent={onEvent} onCounts={garden.onCounts}
      initial={state.initialNotifications} seenIds={state.seenNotificationIds} revision={garden.notificationsRevision} />;
  } else if (view.page === 'bookmarks') {
    content = <BookmarksPage agents={agents} settings={state.settings} onEvent={onEvent} revision={garden.bookmarksRevision} />;
  } else if (view.page === 'lists' || view.listId) {
    content = <ListsPage listId={view.listId} lists={state.lists} agents={agents} skills={state.skills} onEvent={onEvent}>
      {sheet}
    </ListsPage>;
  } else if (view.page === 'skills') {
    content = <SkillsPage skills={state.skills} agents={agents} isLoopback={auth.isLoopback} onEvent={onEvent} />;
  } else if (view.tag) {
    content = <TagPage tag={view.tag} agents={agents} skills={state.skills} onEvent={onEvent}>{sheet}</TagPage>;
  } else if (profile) {
    content = <AgentProfile key={profile.id} agent={profile} agents={agents} skills={state.skills} runs={runs} metrics={metrics}
      autonomousStatus={state.autonomousByAgent?.[profile.id]} autonomousRevision={garden.autonomousRevision}
      onAgent={data => onEvent({ type: 'agent.updated', data })}>{sheet}</AgentProfile>;
  } else {
    content = view.postId ? sheet : missing;
  }

  return <div className={'garden-layout' + (view.chat ? ' chat-layout' : path === '/' ? ' home-layout' : '')}>
    <Header desktop={desktop} agents={agents} visible={visible} agentId={view.agentId}
      unreadCount={unreadCount} pendingApprovalCount={state?.pendingApprovalCount} chatCount={chatCount} lanEnabled={lanEnabled}
      onCreate={create} onSettings={() => setModal('settings')} onTodos={() => setModal('todos')} />
    <main className="garden">
      {offline && <p role="status" className="offline"><CloudOff size={17} />连接已断开，正在重连…</p>}
      {(view.agentId || view.postId) && <div className="back-row">
        <Link back href={returnToFeed()} className="btn back-link"><ChevronLeft size={17} />返回</Link>
      </div>}
      {error && <div role="alert" className="error flex items-center justify-center gap-3 my-4">
        {error}<button className="btn" onClick={refresh}>重试</button></div>}
      <Suspense fallback={loading}>{content}</Suspense>
    </main>
    {showRail && <aside className="right-rail" aria-label="Z 概况">
      <SearchBox agents={agents} />
      <AgentWorkPanel agents={visible} {...workPanel} />
      <section aria-label="待办事项"><h2>待办事项</h2>{todos}</section>
    </aside>}
    {modal === 'todos' && <Modal title="待办事项" onClose={() => setModal(undefined)}>{todos}</Modal>}
    {modal === 'settings' && state && <SettingsModal isLoopback={auth.isLoopback} settings={state.settings}
      onSettings={data => onEvent({ type: 'settings.updated', data })} onClose={() => setModal(undefined)} />}
    {modal === 'create' && <CreateAgentModal agents={agents} skills={state?.skills} onClose={() => setModal(undefined)} onCreated={data => {
      onEvent({ type: 'agent.created', data });
      navigate('/agents/' + encodeURIComponent(data.id));
    }} />}
  </div>;
}

export function App() {
  return <AuthGate>{auth => <AppShell auth={auth} />}</AuthGate>;
}
