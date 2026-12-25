import { lstatSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { WorktreeBranchSchema, type WorktreeStatus } from '@z/shared';
import { HttpError } from './errors.js';
import { capGitDiff, runGit } from './gitEvidence.js';

// Exit 1 means "no match" for the quiet Git queries below. Other failures must
// not turn a failed inspection into permission to clean or re-create a branch.
async function query(cwd: string, args: string[], signal?: AbortSignal) {
  try {
    return (await runGit(cwd, args, { signal })).trimEnd();
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return null;
    throw error;
  }
}

interface ManagedPath { dataDir: string; agentId: string }
interface Checkout { worktreePath: string; branch: string }
interface Workspace extends Checkout { workspacePath: string }
interface ProvisionInput extends ManagedPath {
  displayName: string;
  handle?: string;
  workspacePath: string;
  branch?: string | null;
}

const invalidPath = () => new HttpError(400, 'Worktree 路径无效，必须位于专属目录内');
const invalidBranch = () => new HttpError(400, 'Git 分支名无效');
function directory(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  // A junction is also a symbolic link on Windows.
  if (entry && !entry.isDirectory()) throw invalidPath();
  return Boolean(entry);
}

function managedPath({ dataDir, agentId }: ManagedPath, stored?: string) {
  const root = resolve(dataDir, 'worktrees');
  if (!/^[A-Za-z0-9_-]+$/.test(agentId)) throw invalidPath();
  const path = join(root, agentId);
  if (stored !== undefined && (!isAbsolute(stored) || relative(path, stored))) throw invalidPath();
  directory(root);
  return { root, path, exists: directory(path) };
}

async function repository(cwd: string, signal?: AbortSignal) {
  const output = await runGit(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { signal })
    .catch(() => {
      signal?.throwIfAborted();
      throw new HttpError(409, 'Git 仓库或 Worktree 不可用，请先恢复原工作目录和仓库');
    });
  const [root, common] = output.trimEnd().split(/\r?\n/);
  if (!root || !common) throw invalidPath();
  return { root: resolve(root), common: resolve(common) };
}

function mapCwd(workspacePath: string, repo: string, worktreePath: string) {
  const subdir = relative(repo, workspacePath);
  if (isAbsolute(subdir) || subdir === '..' || subdir.startsWith('..' + sep)) throw invalidPath();
  let target = resolve(worktreePath);
  directory(target);
  for (const part of subdir.split(sep)) {
    target = join(target, part);
    directory(target);
  }
  return target;
}

function hasBranch(repo: string, branch: string, signal?: AbortSignal) {
  return query(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], signal).then(output => output !== null);
}

function checkedBranch(value: string) {
  const branch = WorktreeBranchSchema.safeParse(value);
  if (!branch.success || branch.data !== value) throw invalidBranch();
  return branch.data;
}

function generatedBranch(input: ProvisionInput) {
  const slug = (input.handle || input.displayName).normalize('NFKD').toLowerCase()
    .match(/[a-z0-9]+/g)?.join('-').slice(0, 80) || 'agent';
  return 'z/' + slug + '-' + input.agentId.slice(0, 6);
}

// An unqualified revision resolves to a tag before a local branch of the
// same name. Only detached HEADs should be resolved as raw object IDs.
function baseRevision(baseRef: string) {
  if (!baseRef || baseRef.startsWith('-')) throw invalidBranch();
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseRef) ? baseRef : 'refs/heads/' + baseRef;
}

// "worktree add -b" can fail after its "git branch" child succeeded.
// Trace2 on captured stderr distinguishes that case from losing a race,
// without guessing from localized error messages or an existing ref alone.
function branchCreated(error: unknown, branch: string): boolean | undefined {
  if (!(error instanceof Error) || !('stderr' in error) || typeof error.stderr !== 'string') return;
  let session: string | undefined, child: number | undefined;
  for (const line of error.stderr.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: { sid: string; event: string; child_id: number; code: number; argv?: string[] };
    try { event = JSON.parse(line); } catch { continue; }
    session ??= event.sid;
    if (event.sid !== session) continue;
    if (event.event === 'child_start' && event.argv?.[1] === 'branch' && event.argv.includes(branch)) {
      child = event.child_id;
    }
    if (child !== undefined && event.event === 'child_exit' && event.child_id === child) return event.code === 0;
  }
}

export async function provisionWorktree(input: ProvisionInput) {
  const { workspacePath } = input;
  const { root, path: worktreePath, exists } = managedPath(input);
  if (exists) throw new HttpError(409, 'Worktree 目录已存在');
  let repo: string, baseRef: string, head: string;
  try {
    repo = (await repository(workspacePath)).root;
    head = (await runGit(repo, ['rev-parse', '--verify', 'HEAD'])).trim();
    const current = await query(repo, ['symbolic-ref', '--short', '-q', 'HEAD']);
    // Git can qualify an ambiguous short name as "heads/main".
    baseRef = current?.startsWith('heads/')
      ? (await runGit(repo, ['symbolic-ref', '-q', 'HEAD'])).trimEnd().replace(/^refs\/heads\//, '')
      : current ?? head;
  } catch {
    throw new HttpError(400, '工作目录不是有效的 Git 仓库（或尚未有初始提交），无法创建独立 Worktree 分支');
  }
  const start = baseRevision(baseRef);
  const name = checkedBranch(input.branch ?? generatedBranch(input));
  if (input.branch != null) {
    await runGit(repo, ['check-ref-format', '--branch', name]).catch(() => { throw invalidBranch(); });
  }
  await mkdir(root, { recursive: true });
  let branch = name;
  for (let i = 2; ; i++) {
    if (!await hasBranch(repo, branch)) {
      try {
        await runGit(repo, ['worktree', 'add', '-b', branch, worktreePath, start], {
          env: { ...process.env, GIT_TRACE2_EVENT: '1' },
        });
        break;
      } catch (error) {
        const created = branchCreated(error, branch);
        if (created) {
          const tip = await query(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch]);
          if (tip !== head) throw new HttpError(409, '创建 Worktree 失败，分支已有变化，请检查 ' + branch);
          // Preserve any edits a failed hook left behind. Git also refuses
          // to delete a branch another worktree has since checked out.
          await removeWorktree({ ...input, repoOrWorkspacePath: repo, worktreePath, branch, force: false, deleteBranch: true });
        }
        if (created !== false || !await hasBranch(repo, branch) || directory(worktreePath)) {
          throw new HttpError(409, '无法创建 Worktree，请检查分支名、目录和仓库权限');
        }
      }
    }
    if (input.branch != null || i > 100) throw new HttpError(409, 'Git 分支已存在，请换一个名称');
    branch = name + '-' + i;
  }
  try {
    const executionCwd = mapCwd(workspacePath, repo, worktreePath);
    // Empty directories in the original workspace are absent from Git.
    await mkdir(executionCwd, { recursive: true });
    return { worktreePath, worktreeBranch: branch, worktreeBaseRef: baseRef, executionCwd };
  } catch (error) {
    await removeWorktree({ ...input, repoOrWorkspacePath: repo, worktreePath, branch, force: true, deleteBranch: true });
    throw error;
  }
}

async function verifyCheckout(repo: Awaited<ReturnType<typeof repository>>, path: string, branch: string, signal?: AbortSignal) {
  const invalid = () => new HttpError(409, 'Worktree 目录或分支已变更，请恢复原工作树和分支后重试');
  if (!lstatSync(join(path, '.git'), { throwIfNoEntry: false })?.isFile()) throw invalid();
  const tree = await repository(path, signal);
  if (relative(tree.root, path) || relative(tree.common, repo.common)
    || await query(path, ['symbolic-ref', '-q', 'HEAD'], signal) !== 'refs/heads/' + branch) throw invalid();
}

export async function ensureWorktree(input: Workspace & ManagedPath, signal?: AbortSignal) {
  const { workspacePath, branch } = input;
  const { root, path, exists } = managedPath(input, input.worktreePath);
  checkedBranch(branch);
  const repo = await repository(workspacePath, signal);
  if (!await hasBranch(repo.root, branch, signal)) {
    throw new HttpError(409, 'Worktree 分支已删除，请恢复分支 ' + branch + ' 或清理后重新启用 Worktree');
  }
  if (!exists) {
    await mkdir(root, { recursive: true });
    // Let a bounded Git mutation finish before honoring cancellation. Killing
    // "add" midway can leave a half-registered tree that cannot self-heal.
    signal?.throwIfAborted();
    await runGit(repo.root, ['worktree', 'prune']);
    signal?.throwIfAborted();
    await runGit(repo.root, ['worktree', 'add', path, branch])
      .catch(() => { throw new HttpError(409, '无法恢复 Worktree，请确认分支未被其他工作树使用'); });
  }
  await verifyCheckout(repo, path, branch, signal);
  const cwd = mapCwd(workspacePath, repo.root, path);
  signal?.throwIfAborted();
  await mkdir(cwd, { recursive: true });
  return cwd;
}

export async function inspectWorktree(input: Workspace & { baseRef: string } & (ManagedPath | {
  dataDir?: never; agentId?: never;
})): Promise<WorktreeStatus> {
  const { workspacePath, branch, baseRef } = input;
  const { path, exists } = input.dataDir === undefined
    ? { path: resolve(input.worktreePath), exists: directory(input.worktreePath) }
    : managedPath(input, input.worktreePath);
  checkedBranch(branch);
  const revision = baseRevision(baseRef);
  const repo = await repository(workspacePath);
  const status: WorktreeStatus = {
    enabled: true, repoPath: repo.root, worktreePath: path, branch, baseRef, exists,
    executionPath: null, dirtyFilesCount: 0, aheadCount: 0, merged: false, diffStat: '', diff: '',
  };
  if (!exists) return status;
  await verifyCheckout(repo, path, branch);
  status.executionPath = mapCwd(workspacePath, repo.root, path);
  const records = (await runGit(path, ['status', '--porcelain', '-z', '-uall'])).split('\0');
  const untracked: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (!record) continue;
    status.dirtyFilesCount++;
    if (record.startsWith('?? ')) untracked.push(record);
    // In -z mode copies and renames have a second, unprefixed source path.
    if (/[RC]/.test(record.slice(0, 2))) i++;
  }
  // Pin the base once so a concurrent merge cannot make the counts and
  // patches disagree. A vanished base is not proof the work was merged.
  const [base, head] = await Promise.all([revision, 'HEAD'].map(ref =>
    query(path, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}'])));
  if (base && head) {
    const [ahead, stat, diff] = await Promise.all([
      runGit(path, ['rev-list', '--count', base + '..' + head, '--']),
      runGit(path, ['diff', '--no-ext-diff', '--no-textconv', '--stat', base, '--']),
      runGit(path, ['diff', '--no-ext-diff', '--no-textconv', base, '--']),
    ]);
    status.aheadCount = Number(ahead);
    status.merged = status.aheadCount === 0 || await query(path, ['merge-base', '--is-ancestor', head, base]) !== null;
    status.diffStat = stat.trimEnd();
    status.diff = capGitDiff(diff);
  }
  status.diffStat = [status.diffStat, ...untracked].filter(Boolean).join('\n');
  return status;
}

export async function removeWorktree(input: Checkout & ManagedPath & {
  repoOrWorkspacePath: string; force: boolean; deleteBranch: boolean;
}) {
  const { branch, force, deleteBranch } = input;
  const { path, exists } = managedPath(input, input.worktreePath);
  checkedBranch(branch);
  const repo = await repository(input.repoOrWorkspacePath);
  if (exists) {
    await verifyCheckout(repo, path, branch);
    await runGit(repo.root, ['worktree', 'remove', ...(force ? ['--force'] : []), path])
      .catch(() => { throw new HttpError(409, '无法移除 Worktree，请检查目录状态、未提交改动和锁定情况'); });
  }
  await runGit(repo.root, ['worktree', 'prune']);
  if (deleteBranch && await hasBranch(repo.root, branch)) {
    await runGit(repo.root, ['branch', force ? '-D' : '-d', '--', branch])
      .catch(() => { throw new HttpError(409, '无法删除分支，请确认已合并且未被其他工作树使用'); });
  }
}
