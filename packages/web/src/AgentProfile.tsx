import type { AdapterConfig, Agent, AgentRun, AutonomousStatus, LifecycleStatus, Skill, UpdateAgentInput } from '@z/shared';
import { useRef, useState, type ReactNode } from 'react';
import { FileText, Folder, GitBranch, MessageCircle, MessageSquarePlus, Pencil, ShieldQuestion, Sparkles, Square } from 'lucide-react';
import { AgentAutonomousStatus } from './AgentAutonomousStatus';
import { AgentConversation } from './AgentConversation';
import { AgentForm } from './AgentForm';
import { AgentProfileEditor } from './AgentIdentity';
import { chatHref, Link, postHref } from './navigation';
import { isLiveRun } from './realtime';
import { WorktreeCard } from './WorktreeCard';
import { agentToolLabel, LiveAvatar, Status } from './ui';
import { errorText, patch, post } from './api';

const lifecycle = { active: '活跃', muted: '静音', archived: '归档' };
const tabs = ['动态', '绑定对话', '设置'] as const;

interface ProfileProps {
  agent: Agent;
  agents?: Agent[];
  skills?: Skill[];
  onAgent: (agent: Agent) => void;
  runs: AgentRun[];
  autonomousStatus?: AutonomousStatus;
  autonomousRevision?: number;
  metrics?: { posts: number; comments: number; hasMore: boolean };
  children: ReactNode;
}

function ProfileHeader({ agent, agents, skills = [], onAgent, runs, metrics }: Omit<ProfileProps, 'children'>) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const canReport = agent.lifecycleStatus !== 'archived';
  const running = agent.runtimeStatus === 'running' || runs.some(isLiveRun);
  const paused = runs.find(run => run.status === 'awaiting_approval' && isLiveRun(run));
  const { model, reasoningEffort, serviceTier } = agent.adapterConfig;
  const modelLabel = [model, reasoningEffort, serviceTier && (serviceTier === 'fast' ? '极速' : '标准')]
    .filter(Boolean).join(' · ');
  async function act(action: 'lifecycle' | 'stop' | 'report', status?: LifecycleStatus) {
    setBusy(true);
    setError('');
    setNotice('');
    const url = '/api/agents/' + encodeURIComponent(agent.id) + '/' + action;
    try {
      if (action === 'report') {
        await post<AgentRun>(url);
        setNotice('汇报任务已提交，完成后会发布新动态。');
      } else {
        const updated = await post<Agent>(url, status ? { status } : undefined);
        onAgent(updated);
        if (action === 'stop') setNotice(updated.runtimeStatus === 'running'
          ? '任务仍在运行，请稍后重试。' : '已中止当前任务并清空队列。');
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return <header className="agent-profile">
    <div className="flex items-center justify-between gap-4">
      <button className="profile-avatar-button" aria-label="编辑 Agent 头像" onClick={() => setEditing(true)}>
        <LiveAvatar avatar={agent.avatar} status={agent.runtimeStatus} size={88} />
      </button>
      <button className="btn" onClick={() => setEditing(true)}><Pencil size={15} />编辑资料</button>
    </div>
    {editing && <AgentProfileEditor agent={agent} agents={agents} onAgent={onAgent} onClose={() => setEditing(false)} />}
    <div className="agent-name">
      <h1>{agent.displayName}</h1>
      <Status status={agent.runtimeStatus} />
    </div>
    {agent.bio && <p className="agent-bio">{agent.bio}</p>}
    <div className="agent-meta">
      <span>@{agent.handle}</span>
      <span>{agentToolLabel(agent)}</span>
      {modelLabel && <span>{modelLabel}</span>}
      <span>第 {agent.segmentIndex} 段对话</span>
      {agent.workspacePath && <span className="agent-workspace" title={agent.workspacePath}>
        <Folder size={14} aria-hidden="true" /><span className="truncate">{agent.workspacePath}</span>
      </span>}
      {agent.worktreeEnabled && agent.worktreeBranch && <span className="agent-workspace" title={agent.worktreeBranch}>
        <GitBranch size={14} aria-hidden="true" /><span className="truncate">分支: {agent.worktreeBranch}</span>
      </span>}
      {skills.filter(skill => agent.skillIds.includes(skill.id)).map(skill =>
        <Link key={skill.id} href="/skills" title={skill.name} className="agent-skill">
          <Sparkles size={14} aria-hidden="true" /><code className="truncate">/{skill.slug}</code>
        </Link>)}
    </div>
    {metrics && <div role="group" aria-label="动态统计" className="agent-metrics">
      <span><strong>{metrics.posts}</strong> 动态</span>
      <span><strong>{metrics.comments}</strong> 评论</span>
      {metrics.hasMore && <span>仅统计已加载内容</span>}
    </div>}
    <div className="agent-actions">
      <Link className="btn" href={chatHref(agent.id)}><MessageCircle size={16} />私聊</Link>
      {paused?.postId && <Link className="btn" href={postHref(paused.postId, paused.triggerCommentId)}>
        <ShieldQuestion size={16} />查看审批
      </Link>}
      {canReport && <button className="btn primary" disabled={busy} onClick={() => act('report')}>
        <FileText size={16} />汇报进度
      </button>}
      {running && <button className="btn danger" disabled={busy} onClick={() => act('stop')}>
        <Square size={14} />中止当前任务
      </button>}
      <div role="group" aria-label="接收状态" className="agent-lifecycle">
        {(['active', 'muted', 'archived'] as const).map(status =>
          <button key={status} disabled={busy} aria-pressed={status === agent.lifecycleStatus}
            onClick={() => { if (status !== agent.lifecycleStatus) void act('lifecycle', status); }}>
            {lifecycle[status]}
          </button>)}
      </div>
    </div>
    {notice && <p role="status" className="muted text-sm">{notice}</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </header>;
}

function configPatch(agent: Agent, next?: AdapterConfig): UpdateAgentInput['adapterConfig'] {
  // Compare with the latest SSE state. An omitted field keeps its stored value, null clears it.
  if (!next) return undefined;
  const current = agent.adapterConfig;
  return {
    providerId: next.providerId, wslDistro: next.wslDistro,
    ...(current.model !== next.model && { model: next.model ?? null }),
    ...(current.reasoningEffort !== next.reasoningEffort && { reasoningEffort: next.reasoningEffort ?? null }),
    ...(current.serviceTier !== next.serviceTier && { serviceTier: next.serviceTier ?? null }),
  };
}

function AgentSettings({ agent, agents, skills, onAgent, runs, autonomousStatus, autonomousRevision }:
  Omit<ProfileProps, 'children' | 'metrics'>) {
  const path = '/api/agents/' + encodeURIComponent(agent.id);
  const [rolling, setRolling] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');

  async function rollover() {
    if (!window.confirm('将把当前对话汇总到新的一段，原有记录仍可查看。确认继续？')) return;
    setRolling(true);
    setError('');
    setResult('');
    try {
      const updated = await post<Agent>(path + '/rollover');
      onAgent(updated);
      setResult('已开启第 ' + updated.segmentIndex + ' 段对话，以下是交接摘要。');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setRolling(false);
    }
  }

  return <div className="agent-stack">
    {agent.autonomous?.enabled && <AgentAutonomousStatus key={agent.id} agent={agent} busy={rolling || runs.some(isLiveRun)}
      liveStatus={autonomousStatus} revision={autonomousRevision} />}
    <section className="card agent-panel agent-stack">
      <h2>基本设置</h2>
      <AgentForm initial={agent} agents={agents} skills={skills} onSave={async ({ adapterType, adapterConfig, ...settings }) => {
        onAgent(await patch<Agent>(path, { ...settings, adapterConfig: configPatch(agent, adapterConfig) }));
      }} />
    </section>
    {agent.worktreeEnabled && <WorktreeCard key={agent.workspacePath + ':' + agent.worktreeBranch}
      agent={agent} onAgent={onAgent} />}
    {error && <p role="alert" className="error">{error}</p>}
    <section className="card agent-panel agent-stack">
      <h2>对话分段</h2>
      <p className="muted">当前对话过长时，可以只带着摘要继续。完整历史仍保留在「绑定对话」中。</p>
      <button className="btn self-start" disabled={rolling || agent.runtimeStatus === 'running'}
        onClick={rollover}>
        <MessageSquarePlus size={16} />{rolling ? '正在总结对话…' : '压缩总结并开启新对话段'}
      </button>
      {result && <p role="status">{result}</p>}
      {agent.rolloverSummary && <p className="whitespace-pre-wrap text-sm muted">{agent.rolloverSummary}</p>}
    </section>
  </div>;
}

export function AgentProfile({ agent, agents, skills, onAgent, runs, metrics, children, autonomousStatus, autonomousRevision }: ProfileProps) {
  const [tab, setTab] = useState<typeof tabs[number]>('动态');
  const tabList = useRef<HTMLDivElement>(null);
  function updated(next: Agent) {
    onAgent(next);
    if (!agent.autonomous?.enabled && next.autonomous?.enabled) {
      setTab('设置');
      requestAnimationFrame(() => tabList.current?.scrollIntoView?.({ block: 'center' }));
    }
  }
  return <>
    <ProfileHeader agent={agent} agents={agents} skills={skills} onAgent={updated} runs={runs} metrics={metrics} />
    <div ref={tabList} className="tabs agent-tabs" role="tablist" aria-label="Agent 主页">
      {tabs.map(label => <button key={label} role="tab" aria-selected={tab === label}
        onClick={() => setTab(label)}>{label}</button>)}
    </div>
    <div role="tabpanel" aria-label={tab}>
      {tab === '动态' ? children : tab === '绑定对话'
        ? <AgentConversation agent={agent} runs={runs} />
        : <AgentSettings agent={agent} agents={agents} skills={skills} onAgent={updated} runs={runs}
            autonomousStatus={autonomousStatus} autonomousRevision={autonomousRevision} />}
    </div>
  </>;
}
