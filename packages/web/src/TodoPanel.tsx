import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Check, ChevronRight, Plus, Trash2, X } from 'lucide-react';
import type { SseEvent, Todo } from '@z/shared';
import { api, patch, post } from './api';
import { useCardAction } from './useCardAction';
import './todos.css';

interface Props {
  items?: Todo[];
  loading: boolean;
  onEvent: (event: SseEvent) => void;
  retry: () => void;
}

function TodoEditor({ initial = '', save, cancel }: {
  initial?: string; save: (text: string) => Promise<void>; cancel?: () => void;
}) {
  const [text, setText] = useState(initial);
  const { pending, error, execute } = useCardAction();
  const input = useRef<HTMLInputElement>(null);
  const label = cancel ? '保存修改' : '添加待办';
  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !text.trim()) return;
    void execute(async () => {
      await save(text.trim());
      if (cancel) cancel();
      else {
        setText('');
        input.current?.focus();
      }
    });
  }
  return <form className="todo-editor" onSubmit={submit}>
    <input ref={input} aria-label={cancel ? '编辑待办' : '新待办事项'} placeholder="添加待办事项"
      value={text} maxLength={200} autoFocus={!!cancel} readOnly={pending} onChange={e => setText(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Escape' && cancel && !pending && !e.nativeEvent.isComposing) {
          e.preventDefault();
          cancel();
        }
      }} />
    {cancel && <button type="button" disabled={pending} aria-label="取消编辑" onClick={cancel}><X size={16} /></button>}
    <button type="submit" aria-label={label} title={label} disabled={pending || !text.trim()}>
      {cancel ? <Check size={17} /> : <Plus size={18} />}
    </button>
    {error && <p role="alert" className="error">{error}</p>}
  </form>;
}

function TodoRow({ item, save }: { item: Todo; save: (request: Promise<Todo[]>) => Promise<void> }) {
  const [mode, setMode] = useState<'edit' | 'delete'>();
  const { pending, error, execute } = useCardAction();
  const path = '/api/todos/' + encodeURIComponent(item.id);
  const cancel = () => setMode(undefined);
  return <li>
    {mode === 'edit' ? <TodoEditor initial={item.text} cancel={cancel}
      save={text => save(patch(path, { text }))} /> : <div className="todo-row">
      <input type="checkbox" aria-label={item.text} checked={item.done} disabled={pending}
        onChange={e => {
          const done = e.target.checked;
          void execute(() => save(patch(path, { done })));
        }} />
      <button className="todo-text" title="编辑待办" disabled={pending}
        onClick={() => setMode('edit')}>{item.text}</button>
      <button className="todo-remove" aria-label={'删除 ' + item.text} title="删除" disabled={pending}
        onClick={() => setMode('delete')}><Trash2 size={15} /></button>
    </div>}
    {mode === 'delete' && <div className="todo-confirm">
      <button type="button" disabled={pending} onClick={cancel}>取消</button>
      <button type="button" disabled={pending}
        onClick={() => execute(() => save(api(path, { method: 'DELETE' })))}>确认删除</button>
    </div>}
    {error && <p role="alert" className="error">{error}</p>}
  </li>;
}

export function TodoPanel({ items, loading, onEvent, retry }: Props) {
  const latest = useRef(items);
  useLayoutEffect(() => { latest.current = items; }, [items]);
  async function save(request: Promise<Todo[]>) {
    const data = await request;
    // An earlier HTTP response must not replace a more recent streamed list.
    if (latest.current === items) onEvent({ type: 'todos.updated', data });
  }
  if (loading) return <p className="muted">正在读取…</p>;
  if (!items) return <p className="muted">待办加载失败 <button className="text-blue-600" onClick={retry}>重试</button></p>;
  const active = items.filter(item => !item.done);
  const completed = items.filter(item => item.done);
  const row = (item: Todo) => <TodoRow key={item.id} item={item} save={save} />;
  return <div className="todo-panel">
    <TodoEditor save={text => save(post('/api/todos', { text }))} />
    {active.length > 0 && <ul>{active.map(row)}</ul>}
    {completed.length > 0 && <details>
      <summary><ChevronRight size={14} />已完成 {completed.length}</summary>
      <ul>{completed.map(row)}</ul>
    </details>}
  </div>;
}
