import { act } from '@testing-library/react';
import { vi } from 'vitest';

/** A row is outside the viewport until explicitly shown. */
export function mockVisibility() {
  const observers = new Map<Element, Set<IntersectionObserverCallback>>();
  class Observer {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(node: Element) {
      if (!observers.has(node)) observers.set(node, new Set());
      observers.get(node)!.add(this.callback);
    }
    unobserve(node: Element) { observers.get(node)?.delete(this.callback); }
    disconnect() { observers.forEach(set => set.delete(this.callback)); }
  }
  vi.stubGlobal('IntersectionObserver', Observer);
  return (target: Element, visible = true) => act(() => {
    const entries = [{ target, isIntersecting: visible, intersectionRatio: visible ? 1 : 0 }] as IntersectionObserverEntry[];
    observers.get(target)?.forEach(callback => callback(entries, {} as IntersectionObserver));
  });
}
