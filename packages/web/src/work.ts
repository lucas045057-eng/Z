import { workStepLabel, type Agent, type RunStatus, type WorkRun } from '@z/shared';

export const triggers = {
  comment: '评论', human_post_mention: '动态提及', cron: '定时任务', cron_catch_up: '定时补跑',
  progress_report: '进度汇报', approval_followup: '审批后执行', direct_message: '私聊',
};

export const resultDuration = 4000;
export type WorkItem = Omit<WorkRun, 'currentStep'> & {
  steps: { id: number; label: string }[];
  expiresAt?: number;
};

// Live updates can include provider-specific tool identifiers. Keep their
// arguments private and distinguish common actions that share a generic label.
function activityLabel(step: string) {
  if (/request_human_approval/i.test(step)) return '申请审批';
  if (/post_feed_update/i.test(step)) return '发布动态';
  if (/attach_evidence/i.test(step)) return '整理附件';
  if (/\bgit\s+(diff|status|show)\b/i.test(step)) return '查看改动';
  if (/\b(pnpm|npm|yarn|bun)\s+(run\s+)?build\b/i.test(step)) return '构建项目';
  if (/^(todo_list|update_plan|write_todos)$/i.test(step)) return '规划步骤';
  return workStepLabel(step);
}

export function workItem(run: WorkRun, previous?: WorkItem, priorStep?: string): WorkItem {
  const { id, agentId, status, triggerType, postId, startedAt, createdAt, finishedAt } = run;
  const label = activityLabel(run.currentStep);
  const steps = previous?.steps ?? [];
  const last = steps.at(-1);
  // Start/end pairs and SSE replays describe one tool invocation. Distinct commands
  // can have the same safe display label, so use a sequence number for row identity.
  const newCall = priorStep && priorStep !== run.currentStep && !/ · (完成|失败)$/.test(run.currentStep);
  const append = label && (label !== last?.label || (status === 'running' && newCall));
  return { id, agentId, status, triggerType, postId, startedAt, createdAt, finishedAt,
    steps: append ? [...steps.slice(-4), { id: (last?.id ?? 0) + 1, label }] : steps };
}

const active = (status: RunStatus) => status === 'running' || status === 'queued' || status === 'awaiting_approval';

export function updateWork(items: WorkItem[], run: WorkRun, priorStep?: string) {
  const previous = items.find(item => item.id === run.id);
  // A delayed stop response must not open a card for a run we've already dismissed.
  if (previous?.expiresAt || (!previous && !active(run.status))) return items;
  const current = workItem(run, previous, priorStep);
  if (!active(run.status)) current.expiresAt = Date.now() + resultDuration;
  const remaining = items.filter(item => item.agentId !== run.agentId || !item.expiresAt);
  return previous ? remaining.map(item => item.id === run.id ? current : item) : [...remaining, current];
}

export function agentWork(agents: Agent[], items: WorkItem[]) {
  const groups = new Map<string, WorkItem[]>();
  for (const item of items) {
    if (!groups.has(item.agentId)) groups.set(item.agentId, []);
    groups.get(item.agentId)!.push(item);
  }
  const visible = new Map(agents.map(agent => [agent.id, agent]));
  return Array.from(groups).flatMap(([agentId, runs]) => {
    const agent = visible.get(agentId);
    if (!agent) return [];
    const approvals = runs.filter(run => run.status === 'awaiting_approval');
    const queue = runs.filter(run => run.status === 'queued');
    const run = runs.find(item => item.status === 'running') ?? approvals[0] ?? queue[0] ?? runs[0]!;
    return [{ agent, run, status: run.status, queue, approvals }];
  });
}
