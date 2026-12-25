import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type TextareaHTMLAttributes } from 'react';
import { extractMentions, extractSkillInvocations, type Agent, type Attachment, type Skill } from '@z/shared';
import { AtSign, FileText, Paperclip, Sparkles, X } from 'lucide-react';
import { agentNameMatcher } from './agentNames';
import { api, errorText } from './api';
import { canPreview } from './Attachments';
import { Avatar } from './ui';

function useDraftInput(body: string) {
  const input = useRef<HTMLTextAreaElement>(null);
  const resize = useCallback(() => {
    const field = input.current!;
    field.style.height = 'auto';
    field.style.height = field.scrollHeight + 'px';
  }, []);
  useLayoutEffect(resize, [body, resize]);
  useLayoutEffect(() => {
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [resize]);
  return input;
}

function mentionAt(body: string, caret: number) {
  const token = body.slice(0, caret).match(/@([\w\p{Script=Han}]*)$/u);
  if (!token || token.index === undefined) return;
  const start = token.index;
  if (!extractMentions(body.slice(0, start) + '@_', ['_']).length) return;
  return { start, query: token[1]! };
}

const skillBoundary = /[\w@+%#./?&=:-]/;

export function skillAt(body: string, caret: number) {
  const token = body.slice(0, caret).match(/\/([a-z0-9\p{Script=Han}_-]*)$/iu);
  if (!token || token.index === undefined) return;
  const start = token.index;
  if (start > 0 && skillBoundary.test(body[start - 1]!)) return;
  const prefix = body.slice(0, start).replaceAll('/', ' ');
  if (!extractSkillInvocations(prefix + '/x', ['x']).length) return;
  return { start, query: token[1]!.toLowerCase() };
}

export function filterSkills(skills: Skill[], query: string) {
  const term = query.toLowerCase();
  if (!term) return skills;
  const matches: Skill[] = [];
  for (const skill of skills) {
    const slug = skill.slug.toLowerCase();
    if (slug === term) matches.unshift(skill);
    else if (slug.includes(term) || skill.name.toLowerCase().includes(term) || skill.description.toLowerCase().includes(term)) {
      matches.push(skill);
    }
  }
  return matches;
}

export function SkillSuggestions({ listId, skills, selected, onSelect }: {
  listId: string; skills: Skill[]; selected: number; onSelect: (skill: Skill) => void;
}) {
  return <div role="listbox" id={listId} aria-label="选择要调用的技能包" className="suggestions skill-suggestions">
    {skills.map((skill, i) => <button type="button" tabIndex={-1} key={skill.id} id={listId + i}
      role="option" aria-selected={i === selected} onMouseDown={e => e.preventDefault()} onClick={() => onSelect(skill)}>
      <Sparkles size={18} />
      <span className="skill-option">
        <span><strong>{skill.name}</strong><code className="muted">/{skill.slug}</code></span>
        {skill.description && <small className="muted">{skill.description}</small>}
      </span>
      {skill.sourceMissing && <small className="skill-warning">文件缺失</small>}
    </button>)}
  </div>;
}

export function useComposerPicker({ body, setBody, disabled, skills, agents, priorityAgentIds }: {
  body: string; setBody: (value: string) => void; disabled: boolean; skills: Skill[];
  agents?: Agent[]; priorityAgentIds?: string[];
}) {
  const input = useDraftInput(body);
  const listId = useId();
  const [cursor, setCursor] = useState(-1);
  const [selected, setSelected] = useState(0);
  const caretAfterEdit = useRef<number | null>(null);
  const editing = cursor >= 0 && !disabled;
  const mention = editing && agents ? mentionAt(body, cursor) : undefined;
  const token = editing && !mention && skills.length ? skillAt(body, cursor) : undefined;
  const people = mention && agents
    ? agents.filter(a => a.lifecycleStatus !== 'archived').filter(agentNameMatcher(mention.query)) : [];
  if (priorityAgentIds?.length && people.length > 1) {
    const members = new Set(priorityAgentIds);
    people.sort((a, b) => Number(members.has(b.id)) - Number(members.has(a.id)));
  }
  const matches = token ? filterSkills(skills, token.query) : [];
  const count = people.length || matches.length;
  const active = selected < count ? selected : 0;
  const invoked = extractSkillInvocations(body, skills.map(s => s.slug)).map(slug => '/' + slug).join('、');

  useLayoutEffect(() => {
    const field = input.current!;
    if (caretAfterEdit.current !== null) {
      field.focus();
      field.setSelectionRange(caretAfterEdit.current, caretAfterEdit.current);
      caretAfterEdit.current = null;
    }
  }, [body, cursor, input]);

  function insert(start: number, end: number, value: string) {
    const caret = start + value.length;
    caretAfterEdit.current = caret;
    setBody(body.slice(0, start) + value + body.slice(end));
    setCursor(caret);
    setSelected(0);
  }

  function trigger(symbol: '@' | '/') {
    const { selectionStart: start, selectionEnd: end } = input.current!;
    const boundary = symbol === '@' ? /[\w@+%-]/ : skillBoundary;
    insert(start, end, start > 0 && boundary.test(body[start - 1]!) ? ' ' + symbol : symbol);
  }

  function selectAgent(agent: Agent) {
    if (mention) insert(mention.start, cursor, '@' + agent.handle + ' ');
  }

  function selectSkill(skill: Skill) {
    if (token) insert(token.start, cursor, '/' + skill.slug + ' ');
  }

  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return true;
    if (!count) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const next = (active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
      setSelected(next);
      document.getElementById(listId + next)?.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'Escape') setCursor(-1);
    else if (event.key === 'Enter') {
      if (mention) selectAgent(people[active]!);
      else selectSkill(matches[active]!);
    } else return false;
    event.preventDefault();
    return true;
  }

  const fieldProps: TextareaHTMLAttributes<HTMLTextAreaElement> = {
    'aria-autocomplete': 'list',
    'aria-controls': count ? listId : undefined,
    'aria-activedescendant': count ? listId + active : undefined,
    onChange: e => { setBody(e.target.value); setCursor(e.target.selectionStart); setSelected(0); },
    onSelect: e => setCursor(e.currentTarget.selectionStart),
    onBlur: () => setCursor(-1),
  };
  const suggestions = people.length ? <div role="listbox" id={listId} aria-label="选择要通知的 Agent" className="suggestions">
    {people.map((a, i) => <button type="button" tabIndex={-1} key={a.id} id={listId + i}
      role="option" aria-selected={i === active} onMouseDown={e => e.preventDefault()} onClick={() => selectAgent(a)}>
      <Avatar avatar={a.avatar} size={30} /><strong>{a.displayName}</strong><span className="muted">@{a.handle}</span>
    </button>)}
  </div> : matches.length > 0 && <SkillSuggestions listId={listId} skills={matches} selected={active} onSelect={selectSkill} />;
  const buttons = <>
    {agents && <button type="button" className="icon-btn" title="提及 Agent" aria-label="提及 Agent"
      disabled={disabled} onClick={() => trigger('@')}><AtSign size={19} /></button>}
    <button type="button" className="icon-btn" title="调用技能包" aria-label="调用技能包"
      disabled={disabled} onClick={() => trigger('/')}><Sparkles size={19} /></button>
  </>;
  return { input, fieldProps, handleKey, suggestions, buttons, invoked, dismiss: () => setCursor(-1) };
}

export interface ComposerUploads {
  files: Pick<Attachment, 'id' | 'originalName' | 'mimeType' | 'isImage' | 'url'>[];
  uploading: number;
}

export function useComposerFiles(disabled: boolean, setError: (error: string) => void, draft?: {
  state: ComposerUploads;
  update: (edit: (current: ComposerUploads) => Partial<ComposerUploads>) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [local, setLocal] = useState<ComposerUploads>({ files: [], uploading: 0 });
  const { files, uploading } = draft?.state ?? local;
  const update = draft?.update ?? (edit => setLocal(current => ({ ...current, ...edit(current) })));

  async function upload(list: File[]) {
    if (disabled || !list.length) return;
    setError('');
    update(current => ({ uploading: current.uploading + 1 }));
    try {
      for (const file of list) {
        const data = new FormData();
        data.append('file', file);
        try {
          const item = await api<Attachment>('/api/uploads', { method: 'POST', body: data });
          update(current => ({ files: [...current.files, item] }));
        } catch (e) { setError(file.name + ' 上传失败。' + errorText(e)); }
      }
    } finally { update(current => ({ uploading: current.uploading - 1 })); }
  }

  const previews = files.length > 0 && <ul className="file-previews">{files.map(file => <li key={file.id}>
    {canPreview(file) ? <img src={file.url} alt={file.originalName} /> : <><FileText size={16} /><span>{file.originalName}</span></>}
    <button type="button" className="icon-btn" disabled={disabled} aria-label={'移除 ' + file.originalName}
      onClick={() => update(current => ({ files: current.files.filter(f => f.id !== file.id) }))}><X size={16} /></button>
  </li>)}</ul>;
  const uploadButton = <>
    <input hidden type="file" multiple ref={picker} disabled={disabled} aria-label="选择文件" onChange={event => {
      void upload(Array.from(event.target.files ?? []));
      event.target.value = '';
    }} />
    <button type="button" className="icon-btn" title="上传图片或文件" aria-label="上传图片或文件"
      disabled={disabled} onClick={() => picker.current?.click()}><Paperclip size={19} /></button>
  </>;
  return { files, upload, uploading, previews, uploadButton, clearFiles: () => update(() => ({ files: [] })) };
}
