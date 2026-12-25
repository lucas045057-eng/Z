import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Agent, SearchResult } from '@z/shared';
import { Bell, Bookmark, FileText, House, List, ListChecks, MessageCircle, Plus, Search, Settings, Sparkles, User, X } from 'lucide-react';
import { agentNameMatcher } from './agentNames';
import { api, errorText } from './api';
import { chatRoute, Link, postHref, usePath } from './navigation';
import { Avatar, Brand, LiveAvatar, statusNames } from './ui';

const desktop = window.matchMedia?.('(min-width: 1120px)');
function subscribe(listener: () => void) {
  desktop?.addEventListener('change', listener);
  return () => desktop?.removeEventListener('change', listener);
}
export function useDesktop() {
  return useSyncExternalStore(subscribe, () => desktop?.matches ?? true);
}

export function SearchBox({ agents }: { agents: Agent[] }) {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [mobile, setMobile] = useState(false);
  const [results, setResults] = useState<SearchResult[]>();
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (mobile) input.current?.focus();
  }, [mobile]);

  const query = text.trim();
  const matches = agents.filter(agentNameMatcher(query));

  useEffect(() => {
    if (!query || !open) return;
    const controller = new AbortController();
    setError('');
    setResults(undefined);
    const timer = setTimeout(() => {
      api<SearchResult[]>('/api/search?q=' + encodeURIComponent(query), { signal: controller.signal })
        .then(data => { if (!controller.signal.aborted) setResults(data); })
        .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, open]);

  function close() {
    setOpen(false);
    setMobile(false);
    setText('');
    input.current?.blur();
  }

  return <div className={'search' + (mobile ? ' mobile-open' : '')}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) { setOpen(false); setMobile(false); } }}
    onKeyDown={e => {
      if (e.key === 'Escape') close();
      if (e.key === 'Enter' && e.target === input.current && !e.nativeEvent.isComposing) {
        e.currentTarget.querySelector('a')?.click();
      }
    }}>
    <button className="icon-btn open-search" aria-label="搜索" onClick={() => {
      setMobile(true);
    }}><Search size={20} /></button>
    <div className="search-input">
      <Search size={17} aria-hidden="true" />
      <input type="search" placeholder="搜索动态、评论、Agent 或文件…" aria-label="搜索动态、评论、Agent 或文件"
        ref={input} value={text} onFocus={() => setOpen(true)}
        onChange={e => { setOpen(true); setText(e.target.value); }} />
      {(mobile || text) && <button className="icon-btn" onClick={close} aria-label="关闭搜索"><X size={17} /></button>}
    </div>
    {open && query && <section className="search-results" aria-label="搜索结果">
      {matches.map(a => <Link key={a.id} href={'/agents/' + encodeURIComponent(a.id)} onClick={close}>
        <Avatar avatar={a.avatar} size={32} /><strong>{a.displayName}</strong><span className="muted">@{a.handle}</span>
      </Link>)}
      {results?.map(result => {
        const comment = result.entityType === 'comment';
        const href = postHref(result.postId, comment ? result.entityId : undefined);
        return <Link key={result.entityId} href={href} onClick={close}>
          {comment ? <MessageCircle size={17} /> : <FileText size={17} />}
          <span><small>{[result.agentName, comment ? '评论' : '动态'].filter(Boolean).join(' · ')}</small>
            <span>{result.body || result.evidenceNames || '查看附件'}</span></span>
        </Link>;
      })}
      {error ? <p className="error">{error}</p> : !results ? <p>搜索中…</p>
        : !results.length && !matches.length && <p>没有找到相关内容</p>}
    </section>}
  </div>;
}

const destinations = [
  ['/', '首页', House],
  ['/notifications', '通知', Bell],
  ['/chat', '私聊', MessageCircle],
  ['/bookmarks', '书签', Bookmark],
  ['/lists', '列表', List],
  ['/skills', '技能包', Sparkles],
  ['/me', '我的', User],
] as const;

function Badge({ count }: { count: number }) {
  return count > 0 ? <span className="count" title={String(count)}>{count > 99 ? '99+' : count}</span> : null;
}

export function AgentLinks({ agents, selected }: { agents: Agent[]; selected?: string }) {
  return <nav className="agents" aria-label="我的 Agent">
    {agents.map(a => <Link key={a.id} href={'/agents/' + encodeURIComponent(a.id)}
      aria-current={selected === a.id ? 'page' : undefined}
      title={a.displayName + ' · ' + statusNames[a.runtimeStatus]}>
      <LiveAvatar avatar={a.avatar} size={24} status={a.runtimeStatus} />
      <span className="truncate">{a.displayName}</span>
    </Link>)}
  </nav>;
}

interface HeaderProps {
  desktop: boolean;
  agents: Agent[];
  visible: Agent[];
  agentId?: string;
  unreadCount: number;
  pendingApprovalCount?: number;
  chatCount: number;
  lanEnabled: boolean;
  onCreate: () => void;
  onSettings: () => void;
  onTodos?: () => void;
}

export function Header({ desktop, agents, visible, agentId, unreadCount, pendingApprovalCount, chatCount, lanEnabled, onCreate, onSettings, onTodos }: HeaderProps) {
  const path = usePath();
  const compact = desktop && !!chatRoute(path);
  const navigation = <nav className="main-nav" aria-label="主导航">
    {destinations.map(([href, label, Icon]) => <Link key={href} href={href}
      title={href === '/notifications' && pendingApprovalCount ? '还有 ' + pendingApprovalCount + ' 条待审批' : compact ? label : undefined}
      aria-current={path === href || path.startsWith(href + '/') ? 'page' : undefined}>
      <Icon size={desktop ? 23 : 20} strokeWidth={1.8} />
      <span className="nav-label">{label}</span>
      {href === '/notifications' && <Badge count={unreadCount} />}
      {href === '/chat' && <Badge count={chatCount} />}
    </Link>)}
  </nav>;
  return <>
    <header className={desktop ? 'sidebar' : 'topbar'}>
      <Link href="/" className="home" aria-label="Z 首页"><Brand /></Link>
      {desktop ? navigation : <SearchBox agents={agents} />}
      {!desktop && onTodos && <button className="icon-btn" aria-label="待办事项" title="待办事项" onClick={onTodos}>
        <ListChecks size={20} />
      </button>}
      <button className="btn primary new-agent" aria-label="新建 Agent" title="新建 Agent" onClick={onCreate}>
        <Plus size={20} /><span className="nav-label">{desktop ? '新建 Agent' : '新建'}</span>
      </button>
      {desktop && !compact && <div className="shortcuts">
        <h2>我的 Agent</h2>
        {visible.length ? <AgentLinks agents={visible} selected={agentId} />
          : <p className="muted">还没有接入 Agent</p>}
      </div>}
      <button className={'settings-btn ' + (desktop ? 'settings-link' : 'icon-btn')} aria-label="设置"
        title={lanEnabled ? '设置 · 局域网已开启' : '设置'} onClick={onSettings}>
        <span><Settings size={desktop ? 23 : 19} strokeWidth={1.7} />{lanEnabled && <i />}</span>
        {desktop && <span className="nav-label">设置</span>}
      </button>
    </header>
    {!desktop && navigation}
  </>;
}
