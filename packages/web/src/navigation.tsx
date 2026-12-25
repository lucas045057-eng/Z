import { useLayoutEffect, useSyncExternalStore, type ComponentProps } from 'react';
import { normalizeHashtag, type FeedTab } from '@z/shared';

function subscribe(listener: () => void) {
  window.addEventListener('popstate', listener);
  window.addEventListener('hashchange', listener);
  return () => {
    window.removeEventListener('popstate', listener);
    window.removeEventListener('hashchange', listener);
  };
}
export function usePath() {
  return useSyncExternalStore(subscribe, () => location.pathname);
}

export function chatRoute(path: string) {
  const match = /^\/chat(?:\/([\w-]+))?\/?$/.exec(path);
  return match ? { agentId: match[1] } : undefined;
}

export function chatHref(agentId?: string) {
  return agentId ? '/chat/' + encodeURIComponent(agentId) : '/chat';
}

export function postHref(postId: string, commentId?: string | null) {
  return '/posts/' + encodeURIComponent(postId) + (commentId ? '#comment-' + encodeURIComponent(commentId) : '');
}

export function replaceRoute(href: string) {
  history.replaceState(history.state, '', href);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function useRoute() {
  const path = usePath();
  const search = useSyncExternalStore(subscribe, () => location.search);
  const params = new URLSearchParams(search);
  const tab = path === '/' ? params.get('tab') : null;
  const redirect = tab === 'attention' ? '/notifications' : tab === 'work' || tab === 'info' ? '/' : undefined;
  useLayoutEffect(() => {
    if (redirect) replaceRoute(redirect);
  }, [redirect, search]);

  const listId = path === '/' && !redirect ? params.get('list') || undefined : undefined;
  return { path: redirect ?? path, listId, tab: !listId && tab === 'agents' ? 'agents' as const : 'all' as const };
}

export function tagRoute(path: string) {
  const segment = /^\/tags\/([^/]+)\/?$/.exec(path)?.[1];
  if (!segment) return;
  try { return normalizeHashtag(decodeURIComponent(segment)) ?? undefined; }
  catch { return undefined; }
}

function profileTab() {
  const tab = new URLSearchParams(location.search).get('tab');
  return tab === 'memo' || tab === 'replies' || tab === 'media' || tab === 'agents' ? tab : 'posts';
}

export function useProfileTab() {
  return useSyncExternalStore(subscribe, profileTab);
}

export function profileHref(tab: ReturnType<typeof profileTab>) {
  return tab === 'posts' ? '/me' : '/me?tab=' + tab;
}

export function feedHref(tab: FeedTab) {
  return tab === 'all' ? '/' : '/?tab=' + tab;
}

export function returnToFeed() {
  const from = history.state?.from;
  return typeof from === 'string' && /^\/(?!\/)/.test(from) ? from : '/';
}

export function navigate(href: string, { scroll = true } = {}) {
  const source = location.pathname + location.search;
  if (source + location.hash !== href) {
    if (href.startsWith(source + '#')) history.replaceState(history.state, '', href);
    else history.pushState({ from: source + location.hash }, '', href);
  }
  window.dispatchEvent(new PopStateEvent('popstate'));
  if (scroll && !location.hash) window.scrollTo?.(0, 0);
}

export function Link({ href, back, onClick, ...props }: ComponentProps<'a'> & { href: string; back?: boolean }) {
  return <a {...props} href={href} onClick={event => {
    onClick?.(event);
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey ||
        event.altKey || props.target || !/^\/(?!\/)/.test(href)) return;
    event.preventDefault();
    if (back && history.state?.from === href) history.back();
    else navigate(href);
  }} />;
}
