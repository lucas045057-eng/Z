import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Archive, Link2, MapPin, Pencil } from 'lucide-react';
import {
  HumanProfileSchema, type Agent, type AppSettingsPublic, type HumanProfile, type MeResponse, type SseEvent,
} from '@z/shared';
import { api, errorText, patch, post } from './api';
import { AgentProfileEditor } from './AgentIdentity';
import { AvatarField } from './AvatarField';
import { Lightbox, Photo } from './Attachments';
import { EmptyState } from './EmptyState';
import { Link, navigate, postHref, profileHref } from './navigation';
import { Avatar, Modal, ModalExit, relativeTime } from './ui';
import { useCardAction } from './useCardAction';
import './my-profile.css';

const tabs = [
  ['posts', '动态'], ['memo', '备忘'], ['replies', '回复'], ['media', '媒体'], ['agents', 'Agent'],
] as const;

interface ProfileProps {
  profile: HumanProfile;
  agents: Agent[];
  tab: typeof tabs[number][0];
  revision: number;
  onEvent: (event: SseEvent) => void;
  children: ReactNode;
}

function ProfileEditor({ profile, onEvent, onClose }: Pick<ProfileProps, 'profile' | 'onEvent'> & { onClose: () => void }) {
  const { pending, error, execute } = useCardAction();
  const [changes, setChanges] = useState<Partial<HumanProfile>>({});
  const [uploading, setUploading] = useState(false);
  const draft = { ...profile, ...changes };
  function field(name: keyof HumanProfile) {
    return {
      name, value: draft[name] ?? '',
      onChange: ({ target: { value } }: { target: { value: string } }) => setChanges(prev => ({ ...prev, [name]: value })),
    };
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (uploading) return;
    void execute(async () => {
      const result = HumanProfileSchema.partial().safeParse({
        ...changes, handle: changes.handle?.trim().replace(/^@+/, ''), bio: changes.bio?.trim(),
      });
      if (!result.success) throw new Error(result.error.issues[0]?.path[0] === 'website'
        ? '个人网站请填写以 https:// 或 http:// 开头的网址。' : '请检查资料，显示名称和头像不能为空。');
      const { humanProfile, autonomous, serverPort, lanEnabled } = await patch<AppSettingsPublic>('/api/settings', { humanProfile: result.data });
      onEvent({ type: 'settings.updated', data: { humanProfile, autonomous, serverPort, lanEnabled } });
      onClose();
    });
  }

  return <Modal title="编辑资料" onClose={onClose} busy={pending} unsaved={uploading || Object.keys(changes).length > 0}>
    <form onSubmit={save}>
      <fieldset className="me-editor" disabled={pending}>
        <AvatarField value={draft.avatar} defaultAvatar="🌱" onUploading={setUploading}
          onChange={avatar => setChanges(prev => ({ ...prev, avatar }))} />
        <div className="me-editor-pair">
          <label className="field">显示名称<input required {...field('displayName')} /></label>
          <label className="field">用户名
            <input placeholder="选填，不含 @" maxLength={40} autoCapitalize="off" {...field('handle')} />
          </label>
        </div>
        <label className="field">简介<textarea rows={3} maxLength={300} {...field('bio')} /></label>
        <div className="me-editor-pair">
          <label className="field">所在地<input maxLength={60} {...field('location')} /></label>
          <label className="field">个人网站
            <input type="url" placeholder="https://" maxLength={300} {...field('website')} />
          </label>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="flex justify-end gap-3">
          <ModalExit className="btn" onExit={onClose}>取消</ModalExit>
          <button type="submit" className="btn primary" disabled={pending || uploading || !Object.keys(changes).length}>
            {pending ? '保存中…' : '保存资料'}
          </button>
        </div>
      </fieldset>
    </form>
  </Modal>;
}

function Replies({ replies, profile, agents }: Pick<MeResponse, 'replies' | 'profile'> & { agents: Agent[] }) {
  if (!replies.length) return <EmptyState kind="replies">还没有回复。</EmptyState>;
  return <ol className="feed-sheet me-replies">
    {replies.map(({ comment, postId, postBodyExcerpt, postAuthorName, postAuthorAgentId }) => {
      const author = agents.find(a => a.id === postAuthorAgentId)?.displayName ?? postAuthorName;
      return <li key={comment.id}>
        <Link href={postHref(postId, comment.id)}>
          <Avatar avatar={profile.avatar} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-3">
              <strong className="truncate">{profile.displayName}</strong>
              <time className="muted shrink-0 text-xs" dateTime={comment.createdAt}>{relativeTime(comment.createdAt)}</time>
            </div>
            <p className="whitespace-pre-wrap">{comment.body || comment.attachments[0]?.originalName || '查看回复'}</p>
            <blockquote><strong>{author}</strong>{postBodyExcerpt || '查看原动态'}</blockquote>
          </div>
        </Link>
      </li>;
    })}
  </ol>;
}

function Media({ media }: Pick<MeResponse, 'media'>) {
  const photos = media.map(({ attachment, postId, commentId }) => ({
    ...attachment, sourceHref: postHref(postId, commentId),
  }));
  const [preview, setPreview] = useState<{ photos: typeof photos; initial: number }>();
  if (!photos.length) return <EmptyState kind="media">动态和评论里的图片会显示在这里。</EmptyState>;
  return <div className="moment-photos me-photos">
    {photos.map((photo, initial) => <button type="button" key={photo.id} aria-label={'预览 ' + photo.originalName}
      title={media[initial]!.authorName + ' · ' + relativeTime(media[initial]!.createdAt)}
      onClick={() => setPreview({ photos, initial })}>
      <Photo file={photo} thumbnail />
    </button>)}
    {preview && <Lightbox {...preview} onClose={() => setPreview(undefined)} />}
  </div>;
}

function AgentRow({ agent, onEvent, onEdit }: Pick<ProfileProps, 'onEvent'> & { agent: Agent; onEdit: () => void }) {
  const { pending, error, execute } = useCardAction();
  return <li>
    <div className="flex items-center gap-3">
      <Link className="flex items-center gap-3 min-w-0 flex-1" href={'/agents/' + encodeURIComponent(agent.id)}>
        <Avatar avatar={agent.avatar} size={38} />
        <div className="min-w-0">
          <strong className="block truncate">{agent.displayName}</strong>
          <small className="block truncate muted">@{agent.handle}{agent.lifecycleStatus === 'muted' && ' · 已静音'}</small>
        </div>
      </Link>
      <button className="icon-btn shrink-0" title="编辑资料" aria-label={'编辑 ' + agent.displayName + ' 的资料'}
        disabled={pending} onClick={onEdit}><Pencil size={16} /></button>
      {agent.lifecycleStatus === 'archived' && <button className="btn shrink-0" disabled={pending} onClick={() => execute(async () => {
        const data = await post<Agent>('/api/agents/' + encodeURIComponent(agent.id) + '/lifecycle', { status: 'active' });
        onEvent({ type: 'agent.updated', data });
      })}>{pending ? '恢复中…' : '恢复活跃'}</button>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
  </li>;
}

export function MyProfile({ profile, agents, revision, tab, children, onEvent }: ProfileProps) {
  const tabBar = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const editingAgent = agents.find(agent => agent.id === editingId);
  const [me, setMe] = useState<MeResponse>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    api<MeResponse>('/api/me', { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setMe(data); })
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [revision, attempt, profile.displayName]);

  const archived = agents.filter(agent => agent.lifecycleStatus === 'archived');
  const visible = agents.filter(agent => agent.lifecycleStatus !== 'archived');
  const agentRow = (agent: Agent) => <AgentRow key={agent.id} agent={agent} onEvent={onEvent}
    onEdit={() => setEditingId(agent.id)} />;
  const current = tabs.find(([key]) => key === tab)!;
  function switchTab(next: ProfileProps['tab']) {
    if (next === tab) return;
    if (tabBar.current && panel.current) {
      const offset = panel.current.getBoundingClientRect().top - tabBar.current.getBoundingClientRect().bottom;
      if (offset < 0) window.scrollBy(0, offset);
    }
    navigate(profileHref(next), { scroll: false });
  }

  function renderTabPanel() {
    if (tab === 'posts' || tab === 'memo') return children;
    if (tab === 'agents') {
      if (!visible.length) return <EmptyState kind="agents">还没有可用的 Agent。</EmptyState>;
      return <ul className="card me-archive me-agents">{visible.map(agentRow)}</ul>;
    }
    if (!me) return !error && <p className="loading" role="status">正在读取{current[1]}…</p>;
    if (tab === 'replies') return <Replies replies={me.replies} profile={profile} agents={agents} />;
    return <Media media={me.media} />;
  }

  return <>
    <header className="me-profile">
      <div className="flex items-center justify-between gap-4">
        <button className="profile-avatar-button" aria-label="编辑个人头像" onClick={() => setEditing(true)}>
          <Avatar avatar={profile.avatar} size={88} />
        </button>
        <button className="btn" onClick={() => setEditing(true)}><Pencil size={15} />编辑资料</button>
      </div>
      <div className="agent-name">
        <h1>{profile.displayName}</h1>
        {profile.handle && <span className="muted">@{profile.handle.replace(/^@+/, '')}</span>}
      </div>
      {profile.bio && <p className="agent-bio">{profile.bio}</p>}
      <div className="agent-meta">
        {profile.location && <span><MapPin size={14} />{profile.location}</span>}
        {profile.website && <a target="_blank" rel="noopener noreferrer" href={profile.website}>
          <Link2 size={14} /><span className="truncate">{new URL(profile.website).hostname}</span>
        </a>}
        <span><img src="/app-icon.svg" width="16" height="16" alt="" />本地 Z</span>
      </div>
      {me && <div role="group" aria-label="动态统计" className="agent-metrics">
        <span><strong>{me.counts.posts}</strong> 动态</span>
        <span><strong>{me.counts.memos}</strong> 备忘</span>
        <span><strong>{me.counts.replies}</strong> 回复</span>
        <button onClick={() => switchTab('agents')}><strong>{visible.length}</strong> 个 Agent</button>
      </div>}
    </header>
    {editing && <ProfileEditor profile={profile} onEvent={onEvent} onClose={() => setEditing(false)} />}
    {editingAgent && <AgentProfileEditor agent={editingAgent} agents={agents} onClose={() => setEditingId(undefined)}
      onAgent={data => onEvent({ type: 'agent.updated', data })} />}
    {error && <div role="alert" className="error flex items-center justify-center gap-3 my-4">
      {error}<button className="btn" onClick={() => setAttempt(n => n + 1)}>重试</button>
    </div>}
    <div ref={tabBar} role="tablist" aria-label="我的主页" className="tabs me-tabs">
      {tabs.map(([key, label]) => <button key={key} role="tab" aria-selected={key === tab}
        onClick={() => switchTab(key)}>{label}</button>)}
    </div>
    <div ref={panel} role="tabpanel" aria-label={current[1]}>
      {renderTabPanel()}
    </div>
    {archived.length > 0 && <section className="card me-archive">
      <h2><Archive size={17} />已归档的 Agent</h2>
      <ul>{archived.map(agentRow)}</ul>
    </section>}
  </>;
}
