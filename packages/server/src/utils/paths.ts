import { lstatSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { CreateAgentInput } from '@z/shared';
import { HttpError } from './errors.js';
import { fromWslPath, isPosixPath } from './wsl.js';

// Only mounted drive paths have an equivalent checkout visible to Windows Git.
export function hostWorkspacePath(path: string | null, wslDistro?: string): string | null {
  return wslDistro && path && isPosixPath(path) ? fromWslPath(path) : path;
}

export function worktreeWorkspace(input: Pick<CreateAgentInput, 'workspacePath' | 'adapterConfig'>) {
  if (!input.workspacePath) throw new HttpError(400, '创建独立 Worktree 需要工作目录');
  const path = hostWorkspacePath(input.workspacePath, input.adapterConfig?.wslDistro);
  if (!path) throw new HttpError(400, 'WSL 内部路径暂不支持自动 Worktree');
  return path;
}

export function resolveUploadPath(root: string, storedRelPath: string): string {
  const invalid = () => new HttpError(400, '附件路径无效');
  // Only accept portable, generated path segments. Reject drive letters, NTFS
  // alternate streams, Windows trailing-dot aliases and UNC paths on every OS.
  const segments = storedRelPath.split('/');
  if (!segments.every(part => /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(part))) throw invalid();
  const base = resolve(root);
  const target = resolve(base, ...segments);
  const rel = relative(base, target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw invalid();

  // A path can be lexically inside uploads but escape through a junction.
  let current = base;
  if (lstatSync(base, { throwIfNoEntry: false })?.isSymbolicLink()) throw invalid();
  for (const part of segments) {
    current = resolve(current, part);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw invalid();
  }
  return target;
}
