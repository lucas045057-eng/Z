import { Fragment, memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import {
  EvidenceBundleSchema, inferProviderId, type Agent, type AgentRun, type ChatDetail, type ChatSummary,
  type ConversationTurn, type ProviderId, type SendDirectMessageResult, type Skill, type SseEvent,
} from '@z/shared';
import { ChevronDown, ChevronLeft, MessageCirclePlus, Search, Send, Square, UserRound, X } from 'lucide-react';
import { agentNameMatcher } from './agentNames';
import { errorText, patch, post } from './api';
import { ApprovalCard } from './ApprovalCard';
import { Attachments } from './Attachments';
import { BookmarkButton } from './BookmarkButton';
import { useComposerFiles, useComposerPicker } from './composerFields';
import { EmptyState } from './EmptyState';
import { Evidence } from './Evidence';
import { Markdown } from './Markdown';
import { hasModelChanges, modelConfigPatch, ModelPicker, validateModelField, type ModelFields } from './ModelPicker';
import { NewChatDialog } from './NewChatDialog';
import { chatHref, Link } from './navigation';
import { isLiveRun } from './realtime';
import { agentToolLabel, CopyButton, LiveAvatar, Modal, ModalExit, Status } from './ui';
import { useCardAction } from './useCardAction';
import { pruneChatDrafts, useChatDraft } from './useChatDraft';
import { useSeen } from './useSeen';
import './agents.css';
import './moment.css';
import './chat.css';

type ChatPageProps = {
  agentId?: string;
  agents: Agent[];
  skills?: Skill[];
  chats: ChatSummary[];
  detail?: ChatDetail;
  onCreate?: () => void;
  onEvent: (event: SseEvent) => void;
};

type OnEvent = ChatPageProps['onEvent'];

function Timestamp({ iso }: { iso: string }) {
  const date = new Date(iso);
  const label = date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    : date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  return <time dateTime={iso} title={date.toLocaleString('zh-CN')}>{label}</time>;
}

function modelLabel(agent: Agent, compact?: boolean): string {
  const { model, reasoningEffort, serviceTier } = agent.adapterConfig;
  const tier = serviceTier && (serviceTier === 'fast' ? '极速' : '标准');
  return [agentToolLabel(agent), model, !compact && reasoningEffort, !compact && tier]
    .filter(Boolean).join(' · ');
}

function Model({ agent, compact }: { agent: Agent; compact?: boolean }) {
  const label = modelLabel(agent, compact);
  return <span className="chat-model truncate" title={label}>{label}</span>;
}

const scopes = ['全部', '进行中', '排队中', '待审批'] as const;
function inScope(chat: ChatSummary, scope: string) {
  switch (scope) {
    case '待审批': return chat.pendingApprovals > 0 || chat.agent.runtimeStatus === 'awaiting_approval'
      || chat.activeRuns.some(run => run.status === 'awaiting_approval');
    case '排队中': return chat.activeRuns.some(run => run.status === 'queued');
    case '进行中': return chat.activeRuns.some(run => run.status === 'running');
    default: return true;
  }
}

function ChatList({ agentId, chats, onNew }: Pick<ChatPageProps, 'agentId' | 'chats'> & { onNew: () => void }) {
  const [filter, setFilter] = useState('');
  const [scope, setScope] = useState('全部');
  const matchesName = agentNameMatcher(filter);
  const matches = chats.filter(chat => inScope(chat, scope) && matchesName(chat.agent));
  return <nav className="chat-list" aria-label="私聊列表">
    <header>
      <div className="chat-title">
        <button type="button" className="icon-btn" aria-label="发起新聊天" title="新聊天" onClick={onNew}>
          <MessageCirclePlus size={19} />
        </button>
        <h1>私聊</h1>
        <label className="chat-scope">
          <span aria-hidden="true">{scope}</span><ChevronDown size={16} aria-hidden="true" />
          <select aria-label="筛选私聊" value={scope} onChange={event => setScope(event.target.value)}>
            {scopes.map(label => <option key={label}>{label}</option>)}
          </select>
        </label>
      </div>
      <div className="search-input">
        <Search size={16} />
        <input type="search" aria-label="搜索私聊" placeholder="搜索" value={filter}
          onChange={event => setFilter(event.target.value)} />
        {filter && <button className="icon-btn" aria-label="清除搜索" onClick={() => setFilter('')}><X size={15} /></button>}
      </div>
    </header>
    <div className="chat-contacts">
      {matches.map(({ agent, lastTurn, activeRuns, pendingApprovals, unreadRunId }) => {
        const preview = lastTurn?.content.trim().replace(/\s+/g, ' ') || lastTurn?.attachments[0]?.originalName;
        return <Link key={agent.id} href={chatHref(agent.id)} aria-current={agentId === agent.id ? 'page' : undefined}
          title={[agent.displayName, '@' + agent.handle, agentToolLabel(agent), agent.adapterConfig.model].filter(Boolean).join(' · ')}>
          <LiveAvatar avatar={agent.avatar} status={agent.runtimeStatus} size={46} />
          <div>
            <div className="chat-line">
              <strong className="truncate">{agent.displayName}</strong>
              {unreadRunId && <span className="chat-unread" role="img" aria-label="有未读回复" />}
              <Model agent={agent} compact />
              {lastTurn && <Timestamp iso={lastTurn.createdAt} />}
            </div>
            <span className="sr-only">@{agent.handle}</span>
            <div className="chat-line">
              <span className="chat-preview truncate">{lastTurn?.role === 'user' && '我 · '}{preview || '暂无私聊消息'}</span>
              {pendingApprovals > 0 ? <span className="count" aria-label={pendingApprovals + ' 个待审批'}>{pendingApprovals}</span>
                : activeRuns.length > 0 && <span className="chat-busy">
                  {activeRuns.every(run => run.status === 'queued') ? '排队中' : '进行中'}
                </span>}
            </div>
          </div>
        </Link>;
      })}
      {!chats.length ? <EmptyState kind="chat">新建一个 Agent，开始私聊。</EmptyState>
        : !matches.length && <p className="loading">{filter.trim() ? '没找到匹配的 Agent' : '暂无' + scope + '的私聊'}</p>}
    </div>
  </nav>;
}

function ChatModelModal({ agent, providerId, activeRuns, onEvent, onClose }: {
  agent: Agent; providerId: ProviderId; activeRuns: AgentRun[]; onEvent: OnEvent; onClose: () => void;
}) {
  const [draft, setDraft] = useState<ModelFields>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const value: ModelFields = {
    model: agent.adapterConfig.model,
    reasoningEffort: agent.adapterConfig.reasoningEffort,
    serviceTier: agent.adapterConfig.serviceTier,
    ...draft,
  };
  const normalizedModel = value.model === undefined ? undefined : value.model.trim();
  const nextFields: ModelFields = { ...value, model: normalizedModel };
  const dirty = hasModelChanges(agent, nextFields);
  const acpModelChanged = agent.adapterType === 'acp' && normalizedModel !== agent.adapterConfig.model;
  const blockedByRun = acpModelChanged && activeRuns.some(isLiveRun);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !dirty || blockedByRun) return;
    const invalid = validateModelField(normalizedModel);
    if (invalid) {
      setError(invalid);
      return;
    }
    const adapterConfig = modelConfigPatch(agent, { providerId, wslDistro: agent.adapterConfig.wslDistro, ...nextFields });
    setSaving(true);
    setError('');
    try {
      const updated = await patch<Agent>('/api/agents/' + encodeURIComponent(agent.id), { adapterConfig });
      onEvent({ type: 'agent.updated', data: updated });
      onClose();
    } catch (e) {
      setError(errorText(e));
      setSaving(false);
    }
  }

  return <Modal title={'切换模型 · ' + agent.displayName} onClose={onClose} busy={saving} unsaved={dirty}>
    <form className="agent-form chat-model-modal" onSubmit={save} noValidate>
      <fieldset disabled={saving}>
        <ModelPicker providerId={providerId} wslDistro={agent.adapterConfig.wslDistro} value={value} onChange={changes => {
          setDraft(current => ({ ...current, ...changes }));
          setError('');
        }} />
      </fieldset>
      {blockedByRun
        ? <p role="status" className="agent-warning">当前有运行中任务，需等待完成或中止后再切换此工具的模型。</p>
        : acpModelChanged
          ? <p className="muted">切换模型将重启该工具进程并开启新底层会话，私聊记录会保留。</p>
          : <p className="muted">保存后将从下一条消息起生效，不中断当前对话。</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="flex items-center justify-end gap-3">
        <ModalExit className="btn" onExit={onClose}>取消</ModalExit>
        <button type="submit" className="btn primary" disabled={saving || !dirty || blockedByRun}>
          {saving ? '保存中…' : '保存模型'}
        </button>
      </div>
    </form>
  </Modal>;
}

function ChatHeader({ agent, activeRuns, onEvent }: Pick<ChatDetail, 'agent' | 'activeRuns'> & { onEvent: OnEvent }) {
  const { pending, error, execute } = useCardAction();
  const [pickingModel, setPickingModel] = useState(false);
  const providerId = inferProviderId(agent);
  const canPickModel = providerId && agent.lifecycleStatus !== 'archived';
  const label = modelLabel(agent);
  const run = activeRuns.find(item => item.status !== 'queued' && isLiveRun(item)) ?? activeRuns.find(isLiveRun);
  return <header className="chat-header">
    <div className="chat-actions">
      <Link className="chat-back" href="/chat"><ChevronLeft size={16} />返回列表</Link>
      <Link className="btn" href={'/agents/' + encodeURIComponent(agent.id)}><UserRound size={15} />主页</Link>
      {run && <button className="btn danger" disabled={pending} onClick={() => execute(async () => {
        const data = await post<AgentRun>('/api/runs/' + encodeURIComponent(run.id) + '/stop');
        onEvent({ type: 'run.status', data });
      })}><Square size={12} />{pending ? '中止中…' : '中止'}</button>}
    </div>
    <div className="chat-identity">
      <LiveAvatar avatar={agent.avatar} status={agent.runtimeStatus} size={42} />
      <div>
        <div className="chat-line"><h2 className="truncate">{agent.displayName}</h2><Status status={agent.runtimeStatus} /></div>
        <div className="chat-line">
          <span className="muted truncate">@{agent.handle}</span>
          {canPickModel
            ? <button type="button" className="chat-model chat-model-btn" aria-haspopup="dialog"
                aria-label={'切换模型：' + label} title={label + '（点击切换模型）'} onClick={() => setPickingModel(true)}>
                <span className="truncate">{label}</span>
                <ChevronDown size={12} aria-hidden="true" />
              </button>
            : <Model agent={agent} />}
        </div>
      </div>
    </div>
    {error && <p role="alert" className="error">{error}</p>}
    {pickingModel && canPickModel && <ChatModelModal agent={agent} providerId={providerId} activeRuns={activeRuns}
      onEvent={onEvent} onClose={() => setPickingModel(false)} />}
  </header>;
}

const Message = memo(function Message({ turn, agents, onEvent, unread }: {
  turn: ConversationTurn; agents: Agent[]; onEvent: OnEvent; unread: boolean;
}) {
  const { agentId, runId } = turn;
  const bubbleRef = useSeen<HTMLDivElement>(unread && runId ? runId : undefined, async () => {
    if (!runId) return;
    await post('/api/agents/' + encodeURIComponent(agentId) + '/chat/read', { runId });
    onEvent({ type: 'chat.unread', data: { agentId, runId, unread: false } });
  });
  if (turn.role === 'system') return <p className="chat-system">{turn.content}</p>;
  const evidence = turn.role === 'assistant' && EvidenceBundleSchema.safeParse(turn.meta.evidence);
  return <article className={'chat-message ' + turn.role} aria-label={turn.role === 'user' ? '我' : '助手'}>
    <div className="chat-bubble" ref={bubbleRef}>
      {turn.role === 'assistant' ? <Markdown body={turn.content} agents={agents} />
        : <p className="whitespace-pre-wrap">{turn.content}</p>}
      <Attachments attachments={turn.attachments} />
      {evidence && evidence.success && <Evidence evidence={evidence.data} />}
    </div>
    <footer>
      <Timestamp iso={turn.createdAt} />
      <BookmarkButton targetType="turn" targetId={turn.id} isBookmarked={turn.isBookmarked} onEvent={onEvent} />
      {turn.role === 'assistant' && turn.content.trim() && <CopyButton iconOnly label="复制回复" text={turn.content} />}
    </footer>
  </article>;
});

function LiveMessage({ run }: { run: AgentRun }) {
  const log = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (log.current && following.current) log.current.scrollTop = log.current.scrollHeight;
  }, [run.logTail]);
  return <div className="moment-run chat-stream">
    <strong>{run.status === 'queued' ? '排队中' : run.status === 'awaiting_approval' ? '等待审批' : '正在执行'}</strong>
    {run.currentStep && <span>{run.currentStep}</span>}
    {run.logTail && <pre ref={log} tabIndex={0} onScroll={({ currentTarget: box }) => {
      following.current = box.scrollHeight - box.scrollTop - box.clientHeight < 20;
    }}>{run.logTail}</pre>}
  </div>;
}

function Transcript({ detail, agents, unreadRunId, onEvent }: {
  detail: ChatDetail; agents: Agent[]; unreadRunId?: string; onEvent: OnEvent;
}) {
  const { turns, approvals, activeRuns } = detail;
  const box = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const items = useMemo(() => [...turns, ...approvals].sort((a, b) =>
    Date.parse(a.createdAt) - Date.parse(b.createdAt)), [turns, approvals]);
  const follow = useCallback(() => {
    if (box.current && following.current) box.current.scrollTop = box.current.scrollHeight;
  }, []);
  useLayoutEffect(follow, [follow, items, activeRuns]);
  useLayoutEffect(() => {
    // The transcript shrinks when the composer grows or the phone rotates.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(follow);
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, [follow]);
  let segment: number | undefined;
  return <div role="log" aria-label="私聊记录" className="chat-transcript" ref={box}
    onLoadCapture={follow} onScroll={({ currentTarget: node }) => {
      following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 60;
    }}>
    {!items.length && !activeRuns.length && <EmptyState kind="chat">给 {detail.agent.displayName} 发第一条消息吧。</EmptyState>}
    {items.map(item => {
      if (!('role' in item)) return <ApprovalCard key={item.id} approval={item} onEvent={onEvent} />;
      const divider = segment !== item.segmentIndex;
      segment = item.segmentIndex;
      return <Fragment key={item.id}>
        {divider && <p className="chat-segment">第 {segment} 段对话</p>}
        <Message turn={item} agents={agents} onEvent={onEvent}
          unread={item.role === 'assistant' && item.runId === unreadRunId} />
      </Fragment>;
    })}
    {activeRuns.filter(isLiveRun).map(run => <LiveMessage key={run.id} run={run} />)}
  </div>;
}

function draggingFiles({ dataTransfer }: DragEvent) {
  // Browser dragover events expose types before the files become readable on drop.
  return dataTransfer?.types?.includes('Files') || Boolean(dataTransfer?.files?.length);
}

function blockFileNavigation(event: DragEvent) {
  if (event.defaultPrevented || !draggingFiles(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'none';
}

function ChatComposer({ agent, skills, onEvent }: { agent: Agent; skills: Skill[]; onEvent: OnEvent }) {
  const draft = useChatDraft(agent.id);
  const { body, sending, error, revision } = draft.state;
  const [dragging, setDragging] = useState(false);
  const archived = agent.lifecycleStatus === 'archived';
  const disabled = archived || sending;
  const picker = useComposerPicker({ body, setBody: value => draft.update({ body: value }), disabled, skills });
  const { files, upload, uploading, previews, uploadButton } = useComposerFiles(
    disabled, error => draft.update({ error }), draft);
  const canSend = !disabled && !uploading && Boolean(body.trim() || files.length);
  function dragOver(event: DragEvent) {
    if (disabled || !draggingFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDragging(true);
  }

  async function send() {
    if (!canSend) return;
    draft.update({ error: '', sending: true });
    try {
      const payload = { body: body.trim(), attachmentIds: files.map(file => file.id) };
      const { turn } = await post<SendDirectMessageResult>(
        '/api/agents/' + encodeURIComponent(agent.id) + '/messages', payload);
      // A fast run may have finished on the SSE stream before this queued response arrives.
      onEvent({ type: 'turn.created', data: turn });
      // A different window may already be editing the next message. Each upload
      // can only be claimed once, even if it was kept in that newer draft.
      draft.update(current => {
        if (current.revision === revision) return { sending: false, body: '', files: [] };
        const remaining = current.files.filter(file => !payload.attachmentIds.includes(file.id));
        return remaining.length === current.files.length ? { sending: false } : { sending: false, files: remaining };
      });
      picker.dismiss();
      picker.input.current?.focus();
    } catch (e) { draft.update({ error: errorText(e), sending: false }); }
  }

  return <form className="chat-drop-zone" onDragEnter={dragOver} onDragOver={dragOver}
    onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
    }}
    onDrop={event => {
      setDragging(false);
      if (disabled || !draggingFiles(event)) return;
      event.preventDefault();
      void upload(Array.from(event.dataTransfer.files ?? []));
    }} onSubmit={event => { event.preventDefault(); void send(); }}>
    <div className={'composer chat-composer' + (dragging && !disabled ? ' dragging' : '')}>
      {dragging && !disabled && <span className="chat-drop-hint" role="status">松开即可添加附件</span>}
      <textarea ref={picker.input} {...picker.fieldProps} rows={1} value={body} disabled={archived} readOnly={sending}
        aria-label="写私聊消息" placeholder="写消息，可拖入文件或粘贴截图…"
        onKeyDown={event => {
          if (event.key === 'Enter' && event.shiftKey) return;
          if (picker.handleKey(event) || event.key !== 'Enter') return;
          event.preventDefault();
          if (!event.repeat) void send();
        }}
        onPaste={event => {
          const pasted = Array.from(event.clipboardData.files);
          if (pasted.length) { event.preventDefault(); void upload(pasted); }
        }} />
      {picker.suggestions}
      {previews}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="composer-bar">
        {uploadButton}
        {picker.buttons}
        <span className={'recipient' + (picker.invoked ? ' addressed' : '')} aria-live="polite">
          {archived ? '已归档，暂时不能发送消息。' : uploading ? '附件上传中…'
            : picker.invoked ? '将调用 ' + picker.invoked
            : agent.skillIds.length ? '常驻 ' + agent.skillIds.length + ' 个技能'
            : <span className="chat-shortcut">Enter 发送，Shift + Enter 换行</span>}
        </span>
        <button className="btn primary" disabled={!canSend}><Send size={16} />{sending ? '发送中…' : '发送'}</button>
      </div>
    </div>
  </form>;
}

export function ChatPage({ agentId, agents, chats, detail, skills = [], onEvent, onCreate }: ChatPageProps) {
  useLayoutEffect(pruneChatDrafts, [agentId]);
  const [choosing, setChoosing] = useState(false);
  const start = () => chats.length || !onCreate ? setChoosing(true) : onCreate();
  return <div className={'chat-page' + (agentId ? ' chat-selected' : '')}
    onDragOver={blockFileNavigation} onDrop={blockFileNavigation}>
    <ChatList chats={chats} agentId={agentId} onNew={start} />
    {!agentId ? <div className="chat-welcome">
      <EmptyState kind="chat" title="开始对话"
        action={<button type="button" onClick={start}>{chats.length ? '新聊天' : '接入 Agent'}</button>}>
        {chats.length ? '选择已有的对话，或与 Agent 开始新聊天。' : '接入一个 Agent，开始你的第一次私聊。'}
      </EmptyState>
    </div> : detail?.agent.id !== agentId ? <p className="loading" role="status">正在读取私聊…</p>
      : <section key={agentId} className="chat-conversation" aria-label={'与' + detail.agent.displayName + '私聊'}>
        <ChatHeader agent={detail.agent} activeRuns={detail.activeRuns} onEvent={onEvent} />
        <Transcript detail={detail} agents={agents} onEvent={onEvent}
          unreadRunId={chats.find(chat => chat.agent.id === agentId)?.unreadRunId} />
        <ChatComposer agent={detail.agent} skills={skills} onEvent={onEvent} />
      </section>}
    {choosing && <NewChatDialog chats={chats} onClose={() => setChoosing(false)} onCreate={onCreate} />}
  </div>;
}
