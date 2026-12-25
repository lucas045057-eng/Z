import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  ensureWorktree, inspectWorktree, provisionWorktree, removeWorktree,
} from '../src/utils/gitWorktree.js';

let dataDir: string;
let repo: string;
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false',
    '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', ...args],
  { cwd, windowsHide: true, stdio: 'pipe', encoding: 'utf8' }).trim();
}
function input() {
  return { dataDir, agentId: 'abc123-demo', workspacePath: repo, displayName: '我的助手', handle: 'The_Tester' };
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(process.cwd(), '.test-git-worktree-'));
  repo = join(dataDir, '项目 repo');
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'file.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
});
afterEach(async () => { await rm(dataDir, { recursive: true, force: true, maxRetries: 3 }); });

async function failingHook(script = '') {
  const hooks = join(repo, '.git', 'hooks');
  git(repo, 'config', 'core.hooksPath', hooks);
  await writeFile(join(hooks, 'post-checkout'), '#!/bin/sh\n' + script + '\nexit 1\n', { mode: 0o755 });
}

it('rolls back checkout and new branch after a failing post-checkout hook', async () => {
  const before = git(repo, 'worktree', 'list', '--porcelain');
  await failingHook();
  await expect(provisionWorktree(input())).rejects.toMatchObject({ statusCode: 409 });
  expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before);
  expect(git(repo, 'branch', '--format=%(refname:short)')).toBe('main');
  expect(await readdir(join(dataDir, 'worktrees'))).toEqual([]);
});

it('removes only the new branch when a failed smudge filter stops checkout', async () => {
  git(repo, 'config', 'filter.fail.required', 'true');
  git(repo, 'config', 'filter.fail.smudge', 'false');
  await writeFile(join(repo, '.git', 'info', 'attributes'), '*.txt filter=fail\n');
  await expect(provisionWorktree({ ...input(), branch: 'broken' })).rejects.toMatchObject({ statusCode: 409 });
  expect(git(repo, 'branch', '--format=%(refname:short)')).toBe('main');
  expect(await readdir(join(dataDir, 'worktrees'))).toEqual([]);
});

it('preserves a commit created by a hook that subsequently failed', async () => {
  await failingHook('git -c commit.gpgsign=false -c user.name=Test -c user.email=test@example.invalid commit --allow-empty -qm keep');
  await expect(provisionWorktree({ ...input(), branch: 'progress' })).rejects.toMatchObject({ statusCode: 409 });
  expect(git(repo, 'log', '-1', '--format=%s', 'progress')).toBe('keep');
});

it('never rolls back the winner of a concurrent request for the same custom branch', async () => {
  const results = await Promise.allSettled(['first', 'second'].map(agentId =>
    provisionWorktree({ ...input(), agentId, branch: 'race' })));
  const successes = results.filter(result => result.status === 'fulfilled');
  expect(successes).toHaveLength(1);
  expect(git(successes[0]!.value.worktreePath, 'branch', '--show-current')).toBe('race');
  expect(git(repo, 'rev-parse', 'race')).toBe(git(repo, 'rev-parse', 'HEAD'));
});

it('uses an ASCII fallback suffix on collisions and pins a detached base to its commit', async () => {
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '--detach', '-q');
  git(repo, 'branch', 'z/the-tester-abc123');
  const result = await provisionWorktree(input());
  expect(result.worktreeBaseRef).toBe(head);
  expect(result.worktreeBranch).toMatch(/^z\/the-tester-abc123-[0-9]+$/);
  expect(git(result.worktreePath, 'branch', '--show-current')).toBe(result.worktreeBranch);
  expect(git(repo, 'rev-parse', 'z/the-tester-abc123')).toBe(head);
});

it('never follows a junction out of the managed path for provisioning, execution or removal', async () => {
  const outer = join(dataDir, 'outside');
  await mkdir(outer);
  const root = join(dataDir, 'worktrees');
  await symlink(outer, root, 'junction');
  await expect(provisionWorktree(input())).rejects.toMatchObject({ statusCode: 400 });
  await rm(root, { recursive: true });
  await expect(provisionWorktree({ ...input(), agentId: '../outside' })).rejects.toMatchObject({ statusCode: 400 });
  const { worktreePath, worktreeBranch: branch } = await provisionWorktree(input());
  await mkdir(join(repo, 'nested'));
  await symlink(outer, join(worktreePath, 'nested'), 'junction');
  await expect(ensureWorktree({ ...input(), workspacePath: join(repo, 'nested'), worktreePath, branch }))
    .rejects.toMatchObject({ statusCode: 400 });
  const options = { ...input(), repoOrWorkspacePath: repo, branch, force: true, deleteBranch: true };
  await expect(removeWorktree({ ...options, worktreePath: repo })).rejects.toMatchObject({ statusCode: 400 });
  await expect(removeWorktree({ ...options, worktreePath, agentId: 'another' })).rejects.toMatchObject({ statusCode: 400 });
  expect(await readFile(join(worktreePath, 'file.txt'), 'utf8')).toMatch(/^base\r?\n$/);
  expect(git(repo, 'rev-parse', branch)).toBe(git(repo, 'rev-parse', 'HEAD'));
});

it('refuses to run or force-delete when the checkout has been switched to another branch', async () => {
  const { worktreePath, worktreeBranch: branch } = await provisionWorktree(input());
  git(worktreePath, 'switch', '-qc', 'unexpected');
  const tree = { ...input(), branch, worktreePath };
  await expect(ensureWorktree(tree)).rejects.toMatchObject({ statusCode: 409 });
  await expect(removeWorktree({ ...tree, repoOrWorkspacePath: repo, force: true, deleteBranch: true }))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(git(worktreePath, 'branch', '--show-current')).toBe('unexpected');
  expect(git(repo, 'rev-parse', branch)).toBe(git(repo, 'rev-parse', 'HEAD'));
});

it('reports a missing repository without touching the checkout and rejects a substituted repository', async () => {
  const { worktreePath, worktreeBranch: branch } = await provisionWorktree(input());
  const tree = { ...input(), branch, worktreePath, baseRef: 'main' };
  await rename(repo, join(dataDir, 'moved'));
  await expect(ensureWorktree(tree)).rejects.toMatchObject({ statusCode: 409 });
  await expect(inspectWorktree(tree)).rejects.toMatchObject({ statusCode: 409 });
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  await expect(removeWorktree({ ...tree, repoOrWorkspacePath: repo, force: true, deleteBranch: true }))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(await readFile(join(worktreePath, 'file.txt'), 'utf8')).toMatch(/^base\r?\n$/);
});

it('reports the checkout as unmerged if its current branch ref has disappeared', async () => {
  const { worktreePath, worktreeBranch: branch } = await provisionWorktree(input());
  git(repo, 'update-ref', '-d', 'refs/heads/' + branch);
  await expect(ensureWorktree({ ...input(), branch, worktreePath })).rejects.toThrow('分支已删除');
  const status = await inspectWorktree({ workspacePath: repo, branch, worktreePath, baseRef: 'main' });
  expect(status).toMatchObject({ exists: true, merged: false });
});

it('does not mistake a same-named tag for the base branch when checking whether work was merged', async () => {
  const { worktreePath, worktreeBranch: branch } = await provisionWorktree(input());
  git(worktreePath, 'commit', '--allow-empty', '-qm', 'unmerged');
  git(repo, 'tag', 'main', branch);
  const status = await inspectWorktree({ workspacePath: repo, branch, worktreePath, baseRef: 'main' });
  expect(status).toMatchObject({ aheadCount: 1, merged: false });
  const other = await provisionWorktree({ ...input(), agentId: 'def456-demo' });
  expect(other.worktreeBaseRef).toBe('main');
  expect(git(other.worktreePath, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'HEAD'));
});

it('counts renames once, caps UTF-8 diffs and never treats a missing base as merged', async () => {
  const { worktreePath, worktreeBranch: branch } = await provisionWorktree(input());
  const tree = { ...input(), worktreePath, branch, baseRef: 'main' };
  git(worktreePath, 'mv', 'file.txt', 'renamed file.txt');
  await writeFile(join(worktreePath, 'private file.txt'), 'untracked secret');
  const renamed = await inspectWorktree(tree);
  expect(renamed.dirtyFilesCount).toBe(2);
  expect(renamed.diffStat).toContain('private file.txt');
  expect(renamed.diff).not.toContain('untracked secret');
  await writeFile(join(worktreePath, 'renamed file.txt'), '中文'.repeat(16000));
  const { diff } = await inspectWorktree(tree);
  expect(diff).toContain('+中文');
  expect(diff).not.toContain('\uFFFD');
  expect(Buffer.byteLength(diff)).toBeLessThanOrEqual(65536);
  expect(await inspectWorktree({ ...tree, baseRef: 'deleted' })).toMatchObject({ aheadCount: 0, merged: false });
});
