import { randomUUID } from 'node:crypto';
import { constants, linkSync, lstatSync, realpathSync, renameSync, unlinkSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ReadTextFileRequest, WriteTextFileRequest } from '@agentclientprotocol/sdk';

const denied = () => new Error('ACP 只允许访问工作目录内的普通文件');

function checkedFile(cwd: string, path: string) {
  const base = resolve(cwd);
  const rel = relative(base, resolve(base, path));
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw denied();
  if (!lstatSync(base).isDirectory()) throw denied();
  const parts = rel.split(sep);
  // Reject NTFS streams, device names and trailing-dot aliases.
  if (parts.some(p => /[:\0]|[. ]$|^(?:con|nul|prn|aux|com\d|lpt\d)(?:\.|$)/i.test(p))) throw denied();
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

export async function readAcpFile(cwd: string, request: ReadTextFileRequest, signal: AbortSignal): Promise<{ content: string }> {
  signal.throwIfAborted();
  const { target, info } = checkedFile(cwd, request.path);
  const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await file.stat({ bigint: true });
    if (!sameFile(actual, info) || !sameFile(actual, checkedFile(cwd, request.path).info)) throw denied();
    const content = await file.readFile({ encoding: 'utf8', signal });
    if (request.line == null && request.limit == null) return { content };
    const start = Math.max(0, (request.line ?? 1) - 1);
    const end = request.limit == null ? undefined : start + request.limit;
    return { content: content.split(/\r?\n/).slice(start, end).join('\n') };
  } finally {
    await file.close();
  }
}

export async function writeAcpFile(cwd: string, request: WriteTextFileRequest, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { target, info } = checkedFile(cwd, request.path);
  const draft = join(dirname(request.path), '.z-' + randomUUID() + '.tmp');
  const temp = checkedFile(cwd, draft).target;
  const file = await open(temp, 'wx', info ? 0o600 : 0o666);
  let staged: BigIntStats | undefined;
  try {
    try {
      staged = await file.stat({ bigint: true });
      if (!sameFile(staged, checkedFile(cwd, draft).info)) throw denied();
      await file.writeFile(request.content, { signal });
      if (info) await file.chmod(Number(info.mode & 0o777n));
      await file.sync();
    } finally {
      await file.close();
    }

    // Do not yield between checking the paths and publishing the completed file.
    signal.throwIfAborted();
    const current = checkedFile(cwd, request.path).info;
    if (!sameFile(current, info) || current?.mtimeNs !== info?.mtimeNs
      || !sameFile(staged, checkedFile(cwd, draft).info)) throw denied();
    if (info) renameSync(temp, target);
    else {
      // Unlike rename, link fails if another writer just claimed this name.
      linkSync(temp, target);
      unlinkSync(temp);
    }
  } catch (error) {
    const pending = checkedFile(cwd, draft).info;
    if (pending && (!staged || sameFile(staged, pending))) unlinkSync(temp);
    throw error;
  }
}
