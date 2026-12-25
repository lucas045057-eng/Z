import { useEffect, useState } from 'react';
import { ChevronDown, FileDiff, GitBranch, RefreshCw, Trash2 } from 'lucide-react';
import type { Agent, WorktreeStatus } from '@z/shared';
import { api, ApiError, errorText, post } from './api';
import { Diff } from './Diff';
import { CopyButton } from './ui';

function WorktreePills({ status }: { status: WorktreeStatus }) {
  if (!status.exists) return <span className="agent-badge failed">目录缺失</span>;
  return <>
    {status.dirtyFilesCount > 0
      ? <span className="agent-badge awaiting_approval">{status.dirtyFilesCount} 个未提交改动</span>
      : <span className="agent-badge succeeded">工作区干净</span>}
    {status.aheadCount > 0 && <span className="agent-badge assistant">领先基准 {status.aheadCount} 个提交</span>}
    {!status.merged && status.aheadCount === 0 && <span className="agent-badge awaiting_approval">无法确认合并状态</span>}
  </>;
}

function MergeCommand({ branch }: { branch: string }) {
  // Git accepts shell metacharacters in refs. Use a literal PowerShell argument when necessary.
  const plain = /^[\p{L}\p{N}._/-]+$/u.test(branch);
  const command = 'git merge ' + (plain ? branch : "'" + branch.replace(/['‘’‚‛]/g, "$&$&") + "'");
  return <div>
    <p className="muted text-sm mb-2">在原仓库切换到目标分支后{plain ? '运行' : '用 PowerShell 运行'}，仅合并已提交的改动。</p>
    <div className="worktree-line">
      <code>{command}</code><CopyButton text={command} label="复制合并命令" />
    </div>
  </div>;
}

export function WorktreeCard({ agent, onAgent }: { agent: Agent; onAgent: (agent: Agent) => void }) {
  const path = '/api/agents/' + encodeURIComponent(agent.id) + '/worktree';
  const [status, setStatus] = useState<WorktreeStatus>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [unsafe, setUnsafe] = useState(false);
  const [force, setForce] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError('');
    setUnsafe(false);
    setForce(false);
    api<WorktreeStatus>(path, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setStatus(data); })
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [path, refresh]);

  async function cleanup() {
    setBusy(true);
    setError('');
    try {
      onAgent(await post<Agent>(path + '/cleanup', { force, deleteBranch }));
    } catch (e) {
      setError(errorText(e));
      setUnsafe(e instanceof ApiError && e.status === 409 && e.code === 'WORKTREE_UNSAFE');
      setForce(false);
    } finally {
      setBusy(false);
    }
  }

  return <section className="card agent-panel agent-stack" aria-busy={busy}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="flex items-center gap-2"><GitBranch size={18} />Git Worktree 隔离工作区</h2>
      <button className="btn" disabled={busy} onClick={() => setRefresh(refresh + 1)}>
        <RefreshCw size={15} />刷新
      </button>
    </div>
    {!status && busy && <p className="muted" role="status">正在读取工作区…</p>}
    {status && <>
      <div className="flex flex-wrap items-center gap-2">
        <code className="text-sm mr-1">{status.branch} ← {status.baseRef}</code>
        <WorktreePills status={status} />
      </div>
      {status.worktreePath && <div className="worktree-line">
        <code>{status.worktreePath}</code><CopyButton text={status.worktreePath} label="复制目录" />
      </div>}
      {status.branch && <MergeCommand branch={status.branch} />}
      {(status.diff || status.diffStat) && <div className="moment-evidence">
        <button aria-expanded={open} onClick={() => setOpen(!open)}>
          <FileDiff size={15} />分支差异<ChevronDown size={15} />
        </button>
        {open && <div className="moment-proof">
          {status.diffStat && <pre>{status.diffStat}</pre>}
          {status.diff && <Diff value={status.diff} />}
        </div>}
      </div>}
    </>}
    {unsafe ? <div className="agent-warning" role="alert">
      <div>
        <p>{error}</p>
        <label className="agent-check"><input type="checkbox" disabled={busy} checked={force}
          onChange={e => setForce(e.target.checked)} />
          确认强制清理，丢弃未提交改动{deleteBranch && '并删除分支及未合并提交'}
        </label>
      </div>
    </div> : error && <p className="error" role="alert">{error}</p>}
    {status && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-3">
      <label className="agent-check">
        <input type="checkbox" checked={deleteBranch} disabled={busy}
          onChange={e => { setDeleteBranch(e.target.checked); setForce(false); }} />同时删除分支
      </label>
      <button className="btn danger" disabled={busy || (unsafe && !force)} onClick={cleanup}>
        <Trash2 size={15} />{unsafe ? '强制清理 Worktree' : '清理 Worktree'}
      </button>
    </div>}
  </section>;
}
