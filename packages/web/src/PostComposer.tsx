import { useState } from 'react';
import { LockKeyhole, Send } from 'lucide-react';
import { extractMentions, indexAgentHandles, type Agent, type Comment, type Post, type Skill, type SseEvent } from '@z/shared';
import { errorText, post } from './api';
import { useComposerFiles, useComposerPicker } from './composerFields';

interface Props {
  agents: Agent[];
  skills?: Skill[];
  onEvent: (event: SseEvent) => void;
  priorityAgentIds?: string[];
  initialBody?: string;
  postId?: string;
  parentCommentId?: string;
  replyTo?: string;
  onSent?: () => void;
}

export function PostComposer({
  agents, skills = [], onEvent, priorityAgentIds, initialBody = '', postId, parentCommentId, replyTo, onSent,
}: Props) {
  const [body, setBody] = useState(initialBody);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const { files, upload, uploading, previews, uploadButton, clearFiles } = useComposerFiles(sending, setError);
  const picker = useComposerPicker({ body, setBody, disabled: sending, agents, priorityAgentIds, skills });
  const handles = indexAgentHandles(agents);
  const mentioned = extractMentions(body, handles.keys());
  const implicit = postId && !mentioned.length ? replyTo : undefined;
  if (implicit) mentioned.push(implicit);
  const targets = new Set<string>();
  for (const handle of mentioned) {
    const agent = handles.get(handle);
    if (agent && agent.lifecycleStatus !== 'archived') targets.add(agent.handle);
  }
  function recipient() {
    if (uploading) return '附件上传中…';
    const hint = picker.invoked ? ' · 技能 ' + picker.invoked : '';
    if (!targets.size) return postId ? '仅评论' + hint : <><LockKeyhole size={13} />仅私密备忘{hint}</>;
    if (implicit && picker.invoked) return '将调用 ' + picker.invoked;
    return '将通知 @' + [...targets].join('、@') + hint;
  }

  const canSend = !sending && !uploading && Boolean(body.trim() || files.length);
  async function submit() {
    if (!canSend) return;
    setSending(true);
    setError('');
    const payload = { body: body.trim(), attachmentIds: files.map(f => f.id) };
    try {
      if (postId) {
        const data = await post<Comment>('/api/posts/' + encodeURIComponent(postId) + '/comments', { ...payload, parentCommentId });
        onEvent({ type: 'comment.created', data });
      } else {
        onEvent({ type: 'post.created', data: await post<Post>('/api/posts', payload) });
      }
      setBody(initialBody);
      picker.dismiss();
      clearFiles();
      onSent?.();
    } catch (e) { setError(errorText(e)); }
    finally { setSending(false); }
  }

  return <form className={'composer' + (postId ? ' reply' : '') + (dragging ? ' dragging' : '')}
    onDragOver={event => { event.preventDefault(); setDragging(true); }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={event => {
      event.preventDefault();
      setDragging(false);
      void upload(Array.from(event.dataTransfer.files));
    }} onSubmit={e => { e.preventDefault(); void submit(); }}>
    <div className="relative">
      <textarea ref={picker.input} {...picker.fieldProps} rows={1} autoFocus={Boolean(postId)} disabled={sending}
        aria-label={postId ? '写评论' : '写动态'} value={body}
        placeholder={postId ? '写下评论，也可以 @其他 Agent…' : '记一条备忘，或 @某个 Agent 派活…（支持粘贴截图）'}
        onKeyDown={event => {
          if (picker.handleKey(event)) return;
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
        onPaste={e => {
          const images = Array.from(e.clipboardData.files).filter(file => file.type.startsWith('image/'));
          if (images.length) { e.preventDefault(); void upload(images); }
        }} />
      {picker.suggestions}
    </div>
    {previews}
    {error && <p role="alert" className="error">{error}</p>}
    <div className="composer-bar">
      {uploadButton}
      {picker.buttons}
      <span className={'recipient ' + (targets.size ? 'addressed' : '')} aria-live="polite">{recipient()}</span>
      <button className="btn primary" disabled={!canSend}><Send size={16} />{sending ? '发送中…' : postId ? '发送' : '发布'}</button>
    </div>
  </form>;
}
