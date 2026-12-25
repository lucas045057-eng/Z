import { useEffect, useState } from 'react';
import type { Agent, AgentRun, ConversationTurn } from '@z/shared';
import { api, errorText } from './api';
import { Attachments } from './Attachments';
import { Timestamp } from './ui';
import { triggers } from './work';

const roles = { user: '我', assistant: '助手', system: '系统', tool: '工具' };
const statusNames = {
  queued: '排队中', running: '执行中', awaiting_approval: '等你确认', succeeded: '已完成',
  cancelled: '已中止', failed: '执行失败', skipped_no_update: '无实质变化（已静默）',
};

function RunHistory({ runs }: { runs: AgentRun[] }) {
  const [expanded, setExpanded] = useState(false);
  return <section className="card agent-panel">
    <h2>最近执行</h2>
    {!runs.length && <p className="muted">还没有执行记录。</p>}
    {(expanded ? runs : runs.slice(0, 5)).map(run => <article key={run.id} className="agent-run">
      <div className="flex flex-wrap items-center gap-2">
        <strong>{triggers[run.triggerType]}</strong>
        <span className={'agent-badge ' + run.status}>{statusNames[run.status]}</span>
        <Timestamp iso={run.createdAt} className="muted" />
      </div>
      {run.currentStep && <p className="muted">{run.currentStep}</p>}
      {run.errorMessage && <p className="error">{run.errorMessage}</p>}
    </article>)}
    {runs.length > 5 && <button className="btn mt-3" onClick={() => setExpanded(!expanded)}>
      {expanded ? '收起' : '查看全部 ' + runs.length + ' 条记录'}
    </button>}
  </section>;
}

function Transcript({ turns }: { turns: ConversationTurn[] }) {
  const segments = new Map<number, ConversationTurn[]>();
  for (const turn of turns) {
    const group = segments.get(turn.segmentIndex);
    if (group) group.push(turn);
    else segments.set(turn.segmentIndex, [turn]);
  }
  return <section className="card agent-panel">
    <h2>对话记录</h2>
    {!turns.length && <p className="muted">还没有对话。给这位 Agent 留言，开始第一段对话。</p>}
    {Array.from(segments, ([index, messages]) => <section key={index}>
      <h3 className="agent-segment">第 {index} 段对话</h3>
      {messages.map(turn => <article className="agent-turn" key={turn.id}>
        <div className="flex items-center gap-2">
          <span className={'agent-badge ' + turn.role}>{roles[turn.role]}</span>
          <Timestamp iso={turn.createdAt} className="muted" />
        </div>
        <p className="whitespace-pre-wrap">{turn.content}</p>
        <Attachments attachments={turn.attachments} />
      </article>)}
    </section>)}
  </section>;
}

export function AgentConversation({ agent, runs }: { agent: Agent; runs: AgentRun[] }) {
  const [history, setHistory] = useState<{ turns: ConversationTurn[]; runs: AgentRun[] }>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const runState = runs.map(run => run.id + ':' + run.status).join(',');
  useEffect(() => {
    const controller = new AbortController();
    const base = '/api/agents/' + encodeURIComponent(agent.id);
    const options = { signal: controller.signal };
    setError('');
    Promise.all([
      api<ConversationTurn[]>(base + '/turns', options),
      api<AgentRun[]>(base + '/runs', options),
    ]).then(([turns, runs]) => {
      if (!controller.signal.aborted) setHistory({ turns, runs });
    }).catch(e => {
      if (!controller.signal.aborted) setError(errorText(e));
    });
    return () => controller.abort();
  }, [agent.id, agent.segmentIndex, agent.runtimeStatus, runState, retry]);

  const active = new Map(runs.map(run => [run.id, run]));
  return <div className="agent-stack">
    {error && <div className="card agent-panel">
      <p role="alert" className="error">{error}</p>
      <button className="btn" onClick={() => setRetry(value => value + 1)}>重试</button>
    </div>}
    {!history && !error && <p className="muted text-center" role="status">正在读取对话…</p>}
    {history && <>
      <RunHistory runs={history.runs.map(run => active.get(run.id) ?? run)} />
      <Transcript turns={history.turns} />
    </>}
  </div>;
}
