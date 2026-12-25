import { useLayoutEffect, useRef, useState } from 'react';
import { parseSkillMarkdown, UpdateSkillInputSchema, type Agent, type InspectedSkill, type Skill,
  type SseEvent, type UpdateSkillInput } from '@z/shared';
import { FileUp, Pencil, Plus, Trash2 } from 'lucide-react';
import { api, errorText, patch, post } from './api';
import { EmptyState } from './EmptyState';
import { Avatar, CopyButton, Modal } from './ui';
import './lists.css';
import './skills.css';

const endpoint = (id: string) => '/api/skills/' + encodeURIComponent(id);

interface Props {
  skills: Skill[];
  agents: Agent[];
  isLoopback: boolean;
  onEvent: (event: SseEvent) => void;
}

interface EditorProps {
  skill?: Skill;
  isLoopback: boolean;
  onClose: () => void;
  onSave: (input: UpdateSkillInput) => Promise<void>;
}

function SkillEditor({ skill, isLoopback, onClose, onSave }: EditorProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [pathDraft, setPathDraft] = useState<string>();
  const [preview, setPreview] = useState<InspectedSkill>();
  const [manual, setManual] = useState<UpdateSkillInput>({});
  const [imported, setImported] = useState<UpdateSkillInput>({});
  const changes = importing ? imported : manual;
  const setChanges = importing ? setImported : setManual;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const { name = '', slug = '', description = '', content = '', sourceMode = 'inline' } = {
    ...(importing ? preview : skill), ...changes,
  };
  const path = pathDraft ?? skill?.sourcePath ?? '';
  const linked = sourceMode === 'linked';
  const showFields = !importing || (isLoopback && Boolean(preview));
  const dirty = Object.keys(manual).length > 0 || pathDraft !== undefined;
  const identifier = slug.trim().replace(/^\//, '');
  const overLimit = !linked && content.length > 200_000;
  const valid = showFields && !overLimit && name.trim() && (!skill || (dirty && identifier))
    && (linked ? path.trim() : content.trim());

  async function run(action: () => Promise<void>) {
    if (pending) return;
    setPending(true);
    setError('');
    try { await action(); }
    catch (e) { setError(errorText(e)); }
    finally { setPending(false); }
  }

  async function fill(file: File) {
    if (file.size > 256 * 1024) throw new Error('技能文件过大，上限 256 KiB。');
    if (!/\.(md|markdown|txt)$/i.test(file.name)) throw new Error('请选择 .md、.markdown 或 .txt 文件。');
    const parsed = parseSkillMarkdown(await file.text());
    setChanges({ ...changes, name: (parsed.name || file.name.replace(/\.[^.]+$/, '')).slice(0, 60),
      description: (parsed.description ?? '').slice(0, 300), content: parsed.content });
  }

  async function inspect(convert = false) {
    if (!isLoopback || !path.trim()) return;
    const result = await post<InspectedSkill>('/api/skills/inspect-path', { path: path.trim() });
    setPreview(result);
    if (convert) setChanges({ ...changes, sourceMode: 'inline', content: result.content });
    else if (importing) setChanges({});
  }

  function save() {
    const input: UpdateSkillInput = skill ? { ...changes } : {
      name, slug, description, sourceMode, ...(linked ? { sourcePath: preview?.resolvedPath } : { content }),
    };
    if (input.name !== undefined) input.name = name.trim();
    if (input.slug !== undefined) input.slug = slug.trim() ? identifier : undefined;
    if (skill && linked && isLoopback && pathDraft !== undefined) input.sourcePath = path.trim();
    const result = UpdateSkillInputSchema.safeParse(input);
    if (!result.success) throw new Error(result.error.issues[0]?.message);
    return onSave(result.data);
  }

  return <Modal title={skill ? '编辑技能包' : '添加技能包'} onClose={onClose} busy={pending} unsaved={dirty}>
    <form onSubmit={event => {
      event.preventDefault();
      if (valid) void run(save);
    }}>
      <fieldset className="list-editor skill-editor" disabled={pending}>
        {!skill && <div className="skill-modes" role="group" aria-label="添加方式">
          <button type="button" aria-pressed={!importing} onClick={() => { setImporting(false); setError(''); }}>手动新建</button>
          <button type="button" aria-pressed={importing} onClick={() => { setImporting(true); setError(''); }}>从本机路径导入</button>
        </div>}
        {!skill && !importing && <>
          <input ref={fileInput} type="file" hidden aria-label="选择技能文件" accept=".md,.markdown,.txt"
            onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void run(() => fill(file));
            }} />
          <button type="button" className="btn self-start" onClick={() => fileInput.current?.click()}>
            <FileUp size={16} />从文件填充 (.md)
          </button>
        </>}
        {importing && !isLoopback && <p className="muted">
          仅在电脑本机支持读取本机路径，局域网设备可使用「手动新建」里的「从文件填充 (.md)」。
        </p>}
        {((importing && isLoopback) || linked) && <>
          <div className="skill-path">
            <label className="field">本机路径
              <input value={path} readOnly={!isLoopback} maxLength={1000} placeholder="例如 C:\Users\you\.agents\skills\my-skill"
                onChange={event => { setPathDraft(event.target.value); setPreview(undefined); setError(''); }} />
            </label>
            {isLoopback && <button className="btn" disabled={!path.trim()} type="button" onClick={() => void run(() => inspect())}>
              {skill ? '重新读取预览' : '读取预览'}
            </button>}
          </div>
          {!isLoopback ? <p className="muted">仅在电脑本机可修改关联路径或转为独立副本。</p>
            : <p className="muted">填写 SKILL.md 文件路径，或它所在的文件夹路径。</p>}
          {preview && <div className="skill-preview">
            <p>{preview.resolvedPath}</p>
            {skill && <><p>{preview.name} <code>/{preview.slug}</code></p><p>{preview.description}</p></>}
            <details><summary>预览正文</summary><pre>{preview.content}</pre></details>
          </div>}
          {skill && isLoopback && <button type="button" className="btn self-start" disabled={!path.trim()}
            onClick={() => void run(() => inspect(true))}>转为 Z 内独立副本</button>}
        </>}
        {(importing || skill) && preview?.truncated && <p className="skill-warning">文件较长，预览和独立副本的正文已截断。</p>}
        {importing && showFields && <fieldset className="skill-source">
          <legend>导入方式</legend>
          <label><input type="radio" name="source" checked={!linked}
            onChange={() => setChanges({ ...changes, sourceMode: 'inline' })} />
            <span>拷贝导入到 Z<small>在 Z 中编辑副本，保留原文件。</small></span>
          </label>
          <label><input type="radio" name="source" checked={linked}
            onChange={() => setChanges({ ...changes, sourceMode: 'linked' })} />
            <span>关联原路径（自动同步）<small>每次调用时读取本机文件的最新内容。</small></span>
          </label>
        </fieldset>}
        {showFields && <>
          <label className="field">名称
            <input required maxLength={60} value={name} onChange={e => setChanges({ ...changes, name: e.target.value })} />
          </label>
          <label className="field">调用标识
            <input value={slug} required={Boolean(skill)} placeholder="留空自动生成，如 web-video" autoCapitalize="off"
              spellCheck={false} onChange={e => setChanges({ ...changes, slug: e.target.value })} />
          </label>
          <label className="field">简介
            <textarea rows={2} maxLength={300} placeholder="选填" value={description}
              onChange={e => setChanges({ ...changes, description: e.target.value })} />
          </label>
          {!linked && <label className="field">技能正文 (Markdown)
            <textarea className="skill-content" rows={7} required value={content}
              onChange={e => setChanges({ ...changes, content: e.target.value })} />
          </label>}
        </>}
        {showFields && overLimit && <p role="alert" className="error">技能正文不能超过 200000 个字符，请缩短后保存。</p>}
        {error && <p role="alert" className="error">{error}</p>}
        {showFields && <button className="btn primary self-end" disabled={!valid || pending}>保存</button>}
      </fieldset>
    </form>
  </Modal>;
}

export function SkillsPage({ skills, agents, isLoopback, onEvent }: Props) {
  const [editor, setEditor] = useState<{ id?: string }>();
  const [confirming, setConfirming] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const current = useRef<Skill[] | null>(skills);
  useLayoutEffect(() => {
    current.current = skills;
    return () => { current.current = null; };
  }, [skills]);
  const editing = skills.find(skill => skill.id === editor?.id);
  const byId = new Map(agents.map(agent => [agent.id, agent]));

  function openEditor(id?: string) {
    setError('');
    setConfirming(undefined);
    setEditor({ id });
  }

  async function refresh() {
    const before = current.current;
    if (!before) return;
    setPending(true);
    try {
      const data = await api<Skill[]>('/api/skills');
      if (current.current === before) onEvent({ type: 'skills.updated', data });
    } catch (e) { setError(errorText(e)); }
    finally { setPending(false); }
  }

  async function remove(id: string) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await api(endpoint(id), { method: 'DELETE' });
      setConfirming(undefined);
      await refresh();
    } catch (e) { setError(errorText(e)); }
    finally { setPending(false); }
  }

  return <section className="list-page">
    <header>
      <h1>技能包{skills.length > 0 && <small className="skill-count muted"> {skills.length}</small>}</h1>
      <button className="btn primary" disabled={pending} onClick={() => openEditor()}><Plus size={17} />添加技能包</button>
    </header>
    {error && <p role="alert" className="error">{error}</p>}
    {!skills.length && <div className="feed-sheet">
      <EmptyState kind="lists" title="还没有技能包">
        可以手动新建，或从本机的 SKILL.md 文件或文件夹导入。
      </EmptyState>
    </div>}
    {skills.map(skill => {
      const members = skill.agentIds.map(id => byId.get(id)).filter(agent => agent !== undefined);
      return <article key={skill.id} className="card skill-card list-card" aria-label={skill.name}>
        <div className="skill-title">
          <h2>{skill.name}</h2>
          <span className="skill-command">
            <code>/{skill.slug}</code>
            <CopyButton iconOnly text={'/' + skill.slug} label={'复制 /' + skill.slug} />
          </span>
          <span className="runtime">{skill.sourceMode === 'linked' ? '关联本机' : '内置'}</span>
          {skill.sourceMissing && <span className="runtime awaiting_approval">文件缺失</span>}
        </div>
        {skill.description && <p className="list-description">{skill.description}</p>}
        {skill.sourceMode === 'linked' && skill.sourcePath &&
          <p className="muted truncate text-xs mt-2" title={skill.sourcePath}>{skill.sourcePath}</p>}
        <div className="list-members">
          {members.slice(0, 5).map(agent => <Avatar key={agent.id} avatar={agent.avatar} size={28} />)}
          <span>{skill.agentIds.length ? '已装备 ' + skill.agentIds.length + ' 位 Agent' : '未装备'}</span>
        </div>
        {confirming === skill.id ? <div className="list-confirm">
          <p>删除这个技能包？已装备它的 Agent 会自动卸下。</p>
          <button className="btn" disabled={pending} onClick={() => setConfirming(undefined)}>取消</button>
          <button className="btn danger" disabled={pending} onClick={() => void remove(skill.id)}>确认删除</button>
        </div> : <div className="list-actions">
          <button className="list-edit" disabled={pending} onClick={() => openEditor(skill.id)}><Pencil size={15} />编辑</button>
          <button className="list-delete" disabled={pending} onClick={() => setConfirming(skill.id)}><Trash2 size={15} />删除</button>
        </div>}
      </article>;
    })}
    {editor && (!editor.id || editing) && <SkillEditor skill={editing} isLoopback={isLoopback}
      onClose={() => setEditor(undefined)} onSave={async input => {
        if (editing) await patch(endpoint(editing.id), input);
        else await post('/api/skills', input);
        setEditor(undefined);
        await refresh();
      }} />}
  </section>;
}
