import { useMemo, useSyncExternalStore } from 'react';
import { AttachmentSchema } from '@z/shared';
import type { ComposerUploads } from './composerFields';

interface Draft extends ComposerUploads {
  body: string;
  sending: boolean;
  error: string;
  revision: number;
}

const previewFiles = AttachmentSchema.pick({ id: true, originalName: true, mimeType: true, isImage: true }).array();
const prefix = 'z:chat-draft:';
const lifetime = 7 * 24 * 60 * 60 * 1000;

// Sweep all conversations, including ones that are no longer in the chat list.
export function pruneChatDrafts() {
  try {
    const now = Date.now();
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      let saved;
      try { saved = JSON.parse(raw); } catch { continue; }
      if (typeof saved?.body !== 'string' || localStorage.getItem(key) !== raw) continue;
      if (!Number.isFinite(saved.updatedAt)) {
        // Give existing drafts a full grace period on upgrade.
        localStorage.setItem(key, JSON.stringify({ ...saved, updatedAt: now }));
      } else if (now - saved.updatedAt >= lifetime) {
        localStorage.removeItem(key);
      }
    }
  } catch { /* Storage may be disabled in this browser. */ }
}

function restore(raw: string | null) {
  if (raw) {
    try {
      const saved = JSON.parse(raw);
      const files = previewFiles.safeParse(saved.files);
      if (typeof saved.body === 'string') return {
        body: saved.body,
        files: files.success ? files.data.map(file => ({ ...file, url: '/api/uploads/' + encodeURIComponent(file.id) })) : [],
      };
    } catch {}
  }
  return { body: '', files: [] };
}

const active = new Map<string, ReturnType<typeof createDraft>>();

function createDraft(key: string) {
  const listeners = new Set<() => void>();
  let state: Draft = { body: '', files: [], uploading: 0, sending: false, error: '', revision: 0 };
  let raw: string | null = null;
  let memoryOnly = false;

  function snapshot() {
    if (!memoryOnly) {
      try {
        const value = localStorage.getItem(key);
        if (value !== raw) {
          raw = value;
          state = { ...state, ...restore(raw), revision: state.revision + 1 };
        }
      } catch { memoryOnly = true; }
    }
    return state;
  }

  function release() {
    if (!listeners.size && !state.sending && !state.uploading && !memoryOnly) active.delete(key);
  }

  function subscribe(listener: () => void) {
    active.set(key, store);
    listeners.add(listener);
    window.addEventListener('storage', listener);
    window.addEventListener('pageshow', listener);
    return () => {
      window.removeEventListener('storage', listener);
      window.removeEventListener('pageshow', listener);
      listeners.delete(listener);
      release();
    };
  }

  function update(edit: Partial<Draft> | ((current: Draft) => Partial<Draft>)) {
    const current = snapshot();
    state = { ...current, ...(typeof edit === 'function' ? edit(current) : edit) };
    if (state.body !== current.body || state.files !== current.files) {
      state.revision++;
      const files = state.files.map(({ id, originalName, mimeType, isImage }) => ({ id, originalName, mimeType, isImage }));
      raw = state.body || files.length ? JSON.stringify({ body: state.body, files, updatedAt: Date.now() }) : null;
      try {
        if (raw === null) localStorage.removeItem(key);
        else localStorage.setItem(key, raw);
        memoryOnly = false;
      } catch { memoryOnly = true; }
    }
    listeners.forEach(listener => listener());
    release();
  }

  const store = { subscribe, snapshot, update };
  return store;
}

export function useChatDraft(agentId: string) {
  const key = prefix + agentId;
  const store = useMemo(() => active.get(key) ?? createDraft(key), [key]);
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  return { state, update: store.update };
}
