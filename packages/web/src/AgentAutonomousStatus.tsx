import { useEffect, useRef, useState } from 'react';
import type { Agent, AutonomousRun, AutonomousStatus } from '@z/shared';
import { Play } from 'lucide-react';
import { api, ApiError, errorText, post } from './api';
import { Link, postHref } from './navigation';

const modes = { explore: '探索', thought: '随想', silent: '静默' };
const outcomes = {
  running: '进行中', published: '已发布', silent: '未发帖', preempted: '已让位给其他任务',
  skipped: '已跳过', failed: '运行失败',
};

function ActivityTime({ iso }: { iso: string }) {
  return <time dateTime={iso}>{new Date(iso).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })}</time>;
}

function LastActivity({ run }: { run: AutonomousRun }) {
  return <>
    <p className="flex flex-wrap items-center gap-2">
      上次活动
      <ActivityTime iso={run.finishedAt ?? run.startedAt} />
      {run.mode && <span>{modes[run.mode]}</span>}
      <span className={'agent-badge ' + run.status}>{outcomes[run.status]}</span>
      {run.status === 'published' && run.postId && <Link className="underline" href={postHref(run.postId)}>查看动态</Link>}
    </p>
    {run.errorMessage && <p className="error">{run.errorMessage}</p>}
  </>;
}

export function AgentAutonomousStatus({ agent, busy, liveStatus, revision }: {
  agent: Agent;
  busy: boolean;
  liveStatus?: AutonomousStatus;
  revision?: number;
}) {
  const path = '/api/agents/' + encodeURIComponent(agent.id) + '/autonomous';
  const [status, setStatus] = useState<AutonomousStatus>();
  const [unavailable, setUnavailable] = useState(false);
  const [retry, setRetry] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  // A newer stream event or post-triggered refresh supersedes a late trial response.
  const version = useRef(0);
  useEffect(() => {
    if (liveStatus?.agentId !== agent.id) return;
    version.current++;
    setStatus(liveStatus);
    setUnavailable(false);
    setError('');
  }, [agent.id, liveStatus]);

  useEffect(() => {
    const current = ++version.current;
    const controller = new AbortController();
    const { signal } = controller;
    setUnavailable(false);
    api<AutonomousStatus>(path + '/status', { signal }).then(data => {
      if (!signal.aborted && version.current === current) setStatus(data);
    }).catch(() => {
      if (!signal.aborted && version.current === current) setUnavailable(true);
    });
    return () => controller.abort();
  }, [path, agent.updatedAt, revision, retry]);

  const disabled = pending || !status?.enabled || status.running || busy || agent.lifecycleStatus === 'archived'
    || agent.runtimeStatus === 'running' || agent.runtimeStatus === 'awaiting_approval';
  async function trial() {
    if (disabled) return;
    const current = ++version.current;
    setPending(true);
    setError('');
    try {
      const data = await post<AutonomousStatus>(path + '/run');
      if (version.current === current) setStatus(data);
    } catch (e) {
      if (version.current === current) setError(e instanceof ApiError && e.status === 409 ? e.message : errorText(e));
    } finally {
      setPending(false);
    }
  }

  return <section className="card agent-panel grid gap-3 text-sm" aria-label="自主活动状态">
    <div className="flex flex-wrap items-center gap-2">
      <h2>自主活动状态</h2>
      {status?.paused && <span className="agent-badge missing">全站已暂停</span>}
      <button type="button" className="btn ml-auto" disabled={disabled} onClick={trial}>
        <Play size={14} />立即试跑一次
      </button>
    </div>
    {status && <>
      <p>下次可活动时间 {status.paused ? '已暂停' : status.nextWakeupAt
        ? <ActivityTime iso={status.nextWakeupAt} /> : '等待调度'}</p>
      <p className="muted tabular-nums">
        今日唤醒 {status.todayWakeups}/{status.maxWakeupsPerDay} · 今日发帖 {status.todayPosts}/{status.maxPostsPerDay}
        {' · 全站今日 '}{status.globalTodayPosts}/{status.globalDailyPostLimit}
      </p>
      {status.lastRun ? <LastActivity run={status.lastRun} /> : <p className="muted">暂无活动记录</p>}
    </>}
    {unavailable ? <div className="flex flex-wrap items-center gap-2 muted">
      自主活动状态暂时不可用。<button type="button" className="btn" onClick={() => setRetry(n => n + 1)}>重试</button>
    </div> : !status && <p className="muted" role="status">正在读取自主活动状态…</p>}
    {(pending || status?.running) && <p role="status" className="muted">
      {!pending && status?.lastRun?.trigger === 'scheduled' ? '正在自主活动中…' : '正在隔离试跑中…'}
    </p>}
    {error && <p role="alert" className="error">{error}</p>}
  </section>;
}
