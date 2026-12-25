import { useEffect, useState } from 'react';
import { SseEventSchema, type SseEvent } from '@z/shared';

export function useEventStream(receive: (event: SseEvent) => void, resync: () => void) {
  const [offline, setOffline] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let source: EventSource;
    let timer: ReturnType<typeof setTimeout>;
    let attempt = 0;
    // Subscribe before taking the first snapshot. Still allow HTTP use if SSE stalls.
    const fallback = setTimeout(() => {
      attempt = 1;
      setOffline(true);
      setReady(true);
    }, 1500);
    function message(frame: MessageEvent<string>) {
      let raw: unknown;
      try { raw = JSON.parse(frame.data); } catch { return; }
      const parsed = SseEventSchema.safeParse(raw);
      if (parsed.success && parsed.data.type === frame.type) receive(parsed.data);
    }
    function connect() {
      source = new EventSource('/api/events');
      for (const schema of SseEventSchema.options) {
        source.addEventListener(schema.shape.type.value, message as EventListener);
      }
      source.onopen = () => {
        clearTimeout(fallback);
        setReady(true);
        if (attempt) resync();
        attempt = 0;
        setOffline(false);
      };
      source.onerror = () => {
        source.close();
        clearTimeout(fallback);
        setReady(true);
        setOffline(true);
        // EventSource doesn't expose a 401. A PIN reset closes every existing stream.
        window.dispatchEvent(new Event('z:reauth'));
        timer = setTimeout(connect, Math.min(30000, 1000 * 2 ** attempt++));
      };
    }
    connect();
    return () => {
      clearTimeout(timer);
      clearTimeout(fallback);
      source.onerror = source.onopen = null;
      source.close();
    };
  }, [receive, resync]);
  return { ready, offline };
}
