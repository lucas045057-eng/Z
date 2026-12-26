import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { collectGitEvidence, snapshotGit } from '../src/utils/gitEvidence.js';

let repo: string;
function git(...args: string[]) {
  execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false',
    '-c', 'user.email=agent@example.invalid', '-c', 'user.name=Test', ...args],
  { cwd: repo, windowsHide: true, stdio: 'pipe' });
}

beforeEach(async () => {
  repo = await mkdtemp(join(process.cwd(), '.test-evidence-'));
  git('init', '--quiet');
  await writeFile(join(repo, '测试 文件.txt'), 'old\n');
  await writeFile(join(repo, 'unrelated.txt'), 'old\n');
  git('add', '.');
  git('commit', '-qm', 'baseline');
});
afterEach(async () => { await rm(repo, { recursive: true, force: true }); });

it('reports only files changed during the run, including staged edits and new paths', async () => {
  await writeFile(join(repo, 'unrelated.txt'), 'private prior work\n');
  const before = await snapshotGit(repo);
  expect(await collectGitEvidence(repo, before)).toEqual({});
  await writeFile(join(repo, '测试 文件.txt'), 'hello\n');
  git('add', '测试 文件.txt');
  await writeFile(join(repo, 'new file.md'), 'new\n');
  const evidence = await collectGitEvidence(repo, before);
  expect(evidence.filesChanged?.sort()).toEqual(['new file.md', '测试 文件.txt']);
  expect(evidence.gitDiff).toContain('+hello');
  expect(evidence.gitDiff).not.toContain('private prior work');
});

it('detects changes to already modified files, capping UTF-8 diffs at 64 KiB', async () => {
  await writeFile(join(repo, 'unrelated.txt'), 'before\n');
  const before = await snapshotGit(repo);
  await writeFile(join(repo, 'unrelated.txt'), '后'.repeat(32_000) + '\n');
  const evidence = await collectGitEvidence(repo, before);
  expect(evidence.filesChanged).toEqual(['unrelated.txt']);
  expect(evidence.gitDiff).toContain('+后');
  expect(evidence.gitDiff).not.toContain('\uFFFD');
  expect(Buffer.byteLength(evidence.gitDiff!)).toBeLessThanOrEqual(64 * 1024);
});

it('quietly skips absent and invalid workspaces', async () => {
  expect(await collectGitEvidence(null, await snapshotGit())).toEqual({});
  const missing = join(repo, 'missing');
  expect(await collectGitEvidence(missing, await snapshotGit(missing))).toEqual({});
});

it.each(['trust_workspace', 'full_access'] as const)(
  'merges a CLI run’s Git changes with its own evidence in the original thread in %s', async permissionMode => {
    const { createApp } = await import('../src/server.js');
    const service = await createApp({
      dbPath: ':memory:',
      adapters: { codex_cli: { run: async () => {
        await writeFile(join(repo, '测试 文件.txt'), 'edited by mock CLI\n');
        return { replyText: 'done', evidence: { links: ['https://example.org/report'] } };
      } } },
    });
    try {
      const { agents, feed, orchestrator } = service.services;
      agents.create({ displayName: 'code', adapterType: 'codex_cli', permissionMode, workspacePath: repo });
      const post = feed.createHumanPost({ body: '@code modify file' });
      await orchestrator.waitForIdle();
      expect(feed.getPost(post.id).comments[0]?.evidence).toMatchObject({
        links: ['https://example.org/report'], filesChanged: ['测试 文件.txt'],
        gitDiff: expect.stringContaining('+edited by mock CLI'),
      });
    } finally {
      await service.close();
    }
  },
);

it('reports unexpected edits in an isolated checkout without changing the approval mode', async () => {
  const { createApp } = await import('../src/server.js');
  const service = await createApp({
    dbPath: ':memory:',
    adapters: { codex_cli: { run: async ({ agent, permissionMode }) => {
      await writeFile(join(agent.workspacePath!, 'unrelated.txt'), 'unexpected edit\n');
      return { replyText: permissionMode };
    } } },
  });
  try {
    const { worktrees, feed, orchestrator } = service.services;
    await worktrees.create({ displayName: 'audit', adapterType: 'codex_cli', workspacePath: repo,
      permissionMode: 'safe_approval', worktreeEnabled: true });
    const post = feed.createHumanPost({ body: '@audit review' });
    await orchestrator.waitForIdle();
    expect(feed.getPost(post.id).comments[0]).toMatchObject({
      body: 'safe_approval', evidence: { filesChanged: ['unrelated.txt'], gitDiff: expect.stringContaining('+unexpected edit') },
    });
  } finally {
    await service.close();
  }
}, 15_000);
