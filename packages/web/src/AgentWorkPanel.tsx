import { useEffect, useState, type CSSProperties } from 'react';
import type { Agent, AgentRun, SseEvent } from '@z/shared';
import {
  ArrowUpRight, Check, ChevronRight, CircleAlert, CircleCheck, CircleStop, Clock3, FileText, GitCompare, GitFork,
  Hourglass, ListTree, MessageCircle, Package, Paperclip, Play, RefreshCw, Search, Send, Square, Terminal, Wrench,
} from 'lucide-react';
import { errorText, post } from './api';
import { chatHref, Link } from './navigation';
import { Modal } from './ui';
import { useCardAction } from './useCardAction';
import { agentWork, resultDuration, triggers, type WorkItem } from './work';
import './work.css';

interface PanelProps {
  agents: Agent[];
  compact?: boolean;
  work?: WorkItem[];
  offline: boolean;
  onEvent: (event: SseEvent) => void;
}

type Branch = ReturnType<typeof agentWork>[number];
const labels = {
  running: '运行中', queued: '排队中', awaiting_approval: '待审批',
  failed: '执行失败', cancelled: '已停止', succeeded: '已完成', skipped_no_update: '无新内容',
};
const marks = {
  queued: Clock3, awaiting_approval: Hourglass, failed: CircleAlert,
  cancelled: Square, succeeded: CircleCheck, skipped_no_update: CircleCheck,
};
const stepIcons: Record<string, typeof Search> = {
  检索信息: Search, 读取文件: FileText, 编辑文件: FileText, 执行命令: Terminal,
  检查结果: Check, 重试中: RefreshCw, 规划步骤: GitFork,
  查看改动: GitCompare, 构建项目: Package, 申请审批: Hourglass, 整理附件: Paperclip, 发布动态: Send,
};

function Elapsed({ run }: { run: WorkItem }) {
  const [now, setNow] = useState(Date.now);
  const start = Date.parse(run.startedAt ?? run.createdAt);
  const seconds = Math.max(0, ((run.finishedAt ? Date.parse(run.finishedAt) : now) - start) / 1000);
  const tick = seconds < 60 ? 100 : 1000;
  useEffect(() => {
    if (run.finishedAt) return;
    const timer = setInterval(() => setNow(Date.now()), tick);
    return () => clearInterval(timer);
  }, [run.finishedAt, tick]);
  const text = seconds < 60 ? seconds.toFixed(1) + 's'
    : Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
  return <time title={run.startedAt ? '任务用时' : '排队时长'}>{text}</time>;
}

function taskLink(agent: Agent, run: WorkItem) {
  if (run.status === 'failed' && !run.postId) return { href: '/notifications', text: '查看通知' };
  if (run.postId) return { href: '/posts/' + encodeURIComponent(run.postId), text: '查看动态' };
  if (run.triggerType === 'direct_message' || run.triggerType === 'approval_followup') return;
  return { href: '/agents/' + encodeURIComponent(agent.id), text: '查看主页' };
}

function AgentBranch({ branch, order, onStop }: { branch: Branch; order: number; onStop?: () => void }) {
  const { agent, run, status, queue, approvals } = branch;
  const [toggle, setToggle] = useState<{ status: Branch['status']; open: boolean }>();
  const Mark = status === 'running' ? null : marks[status];
  const target = taskLink(agent, run);
  const showQueue = queue.length > 0 && status !== 'queued';
  const showLinks = !!target || approvals.length > 0;
  const expandable = !!run.startedAt || run.steps.length > 0 || showQueue || showLinks;
  const open = expandable && (toggle?.status === status ? toggle.open : status === 'running' || status === 'awaiting_approval');
  return <li className="work-branch" data-status={status}
    style={{ '--branch-delay': Math.min(order, 4) * 150 + 'ms' } as CSSProperties}>
    <div className="work-heading">
      <button className="work-toggle" type="button" disabled={!expandable} aria-expanded={expandable ? open : undefined}
        title={agent.displayName + ' · ' + labels[status]} onClick={() => setToggle({ status, open: !open })}>
        <span className="work-node" aria-hidden="true">{Mark ? <Mark size={14} /> : <i />}</span>
        <strong className="truncate">{agent.displayName}</strong>
        <Elapsed run={run} />
        {expandable && <ChevronRight className="work-chevron" size={14} aria-hidden="true" />}
        <span className="work-summary">
          <span>{labels[status]}</span><span className="truncate">{triggers[run.triggerType]}</span>
        </span>
      </button>
      <div className="work-actions">
        <Link className="work-chat" href={chatHref(agent.id)} title="查看私聊" aria-label="查看私聊">
          <MessageCircle size={15} aria-hidden="true" />
        </Link>
        {onStop && <button className="work-stop" type="button" title="停止此任务"
          aria-label={'停止 ' + agent.displayName} onClick={onStop}>
          <CircleStop size={16} aria-hidden="true" />
        </button>}
      </div>
    </div>
    <div className="work-detail" inert={!open} aria-hidden={!open}>
      <div>
        {run.startedAt && <div className="work-step">
          <Play size={12} aria-hidden="true" />开始执行
        </div>}
        {run.steps.map(({ label, id }) => {
          const Icon = stepIcons[label] ?? Wrench;
          return <div className="work-step" data-retry={label === '重试中'} key={id}>
            <Icon size={13} aria-hidden="true" />{label}
          </div>;
        })}
        {showQueue && <div className="work-step">
          <Clock3 size={13} />另有 {queue.length} 项排队
        </div>}
        {showLinks && <div className="work-step work-links">
          <ArrowUpRight size={13} aria-hidden="true" />
          {target && <Link href={target.href}>{target.text}</Link>}
          {approvals.length > 0 && <Link href="/notifications">去审批</Link>}
        </div>}
      </div>
    </div>
  </li>;
}

function StopDialog({ tasks, all, onClose, onEvent }: {
  tasks: Branch[]; all: boolean; onClose: () => void; onEvent: PanelProps['onEvent'];
}) {
  const { pending, error, execute } = useCardAction();
  async function stop() {
    const results = await Promise.allSettled(tasks.map(async ({ run }) => {
      const data = await post<AgentRun>('/api/runs/' + encodeURIComponent(run.id) + '/stop');
      onEvent({ type: 'run.status', data });
    }));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw new Error('停止失败。' + errorText(failure.reason));
    onClose();
  }
  return <Modal title={all ? '停止全部任务' : '停止任务'} busy={pending} onClose={onClose} dismissOnBackdrop>
    <div className="work-confirm">
      <p>确定停止 <strong>{tasks.map(({ agent }) => agent.displayName).join('、')}</strong>
        {all ? ' 正在运行的 ' + tasks.length + ' 项任务吗？' : ' 当前的任务吗？'}</p>
      <p className="muted">排队和待审批的任务会保留。</p>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="flex justify-end gap-3 mt-3">
        <button type="button" className="btn" disabled={pending} onClick={onClose}>取消</button>
        <button type="button" className="btn danger" disabled={pending} onClick={() => execute(stop)}>
          {pending ? '停止中…' : '确认停止'}
        </button>
      </div>
    </div>
  </Modal>;
}

export function AgentWorkPanel({ agents, work, ...props }: PanelProps) {
  const branches = agentWork(agents, work ?? []);
  if (!branches.length) return null;
  return <ActivityCard branches={branches} {...props} />;
}

function ActivityCard({ branches, offline, onEvent, compact }: Omit<PanelProps, 'agents' | 'work'> & { branches: Branch[] }) {
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const open = !compact || branches.some(item => !collapsed.includes(item.run.id));
  // Freeze the run IDs when opening the dialog. The same Agent may start its next task before confirmation.
  const [stopping, setStopping] = useState<{ ids: string[]; all: boolean }>();
  const running = branches.filter(item => item.status === 'running');
  const selected = running.filter(item => stopping?.ids.includes(item.run.id));
  useEffect(() => {
    if (offline || !selected.length) setStopping(undefined);
  }, [offline, selected.length]);
  const queued = branches.reduce((count, item) => count + item.queue.length, 0);
  const approvals = branches.reduce((count, item) => count + item.approvals.length, 0);
  const failed = branches.some(item => item.status === 'failed');
  const done = branches.some(item => item.status === 'succeeded' || item.status === 'skipped_no_update');
  const finished = !running.length && !queued && !approvals;
  const badge = offline ? '重连中' : running.length ? '运行中' : approvals ? '待审批'
    : queued ? '排队中' : failed ? '有异常' : done ? '已完成' : '已停止';
  const subtitle = running.length > 1 ? running.length + ' 个 Agent 并行工作'
    : running.length ? '1 个 Agent 正在工作' : approvals ? approvals + ' 项任务等待审批'
    : queued ? queued + ' 项任务排队中' : '本次任务已结束';
  return <div className="work-slot" data-finished={finished}
    style={{ '--result-duration': resultDuration + 'ms' } as CSSProperties}>
    <div>
      <section className={'work-panel' + (compact ? ' compact' : '')} aria-label="Agent 工作状态" data-offline={offline}>
        <header className="work-header">
          <span className="work-symbol"><ListTree size={18} aria-hidden="true" /></span>
          <div><h2>Agent 工作状态</h2><small>{subtitle}</small></div>
          <span className="work-badge" data-label={badge}>
            <span role="status">{badge === '已完成' ? <Check size={13} /> : <i />}{badge}</span>
            {badge === '运行中' && <button className="work-stop-all" type="button" aria-haspopup="dialog"
              onClick={() => setStopping({ ids: running.map(item => item.run.id), all: true })}>
              <Square size={9} fill="currentColor" aria-hidden="true" />全部停止
            </button>}
          </span>
          {compact && <button type="button" className="work-disclosure" aria-label="Agent 工作状态"
            aria-expanded={open} onClick={() => setCollapsed(open ? branches.map(item => item.run.id) : [])}>
            <ChevronRight className="work-chevron" size={16} aria-hidden="true" />
          </button>}
        </header>
        {open && <ul className="work-tree">
          {branches.map((branch, index) => <AgentBranch key={branch.run.id} branch={branch} order={index}
            onStop={!offline && branch.status === 'running'
              ? () => setStopping({ ids: [branch.run.id], all: false }) : undefined} />)}
        </ul>}
        {!offline && stopping && !!selected.length && <StopDialog tasks={selected} all={stopping.all}
          onClose={() => setStopping(undefined)} onEvent={onEvent} />}
      </section>
    </div>
  </div>;
}
