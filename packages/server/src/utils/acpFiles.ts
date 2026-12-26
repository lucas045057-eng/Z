import { randomUUID } from 'node:crypto';
import { constants, linkSync, lstatSync, realpathSync, renameSync, unlinkSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ReadTextFileRequest, WriteTextFileRequest } from '@agentclientprotocol/sdk';

const denied = () => new Error('ACP 只允许访问当前权限范围内的普通文件');

interface FileOptions { allowOutsideWorkspace?: boolean }

function checkedFile(cwd: string, path: string, { allowOutsideWorkspace }: FileOptions) {
  // Exclude device namespaces, drive-relative paths, streams and NTFS aliases before resolving.
  if (/\p{Cc}/u.test(path) || /^(?:[\\/]{2}[?.][\\/]|[a-z]:(?![\\/]))/i.test(path)) throw denied();
  const names = path.replace(/^[a-z]:[\\/]/i, '').split(/[\\/]/);
  if (names.some(p => p !== '.' && p !== '..'
    && /:|[. ]$|^(?:con|nul|prn|aux|conin\$|conout\$|com[\d¹²³]|lpt[\d¹²³]) *(?:\.|$)/i.test(p))) throw denied();

  const absolute = resolve(cwd, path);
  // Full access changes the boundary only. Keep the same file identity and atomic write checks.
  const base = allowOutsideWorkspace ? dirname(absolute) : resolve(cwd);
  const rel = relative(base, absolute);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw denied();
  if (!lstatSync(base).isDirectory()) throw denied();
  const parts = rel.split(sep);
  const root = realpathSync.native(base);
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    // lstat rejects links and junctions, including dangling ones.
    if (!lstatSync(parent).isDirectory()) throw denied();
  }
  if (relative(parent, realpathSync.native(parent))) throw denied();
  const target = join(parent, parts.at(-1)!);
  const info = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1n || relative(target, realpathSync.native(target)))) throw denied();
  return { target, info };
}

function sameFile(a: BigIntStats | undefined, b: BigIntStats | undefined) {
  return a?.dev === b?.dev && a?.ino === b?.ino;
}

export async function readAcpFile(
  cwd: string, request: ReadTextFileRequest, signal: AbortSignal, options: FileOptions = {},
): Promise<{ content: string }> {
  signal.throwIfAborted();
  const { target, info } = checkedFile(cwd, request.path, options);
  const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await file.stat({ bigint: true });
    if (!sameFile(actual, info) || !sameFile(actual, checkedFile(cwd, request.path, options).info)) throw denied();
    const content = await file.readFile({ encoding: 'utf8', signal });
    if (request.line == null && request.limit == null) return { content };
    const start = Math.max(0, (request.line ?? 1) - 1);
    const end = request.limit == null ? undefined : start + request.limit;
    return { content: content.split(/\r?\n/).slice(start, end).join('\n') };
  } finally {
    await file.close();
  }
}

export async function writeAcpFile(
  cwd: string, request: WriteTextFileRequest, signal: AbortSignal, options: FileOptions = {},
): Promise<void> {
  signal.throwIfAborted();
  const { target, info } = checkedFile(cwd, request.path, options);
  const draft = join(dirname(request.path), '.z-' + randomUUID() + '.tmp');
  const temp = checkedFile(cwd, draft, options).target;
  const file = await open(temp, 'wx', info ? 0o600 : 0o666);
  let staged: BigIntStats | undefined;
  try {
    try {
      staged = await file.stat({ bigint: true });
      if (!sameFile(staged, checkedFile(cwd, draft, options).info)) throw denied();
      await file.writeFile(request.content, { signal });
      if (info) await file.chmod(Number(info.mode & 0o777n));
      await file.sync();
    } finally {
      await file.close();
    }

    // Do not yield between checking the paths and publishing the completed file.
    signal.throwIfAborted();
    const current = checkedFile(cwd, request.path, options).info;
    if (!sameFile(current, info) || current?.mtimeNs !== info?.mtimeNs
      || !sameFile(staged, checkedFile(cwd, draft, options).info)) throw denied();
    if (info) renameSync(temp, target);
    else {
      // Unlike rename, link fails if another writer just claimed this name.
      linkSync(temp, target);
      unlinkSync(temp);
    }
  } catch (error) {
    const pending = checkedFile(cwd, draft, options).info;
    if (pending && (!staged || sameFile(staged, pending))) unlinkSync(temp);
    throw error;
  }
}
