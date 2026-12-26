import { useEffect, useState, type FormEvent } from 'react';
import { GitBranch, History, ShieldAlert, Sparkles } from 'lucide-react';
import {
  CreateAgentInputSchema, PermissionModeSchema, UpdateAgentInputSchema, inferProviderId,
  type Agent, type CreateAgentInput, type ProviderId, type Skill,
} from '@z/shared';
import { api, errorText } from './api';
import { AgentIdentityFields, preventAgentSubmitOnEnter, type IdentityDraft } from './AgentIdentity';
import { AgentTaskFields, useAgentTasks } from './AgentTaskFields';
import { AgentAutonomousFields, useAgentAutonomous } from './AgentAutonomousFields';
import { ModelPicker, type ModelFields } from './ModelPicker';
import { Link } from './navigation';
import { agentToolLabel, Avatar, ModalExit, providerIconPath } from './ui';
import './agents.css';

interface CliSession {
  id: string;
  title: string;
  cwd?: string;
  updatedAt: string;
}

function SessionPicker({ type, onSelect }: {
  type: 'claude_code' | 'codex_cli';
  onSelect: (session?: CliSession) => void;
}) {
  const [sessions, setSessions] = useState<CliSession[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api<CliSession[]>('/api/cli-sessions?type=' + type, { signal: controller.signal })
      .then(setSessions).catch(e => {
        if (!controller.signal.aborted) setError(errorText(e));
      });
    return () => controller.abort();
  }, [type]);

  return <fieldset className="agent-sessions">
    <legend><History size={16} />本地历史会话</legend>
    {error ? <p className="error">读取失败，可直接新建会话。{error}</p>
      : !sessions ? <p className="muted">正在查找本地会话…</p>
      : sessions.length === 0 ? <p className="muted">没有找到历史会话，将新建对话。</p>
      : <>
        <label className="agent-check">
          <input type="radio" name="session" value="" defaultChecked onChange={() => onSelect()} />新建对话
        </label>
        <div className="agent-session-list">
          {sessions.map(session => <label className="agent-check" key={session.id}>
            <input type="radio" name="session" value={session.id} onChange={() => onSelect(session)} />
            <span>
              <strong>{session.title}</strong>
              <small className="muted">{session.cwd && session.cwd + ' · '}
                <time dateTime={session.updatedAt}>{new Date(session.updatedAt).toLocaleString('zh-CN')}</time>
              </small>
            </span>
          </label>)}
        </div>
      </>}
  </fieldset>;
}

type NewAgentDefaults = Omit<CreateAgentInput, 'workspacePath'> & { providerId: ProviderId; workspacePath?: string };

interface FormProps {
  agents?: Agent[];
  skills?: Skill[];
  initial: Agent | NewAgentDefaults;
  onSave: (input: CreateAgentInput) => Promise<void>;
  onBack?: () => void;
  onEdit?: () => void;
}

export function AgentForm({ initial, agents, skills = [], onSave, onBack, onEdit }: FormProps) {
  const editing = 'id' in initial;
  const { adapterType: type, adapterConfig: config } = initial;
  const providerId = editing ? inferProviderId(initial) : initial.providerId;
  const officialIcon = providerId ? providerIconPath(providerId) : undefined;
  const [identity, setIdentity] = useState<IdentityDraft>({});
  const [uploading, setUploading] = useState(false);
  const wslDistro = config?.wslDistro;
  const sessionType = editing || wslDistro ? undefined
    : providerId === 'codex' ? 'codex_cli' : providerId === 'claude_code' ? 'claude_code' : undefined;
  const [manualWorkspace, setManualWorkspace] = useState<string>();
  const [session, setSession] = useState<CliSession>();
  const workspace = session?.cwd ?? manualWorkspace ?? initial.workspacePath ?? '';
  const [isolationDraft, setIsolationDraft] = useState<boolean>();
  const internalPath = !!wslDistro && workspace.trim().startsWith('/');
  // Keep an existing checkout on a Windows drive mounted in WSL, even when the switch is locked.
  const worktreeEnabled = internalPath
    ? editing && initial.worktreeEnabled && isolationDraft !== false && /^\/mnt\/[a-zA-Z](?:\/|$)/.test(workspace.trim())
    : isolationDraft ?? initial.worktreeEnabled ?? false;
  const creatingBranch = worktreeEnabled && (!editing || !initial.worktreeEnabled);
  const [permission, setPermission] = useState(initial.permissionMode ?? 'full_access');
  const [skillIdsDraft, setSkillIdsDraft] = useState<string[]>();
  const skillIds = (skillIdsDraft ?? initial.skillIds ?? []).filter(id => skills.some(skill => skill.id === id));
  const tasks = useAgentTasks(initial);
  const autonomous = useAgentAutonomous(initial);
  const [modelDraft, setModelDraft] = useState<ModelFields>({});
  const { model, reasoningEffort, serviceTier } = { ...config, ...modelDraft };
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  function changed() {
    onEdit?.();
    setSaved(false);
    setError('');
  }

  function updateModel(changes: ModelFields) {
    setModelDraft(current => ({ ...current, ...changes }));
    changed();
  }

  function skillsChanged(ids: string[]) {
    const saved = initial.skillIds ?? [];
    return ids.length !== saved.length || ids.some(id => !saved.includes(id));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || uploading) return;
    const data = new FormData(event.currentTarget);
    const read = (name: string) => String(data.get(name) ?? '').trim();
    const invalid = tasks.validate() ?? autonomous.validate();
    if (invalid) {
      setError(invalid);
      return;
    }
    const submitSkills = editing ? skillIdsDraft !== undefined && skillsChanged(skillIds) : skillIds.length > 0;
    // Only submit editable fields. In particular, never replay a stale session after rollover.
    const fields: CreateAgentInput = {
      adapterType: type, displayName: read('displayName'), avatar: read('avatar'),
      bio: read('bio'), ...tasks.input, ...autonomous.input,
      workspacePath: workspace.trim(), permissionMode: permission,
      ...(submitSkills && { skillIds }),
      ...(sessionType && { sessionRef: read('session') || null }),
      ...(providerId && { adapterConfig: { providerId, wslDistro, model: model?.trim(), reasoningEffort, serviceTier } }),
      ...((!editing || isolationDraft !== undefined || workspace.trim() !== initial.workspacePath)
        && { worktreeEnabled }),
      ...(creatingBranch && { worktreeBranch: read('worktreeBranch') || undefined }),
    };
    // Older unrecognized tools can keep their saved binding while editing ordinary fields.
    const input = editing && !providerId
      ? UpdateAgentInputSchema.safeParse(fields) : CreateAgentInputSchema.safeParse(fields);
    if (!input.success) {
      const field = input.error.issues[0]?.path[0];
      setError(field === 'worktreeBranch' ? '分支名无效，请使用合法的 Git 分支名，或留空自动生成。'
        : input.error.issues[0]?.path[1] === 'model' ? '模型名称无效，请填写 1 至 200 个字符，不能以短横线开头。'
        : field === 'workspacePath' ? '请填写工作目录。'
        : '请检查必填项，内容不能只有空格。');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave(fields);
      tasks.reset();
      autonomous.reset();
      setIdentity({});
      setManualWorkspace(undefined);
      setIsolationDraft(undefined);
      setSkillIdsDraft(undefined);
      setModelDraft({});
      setSaved(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  return <form className="agent-form" onSubmit={save} onKeyDown={preventAgentSubmitOnEnter}
    onInvalid={() => setError(autonomous.validate() ?? '')} onChange={event => {
      if (event.target instanceof HTMLInputElement && event.target.type === 'search') return;
      changed();
    }}>
    <fieldset className="agent-stack" disabled={saving}>
      <div className="provider-binding">
        <Avatar avatar={officialIcon ?? initial.avatar ?? '🌱'} size={40} />
        <div>
          <small className="muted">本地工具</small>
          <strong>{agentToolLabel(initial)}</strong>
        </div>
      </div>
      <AgentIdentityFields agent={editing ? initial : undefined} agents={agents}
        value={{ ...initial, ...identity }} defaultAvatar={officialIcon ?? '🤖'} onUploading={setUploading}
        onChange={fields => {
          setIdentity(current => ({ ...current, ...fields }));
          changed();
        }} />
      {providerId
        ? <ModelPicker providerId={providerId} wslDistro={wslDistro}
            value={{ model, reasoningEffort, serviceTier }} onChange={updateModel} />
        : <p className="muted">未识别出绑定的本地工具，保存时会保留原有模型设置。</p>}
      <div>
        <label className="field">工作目录
          <input required value={workspace} readOnly={!!session?.cwd} onChange={e => setManualWorkspace(e.target.value)}
            placeholder="例如 E:\项目\Z" spellCheck={false} />
        </label>
        {wslDistro && <p className="muted mt-2">支持 Windows 路径（如 E:\项目）或 WSL 内部路径（如 /home/user/proj）</p>}
      </div>
      <section className="agent-schedule">
        <label className="agent-check"><GitBranch size={17} />启用独立 Git Worktree 分支目录
          <input className="ml-auto" type="checkbox" checked={worktreeEnabled} disabled={!!session || internalPath}
            onChange={e => setIsolationDraft(e.target.checked)} />
        </label>
        <p className="muted">{internalPath && worktreeEnabled ? '已保留挂载目录上的 Worktree，可在下方的工作区卡片中清理。'
          : internalPath ? 'WSL 内部路径暂不支持自动 Worktree'
          : session ? '导入已有会话需沿用原工作目录，新建对话可开启独立 Worktree。'
          : '为这个 Agent 创建独立分支和目录，避免多个 Agent 同时修改同一份文件。'}</p>
        {creatingBranch && <label className="field mt-3">分支名（选填）
          <input name="worktreeBranch" maxLength={120} placeholder="留空自动生成 z/..."
            autoCapitalize="off" spellCheck={false} defaultValue={initial.worktreeBranch ?? ''} />
        </label>}
        {editing && initial.worktreeEnabled && <p className="muted mt-2">
          关闭隔离或切换目录前，需提交并合并改动。也可在下方的工作区卡片中清理。
        </p>}
        {editing && creatingBranch && initial.sessionRef && <p className="muted mt-2">
          切换到独立目录后将开启新对话，原对话记录会保留。
        </p>}
      </section>
      {sessionType && <SessionPicker type={sessionType} onSelect={selected => {
        setSession(selected);
        if (selected) setIsolationDraft(false);
      }} />}
      <label className="field">执行权限
        <select value={permission} onChange={e => setPermission(PermissionModeSchema.parse(e.target.value))}>
          <option value="safe_approval">安全审批模式</option>
          <option value="trust_workspace">工作区信任模式</option>
          <option value="full_access">完全访问模式</option>
        </select>
      </label>
      {permission === 'safe_approval'
        ? <p className="muted">先只读分析，修改前由你审批方案。</p>
        : <p className="agent-warning"><ShieldAlert size={18} />{permission === 'full_access'
          ? 'Agent 可直接执行本机命令并读写工作区以外的文件，无需审批。'
          : 'Agent 可直接修改工作区文件并执行命令。请只对可信的项目开启。'}</p>}
      <fieldset className="agent-schedule skill-picker">
        <legend>
          <Sparkles size={16} aria-hidden="true" />常驻技能包
          {skillIds.length > 0 && <span className="muted">已选 {skillIds.length} 个</span>}
          <Link href="/skills" target="_blank" rel="noopener" title="在新标签页中管理技能包">管理技能包</Link>
        </legend>
        {skills.length === 0 ? <p className="muted">还没有技能包，可先到「技能包」页面添加。</p>
          : <div>{skills.map(skill => <label className="agent-check" key={skill.id}>
            <span className="min-w-0">
              <strong>{skill.name}</strong> <code>/{skill.slug}</code>
              {skill.sourceMissing && <span className="agent-badge missing">文件缺失</span>}
              {skill.description && <small className="muted block truncate" title={skill.description}>{skill.description}</small>}
            </span>
            <input type="checkbox" className="ml-auto" checked={skillIds.includes(skill.id)} onChange={e => {
              const next = e.target.checked ? [...skillIds, skill.id] : skillIds.filter(id => id !== skill.id);
              setSkillIdsDraft(skillsChanged(next) ? next : undefined);
            }} />
          </label>)}</div>}
      </fieldset>
      <AgentTaskFields value={tasks.value} archived={editing && initial.lifecycleStatus === 'archived'}
        onChange={fields => { tasks.change(fields); changed(); }} />
      <AgentAutonomousFields value={autonomous.value} archived={editing && initial.lifecycleStatus === 'archived'}
        onChange={fields => { autonomous.change(fields); changed(); }} />
      {error && <p className="error" role="alert">{error}</p>}
      <div className="flex items-center justify-end gap-3">
        {onBack && <ModalExit className="btn mr-auto" onExit={onBack}>上一步</ModalExit>}
        {editing && saved && <span role="status" className="muted">设置已保存</span>}
        <button type="submit" className="btn primary" disabled={uploading}>{saving ? '保存中…' : editing ? '保存设置' : '创建 Agent'}</button>
      </div>
    </fieldset>
  </form>;
}
