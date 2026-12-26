import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server.js';
import type { AdapterRunContext } from '../src/adapters/agentAdapter.js';

let server: Awaited<ReturnType<typeof createApp>>;
let agentId: string;
const seen: AdapterRunContext[] = [];
const plan = { title: '修改', planSummary: '更新配置文件', proposedActions: ['写入 a.txt'] };

beforeEach(async () => {
  seen.length = 0;
  server = await createApp({ dbPath: ':memory:', adapters: { codex_cli: { run: async ctx => {
    seen.push(ctx);
    if (ctx.run.triggerType === 'progress_report') return { replyText: JSON.stringify({ needsApproval: plan }) };
    if (ctx.run.promptText === '@work plan') return { replyText: '等待确认', needsApproval: plan };
    return { replyText: '完成 @work' };
  } } } });
  agentId = server.services.agents.create({
    displayName: 'work', adapterType: 'codex_cli', workspacePath: import.meta.dirname, permissionMode: 'safe_approval',
  }).agent.id;
});
afterEach(async () => { await server.close(); });

async function request() {
  const { feed, orchestrator } = server.services;
  const post = feed.createHumanPost({ body: '@work plan' });
  await orchestrator.waitForIdle();
  const [comment] = feed.getPost(post.id).comments;
  const [approval] = comment!.approvalRequests;
  expect(approval).toMatchObject({ ...plan, status: 'pending', postId: post.id, commentId: comment!.id, runId: comment!.runId });
  return { ...approval!, postId: post.id };
}
function decide(id: string, action: 'approve' | 'reject') {
  return server.app.inject({ method: 'POST', url: '/api/approvals/' + id + '/' + action, payload: { decisionNote: '保留备份' } });
}

it('elevates only the approved follow-up, in the original thread, and rejects a second decision', async () => {
  const { feed, agents, sse, orchestrator } = server.services;
  const events = vi.spyOn(sse, 'broadcast');
  const approval = await request();
  expect(agents.get(agentId).runtimeStatus).toBe('awaiting_approval');
  expect(agents.runs(agentId)[0]!.status).toBe('awaiting_approval');
  expect((await decide(approval.id, 'approve')).json()).toMatchObject({ status: 'approved', decisionNote: '保留备份' });
  expect((await decide(approval.id, 'reject')).statusCode).toBe(409);
  await orchestrator.waitForIdle();
  expect(seen[1]!.run).toMatchObject({ triggerType: 'approval_followup', postId: approval.postId, permissionOverride: 'trust_workspace' });
  for (const text of ['保留备份', plan.planSummary, '写入 a.txt']) expect(seen[1]!.prompt).toContain(text);
  expect(feed.getPost(approval.postId).comments[1]).toMatchObject({ body: '完成 @work', parentCommentId: approval.commentId });
  expect(feed.getPost(approval.postId).activeRuns).toHaveLength(0);
  feed.createHumanComment(approval.postId, { body: '@work next' });
  await orchestrator.waitForIdle();
  expect(seen.map(c => c.permissionMode)).toEqual(['safe_approval', 'trust_workspace', 'safe_approval']);
  expect(agents.get(agentId)).toMatchObject({ permissionMode: 'safe_approval', runtimeStatus: 'idle' });
  expect(events.mock.calls.filter(([e]) => e.type.startsWith('approval.')).map(([e]) => e.type))
    .toEqual(['approval.created', 'approval.updated']);
});

it('retains other pending approvals, records rejection without dispatch, then returns to idle', async () => {
  const { agents, feed } = server.services;
  const first = await request();
  const second = await request();
  expect((await decide(first.id, 'reject')).json()).toMatchObject({ status: 'rejected' });
  expect(agents.get(agentId).runtimeStatus).toBe('awaiting_approval');
  await decide(second.id, 'reject');
  expect((await decide(second.id, 'approve')).statusCode).toBe(409);
  expect(agents.get(agentId).runtimeStatus).toBe('idle');
  expect(agents.runs(agentId)).toHaveLength(2);
  expect(agents.turns(agentId).at(-1)).toMatchObject({ role: 'system', content: expect.stringContaining('保留备份') });
  expect(feed.getPost(first.postId).activeRuns).toHaveLength(0);
});

it('links a safe structured plan on a manual report to its new top-level post', async () => {
  const { feed, orchestrator } = server.services;
  await server.app.inject({ method: 'POST', url: '/api/agents/' + agentId + '/report' });
  await orchestrator.waitForIdle();
  const [post] = feed.list().items;
  expect(post).toMatchObject({ body: plan.planSummary, approvalRequests: [{ ...plan, status: 'pending' }] });
  expect(post!.activeRuns[0]!.status).toBe('awaiting_approval');
});

it('leaves the decision pending if enqueue fails and locks the approved workspace until the follow-up ends', async () => {
  const { agents, approvals, orchestrator } = server.services;
  const approval = await request();
  expect(() => agents.update(agentId, { workspacePath: process.cwd() })).toThrow(/任务/);
  server.db.exec(`CREATE TRIGGER fail_approved_run BEFORE INSERT ON agent_runs
    BEGIN SELECT RAISE(ABORT, 'unavailable'); END`);
  expect((await decide(approval.id, 'approve')).statusCode).toBe(500);
  expect(approvals.forRun(approval.runId!)?.status).toBe('pending');
  expect(agents.runs(agentId)).toHaveLength(1);
  server.db.exec('DROP TRIGGER fail_approved_run');
  approvals.decide(approval.id, 'approved');
  expect(() => agents.update(agentId, { workspacePath: process.cwd() })).toThrow(/任务/);
  await orchestrator.waitForIdle();
  expect(agents.update(agentId, { workspacePath: process.cwd() }).workspacePath).toBe(process.cwd());
});
