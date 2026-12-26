import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readAcpFile, writeAcpFile } from '../src/utils/acpFiles.js';

const signal = new AbortController().signal;
const sessionId = 'session';
let root: string, cwd: string, outside: string;
beforeEach(() => {
  root = mkdtempSync(join(process.cwd(), '.test-acp-files-'));
  cwd = join(root, 'work');
  outside = join(root, 'work-other');
  mkdirSync(cwd);
  mkdirSync(outside);
  writeFileSync(join(outside, 'private'), 'original');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it('preserves whole UTF-8 files, honors one-based ranges and replaces existing text', async () => {
  mkdirSync(join(cwd, 'src'));
  const file = { sessionId, path: join(cwd, 'src', '示例.txt') };
  const content = '第一行\r\ntwo\r\nthree\r\nfour';
  await writeAcpFile(cwd, { ...file, content }, signal);
  expect(await readAcpFile(cwd, file, signal)).toEqual({ content });
  expect(await readAcpFile(cwd, { ...file, line: 2, limit: 2 }, signal)).toEqual({ content: 'two\nthree' });
  expect(await readAcpFile(cwd, { ...file, limit: 0 }, signal)).toEqual({ content: '' });
  expect(await readAcpFile(cwd, { ...file, line: 9 }, signal)).toEqual({ content: '' });
  await writeAcpFile(cwd, { sessionId, path: 'src/示例.txt', content: 'new' }, signal);
  expect(readFileSync(file.path, 'utf8')).toBe('new');
});

async function denied(path: string) {
  await expect(readAcpFile(cwd, { sessionId, path }, signal)).rejects.toThrow();
  await expect(writeAcpFile(cwd, { sessionId, path, content: 'replaced' }, signal)).rejects.toThrow();
}

it('rejects traversal, sibling path prefixes, alternate streams and directories', async () => {
  writeFileSync(join(cwd, 'visible'), 'public');
  for (const path of ['../work-other/private', join(outside, 'private'), 'visible:stream', cwd, 'new.txt.']) {
    await denied(path);
  }
  expect(readFileSync(join(outside, 'private'), 'utf8')).toBe('original');
  expect(existsSync(join(cwd, 'new.txt'))).toBe(false);
});

it('rejects junctions, dangling links and hard links without touching the other file', async () => {
  symlinkSync(outside, join(cwd, 'linked'), 'junction');
  symlinkSync(join(root, 'missing'), join(cwd, 'dangling'), 'junction');
  linkSync(join(outside, 'private'), join(cwd, 'alias'));
  for (const path of ['linked/private', 'linked/new', 'dangling', 'alias']) await denied(path);
  expect(readFileSync(join(outside, 'private'), 'utf8')).toBe('original');
  expect(existsSync(join(outside, 'new'))).toBe(false);
  expect(existsSync(join(root, 'missing'))).toBe(false);
});

it('cancels file access before creating anything', async () => {
  const aborted = AbortSignal.abort();
  const file = { sessionId, path: join(cwd, 'cancelled') };
  await expect(readAcpFile(cwd, file, aborted)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(writeAcpFile(cwd, { ...file, content: 'x' }, aborted)).rejects.toMatchObject({ name: 'AbortError' });
  expect(existsSync(file.path)).toBe(false);
});

// Intervene after real disk IO but before the writer gets control back.
async function afterWrite(action: () => void) {
  const probe = await open(join(outside, 'private'));
  const prototype: FileHandle = Object.getPrototypeOf(probe);
  await probe.close();
  const write = prototype.writeFile;
  vi.spyOn(prototype, 'writeFile').mockImplementationOnce(async function (this: FileHandle, ...args) {
    await write.apply(this, args);
    action();
  });
}

it.each(['abort', 'error'])('preserves original data and cleans up on mid-write %s', async failure => {
  const path = join(cwd, 'file');
  writeFileSync(path, 'original');
  const controller = new AbortController();
  await afterWrite(() => {
    if (failure === 'error') throw new Error('disk full');
    controller.abort();
  });
  await expect(writeAcpFile(cwd, { sessionId, path, content: 'draft' }, controller.signal)).rejects.toThrow();
  expect(readFileSync(path, 'utf8')).toBe('original');
  expect(readdirSync(cwd)).toEqual(['file']);
});

it.each(['new', 'existing'])('does not overwrite a concurrently replaced %s target', async state => {
  const path = join(cwd, 'file');
  if (state === 'existing') writeFileSync(path, 'original');
  await afterWrite(() => {
    if (state === 'existing') renameSync(path, join(outside, 'backup'));
    writeFileSync(path, 'other writer');
  });
  await expect(writeAcpFile(cwd, { sessionId, path, content: 'draft' }, signal)).rejects.toThrow();
  expect(readFileSync(path, 'utf8')).toBe('other writer');
  expect(readdirSync(cwd)).toEqual(['file']);
});

it('preserves permissions of an existing file when replacing its content', async () => {
  const path = join(cwd, 'script');
  writeFileSync(path, 'original', { mode: 0o750 });
  const mode = statSync(path).mode;
  await writeAcpFile(cwd, { sessionId, path, content: 'new' }, signal);
  expect(statSync(path).mode).toBe(mode);
  expect(readdirSync(cwd)).toEqual(['script']);
});

const fullAccess = { allowOutsideWorkspace: true };

it('allows regular outside files only by explicit opt-in, resolving relative paths against cwd', async () => {
  const absolute = { sessionId, path: join(outside, 'private') };
  const relative = { sessionId, path: '../work-other/new' };
  await expect(readAcpFile(cwd, absolute, signal, {})).rejects.toThrow();
  await expect(writeAcpFile(cwd, { ...relative, content: 'x' }, signal, { allowOutsideWorkspace: false })).rejects.toThrow();
  expect(await readAcpFile(cwd, absolute, signal, fullAccess)).toEqual({ content: 'original' });
  await writeAcpFile(cwd, { ...absolute, content: 'changed' }, signal, fullAccess);
  await writeAcpFile(cwd, { ...relative, content: 'one\r\ntwo' }, signal, fullAccess);
  expect(readFileSync(absolute.path, 'utf8')).toBe('changed');
  expect(await readAcpFile(cwd, { ...relative, line: 2 }, signal, fullAccess)).toEqual({ content: 'two' });
  expect(readdirSync(outside).sort()).toEqual(['new', 'private']);
});

it('still rejects devices, streams, control characters and non-files with full access', async () => {
  const paths = ['NUL', 'con.txt', 'LPT2.log', 'COM1 ', 'CONIN$', 'private:stream', 'a\0b', 'a\tb', 'a\x7fb'];
  for (const path of [outside, ...paths.map(name => join(outside, name))]) {
    await expect(readAcpFile(cwd, { sessionId, path }, signal, fullAccess)).rejects.toThrow(/ACP/);
    await expect(writeAcpFile(cwd, { sessionId, path, content: 'x' }, signal, fullAccess)).rejects.toThrow(/ACP/);
  }
  expect(readdirSync(outside)).toEqual(['private']);
});

it('stages outside writes beside the target and cleans up if the write fails', async () => {
  const path = join(outside, 'private');
  await afterWrite(() => {
    expect(readdirSync(cwd)).toEqual([]);
    expect(readdirSync(outside)).toContainEqual(expect.stringMatching(/^\.z-.*\.tmp$/));
    expect(readFileSync(path, 'utf8')).toBe('original');
    throw new Error('disk full');
  });
  await expect(writeAcpFile(cwd, { sessionId, path, content: 'draft' }, signal, fullAccess)).rejects.toThrow('disk full');
  expect(readFileSync(path, 'utf8')).toBe('original');
  expect(readdirSync(outside)).toEqual(['private']);
});
