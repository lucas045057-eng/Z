import { useEffect, useEffectEvent, useState } from 'react';
import type { SseEvent } from '@z/shared';
import { post } from './api';

// A viewport intersection behind the sticky header or mobile navigation isn't visible.
function viewportInsets(node: Element) {
  const layout = node.closest('.garden-layout');
  const header = layout?.querySelector('.topbar');
  const tabs = layout?.querySelector('.feed-tabs, .me-tabs, .back-row');
  const nav = layout?.querySelector(':scope > .main-nav');
  const top = (header?.clientHeight ?? 0) + (tabs?.clientHeight ?? 0);
  const bottom = nav && getComputedStyle(nav).position === 'fixed' ? nav.clientHeight : 0;
  return { top, bottom };
}

/** Observe the actual row or message, including clipping by a scrollable chat pane. */
export function useSeen<T extends Element = HTMLElement>(key: string | undefined, onSeen: () => void | Promise<unknown>) {
  const [node, setNode] = useState<T | null>(null);
  const confirm = useEffectEvent(onSeen);
  useEffect(() => {
    if (!node || !key) return;
    let visible = false;
    let stopped = false;
    let sending = false;
    let delay = 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function check() {
      if (!visible || stopped || sending || document.hidden || document.visibilityState !== 'visible') return;
      const modal = document.querySelector('dialog[open]');
      if (modal && !modal.contains(node)) return;
      clearTimeout(timer);
      sending = true;
      try {
        await confirm();
        stopped = true;
      } catch {
        if (!stopped) {
          timer = setTimeout(check, delay);
          delay = Math.min(delay * 2, 30000);
        }
      } finally {
        sending = false;
      }
    }
    let observer: IntersectionObserver | undefined;
    function measure() {
      const rect = node!.getBoundingClientRect();
      const { top, bottom } = viewportInsets(node!);
      visible = rect.bottom >= top && rect.top < window.innerHeight - bottom && rect.right >= 0 && rect.left < window.innerWidth;
      void check();
    }
    function observe() {
      if (!node || stopped) return;
      if (typeof IntersectionObserver === 'undefined') return measure();
      observer?.disconnect();
      visible = false;
      const { top, bottom } = viewportInsets(node);
      observer = new IntersectionObserver(entries => {
        const entry = entries.at(-1);
        visible = !!entry?.isIntersecting && entry.intersectionRatio > 0;
        void check();
      }, { threshold: 0.00001, rootMargin: '-' + top + 'px 0px -' + bottom + 'px 0px' });
      observer.observe(node);
    }
    observe();
    if (!observer) window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', observe);
    document.addEventListener('visibilitychange', check);
    document.addEventListener('close', check, true);
    window.addEventListener('online', check);
    return () => {
      stopped = true;
      clearTimeout(timer);
      observer?.disconnect();
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', observe);
      document.removeEventListener('visibilitychange', check);
      document.removeEventListener('close', check, true);
      window.removeEventListener('online', check);
    };
  }, [node, key]);
  return key ? setNode : null;
}

type Notify = (event: SseEvent) => void;
type Receipt = Extract<SseEvent, { type: 'notifications.updated' }>['data'];
const batches = new WeakMap<Notify, { ids: Set<string>; done: Promise<void> }>();

// Coalesce simultaneous intersections, keeping the exact IDs even if a newer reply arrives.
function seen(key: string, notify: Notify) {
  let batch = batches.get(notify);
  if (!batch || batch.ids.size >= 100) {
    const ids = new Set<string>();
    const done = new Promise<void>(resolve => setTimeout(resolve, 20)).then(async () => {
      if (batches.get(notify)?.ids === ids) batches.delete(notify);
      const data = await post<Receipt>('/api/notifications/seen', { ids: [...ids] });
      notify({ type: 'notifications.updated', data });
    });
    batch = { ids, done };
    batches.set(notify, batch);
  }
  batch.ids.add(key);
  return batch.done;
}

export function useSeenNotification<T extends Element = HTMLElement>(key: string | undefined, onEvent: Notify) {
  return useSeen<T>(key, () => key ? seen(key, onEvent) : undefined);
}
