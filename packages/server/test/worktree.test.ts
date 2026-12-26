import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentSchema, WorktreeStatusSchema } from '@z/shared';
import { ClaudeCodeAdapter } from '../src/adapters/claudeCodeAdapter.js';
import { CodexCliAdapter } from '../src/adapters/codexCliAdapter.js';
import { createApp } from '../src/server.js';

let server: Awaited<ReturnType<typeof createApp>>;
let dir: string, repo: string, dataDir: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'commit.gpgSign=false', '-c', 'user.email=test@example.invalid',
    '-c', 'user.name=Test', ...args], { cwd, windowsHide: true, stdio: 'pipe', encoding: 'utf8' }).trim();
}

async function initRepo(path: string) {
  await mkdir(join(path, 'src'), { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'config', 'core.autocrlf', 'false');
  await writeFile(join(path, 'src', 'shared.txt'), 'baseline\n');
  git(path, 'add', '.');
  git(path, 'commit', '-qm', 'baseline');
}

// Each real adapter runs a separate Node process. Both have to write before either can
// finish the concurrent turn, so a globally serialized orchestrator fails the test.
const cli = `
  import { existsSync, readFileSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { setTimeout as delay } from 'node:timers/promises';
  const codex = process.argv[2] === 'exec';
  if (codex && process.argv[process.argv.indexOf('-C') + 1] !== process.cwd()) throw Error('wrong -C');
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const me = codex ? 'codex' : 'claude';
  const readOnly = process.argv.includes('read-only');
  if (readFileSync('shared.txt', 'utf8') !== 'baseline\\n') throw Error('wrong starting content');
  if (!readOnly) writeFileSync('shared.txt', me + '\\n');
  if (prompt.includes('concurrent')) {
    writeFileSync(join(import.meta.dirname, me), 'ready');
    const deadline = Date.now() + 10000;
    while (!existsSync(join(import.meta.dirname, codex ? 'claude' : 'codex'))) {
      if (Date.now() > deadline) throw Error('agents did not overlap');
      await delay(20);
    }
    if (readFileSync('shared.txt', 'utf8') !== me + '\\n') throw Error('collision');
  }
  console.log(JSON.stringify(codex
    ? { type: 'item.completed', item: { type: 'agent_message', text: readOnly ? process.cwd() : me } }
    : { type: 'result', result: me }));
`;

beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), '.test-worktrees-'));
  // Keep Git discovery inside this fixture, even in the non-repository test.
  await writeFile(join(dir, '.git'), 'gitdir: missing\n');
  repo = join(dir, 'repo');
  dataDir = join(dir, 'data');
  await initRepo(repo);
  const executable = join(dir, 'cli.mjs');
  await writeFile(executable, cli);
  server = await createApp({ dbPath: ':memory:', dataDir, deferStart: true, adapters: {
    claude_code: new ClaudeCodeAdapter({ executable, tempDir: dataDir }),
    codex_cli: new CodexCliAdapter({ executable }),
  } });
});

afterEach(async () => {
  await server?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const path = (id: string) => '/api/agents/' + id;
const create = (options: Record<string, unknown> = {}) => server.app.inject({
  method: 'POST', url: '/api/agents', payload: {
    displayName: 'Coder', adapterType: 'codex_cli', workspacePath: join(repo, 'src'),
    permissionMode: 'trust_workspace', worktreeEnabled: true, ...options,
  },
});
async function provision(options?: Record<string, unknown>) {
  const res = await create(options);
  expect(res.statusCode, res.body).toBe(201);
  return AgentSchema.parse(res.json().agent);
}
const patch = (id: string, payload: Record<string, unknown>) =>
  server.app.inject({ method: 'PATCH', url: path(id), payload });
const cleanup = (id: string, payload: Record<string, unknown> = {}) =>
  server.app.inject({ method: 'POST', url: path(id) + '/worktree/cleanup', payload });
async function inspect(id: string) {
  const res = await server.app.inject(path(id) + '/worktree');
  expect(res.statusCode, res.body).toBe(200);
  return WorktreeStatusSchema.parse(res.json());
}

it('isolates concurrent Claude and Codex edits to the same file and attributes both diffs', async () => {
  const { feed, agents, sse, orchestrator } = server.services;
  const events = vi.spyOn(sse, 'broadcast');
  const claude = await provision({ adapterType: 'claude_code', handle: 'alpha', worktreeBranch: 'team/alpha' });
  const codex = await provision({ handle: 'beta' });
  expect(claude.worktreeBranch).toBe('team/alpha');
  expect(codex.worktreeBranch).toMatch(/^z\/[a-z0-9_-]+$/);
  expect(codex.worktreeBranch).toContain(codex.id.slice(0, 6));
  expect(events).toHaveBeenCalledWith({ type: 'agent.created', data: claude });
  const post = feed.createHumanPost({ body: '@alpha @beta concurrent' });
  server.startRuntime();
  await orchestrator.waitForIdle();
  const { comments } = feed.getPost(post.id);
  for (const [agent, own, other] of [[claude, 'claude', 'codex'], [codex, 'codex', 'claude']] as const) {
    expect(agents.runs(agent.id)).toMatchObject([{ status: 'succeeded', errorMessage: null }]);
    const worktree = join(dataDir, 'worktrees', agent.id);
    expect(agents.get(agent.id)).toMatchObject({
      workspacePath: join(repo, 'src'), worktreePath: worktree, worktreeEnabled: true, worktreeBaseRef: 'main',
    });
    expect(git(worktree, 'branch', '--show-current')).toBe(agent.worktreeBranch);
    expect(await readFile(join(worktree, 'src', 'shared.txt'), 'utf8')).toBe(own + '\n');
    const comment = comments.find(item => item.authorAgentId === agent.id);
    expect(comment?.evidence.filesChanged).toEqual(['src/shared.txt']);
    expect(comment?.evidence.gitDiff).toContain('-baseline\n+' + own);
    expect(comment?.evidence.gitDiff).not.toContain('+' + other);
  }
  expect(await readFile(join(repo, 'src', 'shared.txt'), 'utf8')).toBe('baseline\n');
  expect(git(repo, 'status', '--porcelain', '-uall')).toBe('');
}, 30_000);

it('rejects invalid repositories, conflicting branches and forbidden worktree inputs without creating agents', async () => {
  const unborn = join(dir, 'unborn');
  await mkdir(unborn);
  git(unborn, 'init', '-q');
  for (const workspacePath of [dir, unborn, join(dir, 'absent')]) {
    const res = await create({ workspacePath });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('Git 仓库');
  }
  for (const options of [{ worktreeBranch: '-bad' }, { worktreeBranch: 'HEAD' }, { worktreePath: dir },
    { worktreeBaseRef: 'main' }, { sessionRef: 'existing' }, { workspacePath: '   ' }]) {
    expect((await create(options)).statusCode).toBe(400);
  }
  expect((await create({ worktreeBranch: 'main' })).statusCode).toBe(409);
  expect(server.services.agents.list()).toEqual([]);
  expect(git(repo, 'branch', '--format=%(refname:short)')).toBe('main');
}, 15_000);

it('rejects branch renames during a directory change and non-object cleanup bodies', async () => {
  const agent = await provision();
  const rename = await patch(agent.id, { workspacePath: repo, worktreeBranch: 'renamed' });
  expect(rename.statusCode).toBe(409);
  const invalid = await server.app.inject({
    method: 'POST', url: path(agent.id) + '/worktree/cleanup', headers: { 'content-type': 'application/json' }, payload: 'null',
  });
  expect(invalid.statusCode).toBe(400);
  expect((await cleanup(agent.id, { force: true, worktreePath: dir })).statusCode).toBe(400);
  expect(server.services.agents.get(agent.id)).toEqual(agent);
  expect(git(agent.worktreePath!, 'branch', '--show-current')).toBe(agent.worktreeBranch);
}, 15_000);

it('restores a deleted checkout even for a read-only run and fails if its branch is also missing', async () => {
  const { agents, feed, orchestrator } = server.services;
  const agent = await provision({ permissionMode: 'safe_approval' });
  const worktree = join(dataDir, 'worktrees', agent.id);
  await rm(worktree, { recursive: true });
  expect((await inspect(agent.id)).exists).toBe(false);
  const post = feed.createHumanPost({ body: '@coder recover' });
  server.startRuntime();
  await orchestrator.waitForIdle();
  expect(agents.runs(agent.id)[0]).toMatchObject({ status: 'succeeded' });
  expect(git(worktree, 'branch', '--show-current')).toBe(agent.worktreeBranch);
  expect(feed.getPost(post.id).comments[0]?.body).toBe(join(worktree, 'src'));
  expect(await readFile(join(worktree, 'src', 'shared.txt'), 'utf8')).toBe('baseline\n');
  await rm(worktree, { recursive: true });
  git(repo, 'worktree', 'prune');
  git(repo, 'branch', '-D', agent.worktreeBranch!);
  feed.createHumanPost({ body: '@coder stop' });
  await orchestrator.waitForIdle();
  expect(agents.runs(agent.id)[0]).toMatchObject({ status: 'failed', errorMessage: expect.stringMatching(/分支|branch/i) });
  expect(existsSync(worktree)).toBe(false);
  expect(git(repo, 'status', '--porcelain')).toBe('');
}, 20_000);

it('reports dirty files and unmerged commits, preserves archived work, then clears only on explicit force', async () => {
  const agent = await provision({ worktreeBranch: 'feature/test' });
  const root = agent.worktreePath!;
  expect(await inspect(agent.id)).toMatchObject({
    enabled: true, repoPath: repo, worktreePath: root, executionPath: join(root, 'src'), exists: true,
    branch: 'feature/test', baseRef: 'main', dirtyFilesCount: 0, aheadCount: 0, merged: true, diff: '', diffStat: '',
  });
  await writeFile(join(root, 'src', 'shared.txt'), 'new version\n');
  await writeFile(join(root, 'new.txt'), 'private file\n');
  const dirty = await inspect(agent.id);
  expect(dirty.dirtyFilesCount).toBe(2);
  expect(dirty.diffStat).toContain('src/shared.txt');
  expect(dirty.diffStat).toContain('new.txt');
  expect(dirty.diff).toContain('+new version');
  expect(dirty.diff).not.toContain('private file');
  const refused = await cleanup(agent.id, { deleteBranch: true });
  expect(refused.statusCode).toBe(409);
  expect(refused.json().code).toBe('WORKTREE_UNSAFE');
  expect(refused.json().error).toContain('未提交改动或未合并提交');
  for (const change of [{ worktreeEnabled: false }, { workspacePath: repo }, { adapterType: 'claude_code' }]) {
    expect((await patch(agent.id, change)).statusCode).toBe(409);
  }
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'isolated commit');
  expect(await inspect(agent.id)).toMatchObject({
    dirtyFilesCount: 0, aheadCount: 1, merged: false, diff: expect.stringContaining('+new version'),
  });
  expect((await cleanup(agent.id)).statusCode).toBe(409);
  expect((await patch(agent.id, { worktreeEnabled: false })).statusCode).toBe(409);
  const archived = await server.app.inject({ method: 'POST', url: path(agent.id) + '/lifecycle', payload: { status: 'archived' } });
  expect(archived.json()).toMatchObject({ lifecycleStatus: 'archived', worktreePath: root });
  expect(await readFile(join(root, 'new.txt'), 'utf8')).toBe('private file\n');
  const events = vi.spyOn(server.services.sse, 'broadcast');
  const removed = await cleanup(agent.id, { force: true, deleteBranch: true });
  expect(removed.statusCode, removed.body).toBe(200);
  expect(removed.json()).toMatchObject({
    worktreeEnabled: false, worktreePath: null, worktreeBranch: null, worktreeBaseRef: null,
  });
  expect(events).toHaveBeenCalledWith({ type: 'agent.updated', data: removed.json() });
  expect((await inspect(agent.id)).enabled).toBe(false);
  expect(existsSync(root)).toBe(false);
  expect(git(repo, 'branch', '--list', 'feature/test')).toBe('');
}, 30_000);

it('blocks cleanup and execution-setting changes for queued, running and awaiting-approval runs', async () => {
  const agent = await provision();
  const run = server.services.orchestrator.enqueueRun({ agentId: agent.id, triggerType: 'progress_report', promptText: 'hold' });
  for (const status of ['queued', 'running', 'awaiting_approval']) {
    server.db.prepare('UPDATE agent_runs SET status=? WHERE id=?').run(status, run.id);
    const blocked = await cleanup(agent.id, { force: true, deleteBranch: true });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().code).not.toBe('WORKTREE_UNSAFE');
    for (const change of [{ worktreeEnabled: false }, { worktreeBranch: 'other' }, { sessionRef: 'different' },
      { adapterType: 'claude_code' }, { workspacePath: repo }]) {
      expect((await patch(agent.id, change)).statusCode).toBe(409);
    }
    expect((await patch(agent.id, { bio: status })).statusCode).toBe(200);
  }
  expect(git(agent.worktreePath!, 'branch', '--show-current')).toBe(agent.worktreeBranch);
}, 15_000);

it('drains an autonomous writer before removing its checkout', async () => {
  const { autonomous, worktrees } = server.services;
  const agent = await provision({ autonomous: { enabled: true, allowWeb: false } });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const isolated = vi.spyOn(CodexCliAdapter.prototype, 'runIsolated').mockImplementation(async () => {
    await gate;
    return { replyText: '{"action":"silent","reason":"done"}' };
  });
  try {
    await autonomous.triggerManual(agent.id);
    await vi.waitFor(() => expect(isolated).toHaveBeenCalledOnce());
    const { signal } = isolated.mock.calls[0]![0];
    const removing = worktrees.cleanup(agent.id, { force: false, deleteBranch: false });
    try {
      await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 5000 });
      expect(existsSync(agent.worktreePath!)).toBe(true);
    } finally {
      release();
      await removing;
    }
    expect(autonomous.status(agent.id).lastRun?.status).toBe('preempted');
    expect(existsSync(agent.worktreePath!)).toBe(false);
  } finally {
    isolated.mockRestore();
    release();
  }
}, 15_000);

it('allows safe cleanup and branch deletion after merging the isolated commit', async () => {
  const agent = await provision({ worktreeBranch: 'reviewed' });
  const root = agent.worktreePath!;
  await writeFile(join(root, 'src', 'shared.txt'), 'approved\n');
  git(root, 'commit', '-qam', 'approved');
  git(repo, 'merge', '--ff-only', 'reviewed');
  expect(await inspect(agent.id)).toMatchObject({ aheadCount: 0, merged: true, dirtyFilesCount: 0 });
  const result = await cleanup(agent.id, { deleteBranch: true });
  expect(result.statusCode, result.body).toBe(200);
  expect(existsSync(root)).toBe(false);
  expect(git(repo, 'branch', '--list', 'reviewed')).toBe('');
  expect(await readFile(join(repo, 'src', 'shared.txt'), 'utf8')).toBe('approved\n');
}, 15_000);

it('keeps the old working checkout and settings if switching repositories fails', async () => {
  const agent = await provision({ worktreeBranch: 'keep' });
  const before = git(repo, 'worktree', 'list', '--porcelain');
  const failure = await patch(agent.id, { workspacePath: dir, displayName: 'Invalid destination' });
  expect(failure.statusCode).toBe(400);
  expect(server.services.agents.get(agent.id)).toEqual(agent);
  expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before);
  expect(await inspect(agent.id)).toMatchObject({ enabled: true, branch: 'keep', exists: true });
}, 15_000);

it('restores the checkout if git branch -d refuses deletion from a different HEAD', async () => {
  const agent = await provision({ worktreeBranch: 'reviewed' });
  const root = agent.worktreePath!;
  git(repo, 'branch', 'older');
  git(root, 'commit', '--allow-empty', '-qm', 'approved');
  const reviewed = git(root, 'rev-parse', 'HEAD');
  git(repo, 'merge', '--ff-only', 'reviewed');
  git(repo, 'switch', '-q', 'older');
  expect((await inspect(agent.id)).merged).toBe(true);
  const refused = await cleanup(agent.id, { deleteBranch: true });
  expect(refused.statusCode).toBe(409);
  expect(refused.json().code).not.toBe('WORKTREE_UNSAFE');
  expect(server.services.agents.get(agent.id)).toEqual(agent);
  expect((await inspect(agent.id)).exists).toBe(true);
  expect(git(root, 'rev-parse', 'HEAD')).toBe(reviewed);
}, 20_000);

it('clears the previous CLI session on enable and safely switches or disables clean checkouts', async () => {
  const agent = await provision({ worktreeEnabled: false, sessionRef: 'imported' });
  expect((await patch(agent.id, { worktreeEnabled: true, sessionRef: 'imported' })).statusCode).toBe(400);
  expect(server.services.agents.get(agent.id).sessionRef).toBe('imported');
  const enabled = await patch(agent.id, { worktreeEnabled: true, worktreeBranch: 'custom' });
  expect(enabled.statusCode, enabled.body).toBe(200);
  expect(enabled.json()).toMatchObject({ worktreeEnabled: true, worktreeBranch: 'custom', sessionRef: null });
  expect((await patch(agent.id, { sessionRef: 'imported' })).statusCode).toBe(400);
  expect(server.services.agents.get(agent.id).sessionRef).toBeNull();
  expect((await patch(agent.id, { worktreeBranch: 'different' })).statusCode).toBe(409);
  const second = join(dir, 'second');
  await initRepo(second);
  const switched = await patch(agent.id, { workspacePath: second });
  expect(switched.statusCode, switched.body).toBe(200);
  expect(await inspect(agent.id)).toMatchObject({ enabled: true, repoPath: second, exists: true });
  expect(git(repo, 'branch', '--list', 'custom')).toContain('custom');
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain('refs/heads/custom');
  const changed = await patch(agent.id, { adapterType: 'claude_code' });
  expect(changed.statusCode, changed.body).toBe(200);
  expect(changed.json()).toMatchObject({ adapterType: 'claude_code', worktreeEnabled: true });
  expect(changed.json().worktreeBranch).not.toBe(switched.json().worktreeBranch);
  expect(git(second, 'branch', '--list', switched.json().worktreeBranch)).toContain(switched.json().worktreeBranch);
  const disabled = await patch(agent.id, { worktreeEnabled: false });
  expect(disabled.json()).toMatchObject({ worktreeEnabled: false, worktreePath: null, worktreeBranch: null });
  expect(existsSync(enabled.json().worktreePath)).toBe(false);
  expect((await patch(agent.id, { worktreeEnabled: true, sessionRef: null })).statusCode).toBe(200);
  const switchedOff = await patch(agent.id, { adapterType: 'pi_rpc', worktreeEnabled: false });
  expect(switchedOff.json()).toMatchObject({ adapterType: 'pi_rpc', worktreeEnabled: false, worktreePath: null });
  expect(existsSync(enabled.json().worktreePath)).toBe(false);
}, 30_000);

it('rolls back the checkout and branch if insertion fails and leaves the original agent intact', async () => {
  const first = await provision({ handle: 'unique' });
  const before = git(repo, 'worktree', 'list', '--porcelain');
  const duplicate = await create({ handle: 'unique', worktreeBranch: 'should-rollback' });
  expect(duplicate.statusCode).toBe(409);
  // A duplicate can be rejected before provisioning. Force a failure inside SQLite too.
  server.db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON agents
    BEGIN SELECT RAISE(ABORT, 'simulated insert failure'); END`);
  expect((await create({ handle: 'new_agent', worktreeBranch: 'db-failure' })).statusCode).toBe(500);
  expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before);
  expect(git(repo, 'branch', '--list', 'should-rollback', 'db-failure')).toBe('');
  expect(await readdir(join(dataDir, 'worktrees'))).toEqual([first.id]);
  expect(server.services.agents.list()).toEqual([first]);
}, 15_000);
