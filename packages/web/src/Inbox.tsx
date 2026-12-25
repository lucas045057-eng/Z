import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown } from 'lucide-react';
import type { Agent, HumanProfile, SseEvent } from '@z/shared';
import { api, errorText } from './api';
import { Markdown } from './Markdown';
import { Link } from './navigation';
import { Avatar, Timestamp } from './ui';
import './moment.css';
import './inbox.css';

export interface InboxProps {
  revision: number;
  agents: Agent[];
  onEvent: (event: SseEvent) => void;
}

// Keep rows mounted during background refreshes so approval notes and focus survive.
export function useInbox<T>(path: string, revision: number, initial?: T, onLoad?: (value: T) => void) {
  const first = useRef(initial === undefined ? null : { path, revision });
  const [result, setResult] = useState({ path, data: initial });
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const loaded = useEffectEvent((data: T) => onLoad?.(data));

  useEffect(() => {
    if (first.current?.path === path && first.current.revision === revision && !attempt) return;
    first.current = null;
    const controller = new AbortController();
    setError('');
    setResult(current => current.path === path ? current : { path, data: undefined });
    api<T>(path, { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return;
      setResult({ path, data });
      loaded(data);
    }).catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [path, revision, attempt]);

  function update(change: (current: T) => T) {
    setResult(current => current.data === undefined ? current : { ...current, data: change(current.data) });
  }
  return { data: result.path === path ? result.data : undefined, update, error, retry: () => setAttempt(n => n + 1) };
}

export function InboxTabs<K extends string>({ title, tabs, value, onChange, children }: {
  title: string; tabs: readonly (readonly [K, string])[]; value: K; onChange: (key: K) => void; children?: ReactNode;
}) {
  return <>
    <header className="inbox-heading"><h1>{title}</h1>{children}</header>
    <div role="tablist" aria-label={'筛选' + title} className="tabs inbox-tabs">
      {tabs.map(([key, label], i) => <button key={key} role="tab" aria-selected={key === value}
        tabIndex={key === value ? 0 : -1} onClick={() => onChange(key)} onKeyDown={event => {
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
            : event.key === 'ArrowRight' ? (i + 1) % tabs.length
            : event.key === 'ArrowLeft' ? (i + tabs.length - 1) % tabs.length : undefined;
          if (next === undefined) return;
          event.preventDefault();
          event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
          onChange(tabs[next]![0]);
        }}>{label}</button>)}
    </div>
  </>;
}

// Both list APIs return the whole selection. Only mount the visible batch of Markdown and approval cards.
const batch = 20;
export function InboxPanel<T>({ label, items, empty, error, retry, children }: {
  label: string; items?: T[]; empty: ReactNode; error: string; retry: () => void; children: (item: T) => ReactNode;
}) {
  const [limit, setLimit] = useState(batch);
  return <section role="tabpanel" aria-label={label} className="feed-sheet timeline">
    {error && <div className="inbox-error error" role="alert">{error}<button className="btn" onClick={retry}>重试</button></div>}
    {!items ? !error && <p className="loading" role="status">正在读取…</p>
      : !items.length ? empty
      : items.slice(0, limit).map(children)}
    {items && items.length > limit && <button className="btn load-more" onClick={() => setLimit(n => n + batch)}>
      加载更多<ChevronDown size={16} />
    </button>}
  </section>;
}

export function InboxPreview({ body, agents, attachment }: { body: string; agents: Agent[]; attachment?: string }) {
  // Limit parsing as well as display, without splitting surrogate pairs in emoji.
  const excerpt = body.match(/^.{0,280}/su)![0];
  return <div className="inbox-preview">
    {body.trim() ? <Markdown body={excerpt.length < body.length ? excerpt + '…' : excerpt} agents={agents} />
      : attachment || '［附件］'}
  </div>;
}

export function InboxRow({ agents, author: snapshot, createdAt, tag, unread, href, children, action }: {
  agents: Agent[]; author: HumanProfile | Agent | null; createdAt: string; tag: string; unread?: ReactNode;
  href: string; children: ReactNode; action?: ReactNode;
}) {
  const author = snapshot && 'id' in snapshot ? agents.find(agent => agent.id === snapshot.id) ?? snapshot : snapshot;
  const source = href.startsWith('/chat/') ? '查看私聊' : href.startsWith('/agents/') ? '查看主页'
    : href.includes('#comment-') ? '查看评论' : '查看动态';
  return <article className="inbox-row">
    <header>
      <Avatar avatar={author?.avatar ?? '🌱'} />
      <div>
        <div className="inbox-byline">
          <strong className="truncate">{author?.displayName ?? 'Agent'}</strong>
          <span className="inbox-tag">{tag}</span>
          {unread}
        </div>
        <Timestamp iso={createdAt} />
      </div>
    </header>
    {children}
    <footer>
      <Link href={href}>{source}<ArrowUpRight size={15} /></Link>
      {action}
    </footer>
  </article>;
}
