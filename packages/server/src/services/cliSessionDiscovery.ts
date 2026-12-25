import { open, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface CliSession {
  id: string;
  title: string;
  updatedAt: string;
  cwd?: string;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const date = new Date(typeof value === 'number' && value < 1e11 ? value * 1000 : value);
  if (Number.isFinite(date.getTime())) return date.toISOString();
}

// Sessions can be hundreds of MB. Only sample the first prompt and the most
// recent records, skipping torn lines at the byte boundaries and invalid JSON.
async function sample(path: string, head: number, tail: number) {
  const file = await open(path, 'r');
  try {
    const { size, mtime } = await file.stat();
    const read = async (offset: number, count: number) => {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(count), 0, count, offset);
      return buffer.toString('utf8', 0, bytesRead);
    };
    const data = size <= head + tail
      ? await read(0, size)
      : (head ? await read(0, head) : '') + '\n' + await read(size - tail, tail);
    const rows: Record<string, unknown>[] = [];
    for (const line of data.split('\n')) {
      try {
        const row: unknown = JSON.parse(line);
        if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row as Record<string, unknown>);
      } catch {}
    }
    return { rows, mtime: mtime.toISOString() };
  } finally {
    await file.close();
  }
}

async function codex(home: string): Promise<CliSession[]> {
  const { rows, mtime } = await sample(join(home, '.codex', 'session_index.jsonl'), 0, 2 * 1024 * 1024);
  const sessions: CliSession[] = [];
  for (const row of rows) {
    const id = text(row.id);
    if (!id) continue;
    const title = text(row.thread_name) ?? text(row.title) ?? text(row.summary) ?? id;
    const updatedAt = timestamp(row.updated_at ?? row.updatedAt) ?? mtime;
    sessions.push({ id, title, updatedAt, cwd: text(row.cwd) });
  }
  return sessions;
}

async function claudeSession(id: string, path: string): Promise<CliSession | undefined> {
  const { rows, mtime } = await sample(path, 64 * 1024, 32 * 1024);
  if (!rows.length) return;
  let cwd: string | undefined;
  let updatedAt: string | undefined;
  let title: string | undefined;
  let snippet: string | undefined;
  for (const row of rows) {
    cwd ??= text(row.cwd);
    updatedAt = timestamp(row.timestamp) ?? updatedAt;
    title = text(row.customTitle) ?? text(row.title) ?? text(row.summary) ?? title;
    const message = row.message as { role?: unknown; content?: unknown } | undefined;
    if (snippet || (row.type !== 'user' && message?.role !== 'user') || row.isMeta) continue;
    const content = message?.content;
    snippet = text(content) ?? (Array.isArray(content)
      ? text(content.find(part => part?.type === 'text')?.text) : undefined);
  }
  return { id, cwd, title: (title ?? snippet ?? id).replace(/\s+/g, ' ').slice(0, 160), updatedAt: updatedAt ?? mtime };
}

async function claude(home: string): Promise<CliSession[]> {
  const sessions: CliSession[] = [];
  let entries = 0;
  let files = 0;
  const visit = async (path: string, depth: number) => {
    const dir = await opendir(path);
    for await (const entry of dir) {
      if (++entries > 4096 || files >= 256) return;
      const child = join(path, entry.name);
      // Do not follow links, including project directory junctions on Windows.
      if (entry.isDirectory() && depth < 4) await visit(child, depth + 1).catch(() => {});
      if (!entry.isFile() || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.jsonl$/i.test(entry.name)) continue;
      files++;
      const item = await claudeSession(entry.name.slice(0, -6), child).catch(() => undefined);
      if (item) sessions.push(item);
    }
  };
  await visit(join(home, '.claude', 'projects'), 0);
  return sessions;
}

export async function discoverCliSessions(type: 'claude_code' | 'codex_cli', home = homedir()): Promise<CliSession[]> {
  const items = await (type === 'codex_cli' ? codex(home) : claude(home)).catch(() => []);
  const recent = new Map<string, CliSession>();
  for (const item of items) {
    const previous = recent.get(item.id);
    if (!previous) recent.set(item.id, item);
    else if (previous.updatedAt <= item.updatedAt) recent.set(item.id, { ...item, cwd: item.cwd ?? previous.cwd });
    else previous.cwd ??= item.cwd;
  }
  return [...recent.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 100);
}
