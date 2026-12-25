import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { EvidenceBundle } from '@z/shared';

const exec = promisify(execFile);
const EVIDENCE_TIMEOUT_MS = 4000;

export async function runGit(
  cwd: string, args: string[],
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv; timeout?: number } = {},
) {
  const { signal, env, timeout = 10_000 } = options;
  signal?.throwIfAborted();
  try {
    const { stdout } = await exec('git', ['--no-optional-locks', '-c', 'core.quotePath=false', ...args], {
      cwd, signal, env, windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    // Git writes the path list before the patch. Keep that list and the
    // available prefix even when a large generated file exhausts the buffer.
    if (args[0] === 'diff' && error instanceof Error && 'code' in error
      && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && 'stdout' in error
      && typeof error.stdout === 'string') return error.stdout;
    throw error;
  }
}

interface GitSnapshot {
  head: string | null;
  files: Map<string, { status: string; patch: string }>;
}

async function snapshot(cwd: string, head: string | null, signal?: AbortSignal): Promise<GitSnapshot> {
  const options = { signal, timeout: EVIDENCE_TIMEOUT_MS };
  const status = await runGit(cwd, ['status', '--porcelain', '-z', '--no-renames', '-uall', '--', '.'], options);
  const files: GitSnapshot['files'] = new Map();
  for (const record of status.split('\0')) {
    if (record) files.set(record.slice(3), { status: record.slice(0, 2), patch: '' });
  }
  // Untracked files have no Git patch. Track their metadata without publishing
  // the contents of e.g. a new .env or following any links.
  if (status.includes('?? ')) {
    const root = (await runGit(cwd, ['rev-parse', '--show-toplevel'], options)).trimEnd();
    for (const [path, file] of files) {
      if (file.status !== '??') continue;
      signal?.throwIfAborted();
      const info = await lstat(join(root, path)).catch(() => undefined);
      if (info) file.status += ' ' + info.size + ':' + info.mtimeMs;
    }
  }
  // Diff against the original commit to include staged edits and commits made
  // during the run. An unborn repository has separate index and worktree diffs.
  for (const base of head ? [[head]] : [['--cached'], []]) {
    const diff = await runGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-relative',
      '--raw', '-z', '--stat', '--patch', ...base, '--', '.'], options);
    if (!diff) continue;
    // --raw -z emits pairs of metadata and unquoted names, then a stat block
    // and the patches in the same order. Never split paths on whitespace.
    const records = diff.split('\0');
    const patches = records.pop()!.split(/(?=^diff --git )/m);
    records.pop();
    for (let i = 1; i < records.length; i += 2) {
      const path = records[i]!;
      const file = files.get(path) ?? { status: '', patch: '' };
      file.patch += patches[(i - 1) / 2] ?? '';
      files.set(path, file);
    }
  }
  return { head, files };
}

export async function snapshotGit(workspacePath?: string | null, signal?: AbortSignal): Promise<GitSnapshot | undefined> {
  if (!workspacePath) return;
  const head = await runGit(workspacePath, ['rev-parse', '--verify', 'HEAD'], { signal, timeout: EVIDENCE_TIMEOUT_MS })
    .then(s => s.trim()).catch(() => null);
  return snapshot(workspacePath, head, signal).catch(() => undefined);
}

export async function collectGitEvidence(
  workspacePath: string | null, before: GitSnapshot | undefined, signal?: AbortSignal,
): Promise<EvidenceBundle> {
  if (!workspacePath || !before) return {};
  const after = await snapshot(workspacePath, before.head, signal).catch(() => undefined);
  if (!after) return {};
  const paths = new Set([...before.files.keys(), ...after.files.keys()]);
  const filesChanged = [...paths].filter(path => {
    const old = before.files.get(path);
    const current = after.files.get(path);
    return old?.status !== current?.status || old?.patch !== current?.patch;
  });
  if (!filesChanged.length) return {};
  const patch = filesChanged.map(path => after.files.get(path)?.patch).join('');
  if (!patch) return { filesChanged };
  return { filesChanged, gitDiff: capGitDiff(patch) };
}

export function capGitDiff(patch: string) {
  const bytes = Buffer.from(patch);
  let end = Math.min(64 * 1024, bytes.length);
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end);
}
