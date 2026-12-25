import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Agent, AgentRun, Comment, HumanProfile, Post, Skill, SseEvent } from '@z/shared';
import { ChevronDown, MessageCircle, Square } from 'lucide-react';
import { post as send } from './api';
import { ApprovalCard } from './ApprovalCard';
import { Attachments } from './Attachments';
import { BookmarkButton } from './BookmarkButton';
import { Evidence } from './Evidence';
import { Markdown } from './Markdown';
import { Link } from './navigation';
import { PostComposer } from './PostComposer';
import { isLiveRun } from './realtime';
import { agentToolLabel, Avatar, LiveAvatar, Status, Timestamp } from './ui';
import { useCardAction } from './useCardAction';
import { useSeenNotification } from './useSeen';
import './moment.css';

type PostCardProps = {
  post: Post;
  agents: Agent[];
  skills?: Skill[];
  human: HumanProfile;
  runLogs: Record<string, string>;
  expandComments?: boolean;
  onEvent: (event: SseEvent) => void;
};

type ReplyTarget = { kind: 'post' } | { kind: 'comment'; id: string };

function RunProgress({ run, log, agent, onEvent }: {
  run: AgentRun; log: string; agent?: Agent; onEvent: PostCardProps['onEvent'];
}) {
  const { pending, error, execute } = useCardAction();
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useEffect(() => {
    if (panel.current && following.current) panel.current.scrollTop = panel.current.scrollHeight;
  }, [open, log]);

  return (
    <section className="moment-run">
      <div className="moment-run-controls">
        <button type="button" aria-expanded={open} onClick={() => {
          following.current = true;
          setOpen(!open);
        }}>
          <i />
          <span>{agent && <b>{agent.displayName} · {agentToolLabel(agent)} </b>}
            {run.status === 'queued' ? '排队中…' : run.status === 'awaiting_approval'
              ? '等待审批' : '正在执行：' + (run.currentStep || '准备中…')}
          </span>
          <span>{open ? '收起日志' : '查看日志'}<ChevronDown size={14} /></span>
        </button>
        <button type="button" className="btn danger" disabled={pending} onClick={() => execute(async () => {
          const data = await send<AgentRun>('/api/runs/' + encodeURIComponent(run.id) + '/stop');
          onEvent({ type: 'run.status', data });
        })}><Square size={12} />{pending ? '中止中…' : '中止'}</button>
      </div>
      {open && <pre ref={panel} tabIndex={0} onScroll={({ currentTarget: box }) => {
        following.current = box.scrollHeight - box.scrollTop - box.clientHeight < 20;
      }}>{log || '暂时没有日志'}</pre>}
      {error && <p role="alert" className="error">{error}</p>}
    </section>
  );
}

function AgentReply({ body, agents }: { body: string; agents: Agent[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [canFold, setCanFold] = useState(false);
  useLayoutEffect(() => {
    if (open) return;
    const node = box.current!;
    const measure = () => setCanFold(node.clientHeight
      ? node.scrollHeight > node.clientHeight + 1 : body.length > 240 || body.split('\n', 7).length > 6);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [body, open]);
  return <>
    <div ref={box} className={open ? undefined : 'moment-folded'} onFocus={event => {
      if (canFold && event.target.getBoundingClientRect().bottom > event.currentTarget.getBoundingClientRect().bottom) {
        setOpen(true);
      }
    }}>
      <Markdown body={body} agents={agents} />
    </div>
    {canFold && <button type="button" className="moment-fold-toggle" aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? '收起' : '展开全文'}</button>}
  </>;
}

function VisibilityButton({ comment, onEvent }: { comment: Comment; onEvent: PostCardProps['onEvent'] }) {
  const { pending, error, execute } = useCardAction();
  return <>
    <button type="button" disabled={pending} className="moment-visibility" onClick={() => execute(async () => {
      const data = await send<Comment>('/api/comments/' + encodeURIComponent(comment.id) + '/hidden',
        { isHidden: !comment.isHidden });
      onEvent({ type: 'comment.updated', data });
    })}>{comment.isHidden ? '显示' : '隐藏'}</button>
    {error && <span role="alert" className="error">{error}</span>}
  </>;
}

function CommentHeader({ comment, children, onEvent }: {
  comment: Comment; children: ReactNode; onEvent: PostCardProps['onEvent'];
}) {
  const seen = useSeenNotification(comment.unreadKey, onEvent);
  return <header ref={seen}>
    {comment.unreadKey && <span className="moment-unread" role="img" aria-label="未读评论" />}
    {children}
  </header>;
}

function Content({ message, agents, onEvent, visible = true }: Pick<PostCardProps, 'agents' | 'onEvent'> & {
  message: Post | Comment; visible?: boolean;
}) {
  return <>
    {visible && message.body && ('postId' in message && message.authorType === 'agent'
      ? <AgentReply body={message.body} agents={agents} />
      : <Markdown body={message.body} agents={agents} />)}
    {visible && <Attachments attachments={message.attachments} />}
    {visible && <Evidence evidence={message.evidence} />}
    {message.approvalRequests.map(approval => (visible || approval.status === 'pending') && (
      <ApprovalCard key={approval.id} approval={approval} onEvent={onEvent} />
    ))}
  </>;
}

export function PostCard({ post, agents, skills, human, runLogs, onEvent, expandComments = false }: PostCardProps) {
  const seen = useSeenNotification(post.unreadKey, onEvent);
  const [expanded, setExpanded] = useState(expandComments);
  const [target, setTarget] = useState('');
  useEffect(() => {
    if (!expandComments) return;
    function jump() {
      if (!location.hash.startsWith('#comment-')) return;
      setExpanded(true);
      setTarget(location.hash.slice(1));
    }
    jump();
    window.addEventListener('popstate', jump);
    window.addEventListener('hashchange', jump);
    return () => {
      window.removeEventListener('popstate', jump);
      window.removeEventListener('hashchange', jump);
    };
  }, [expandComments]);
  useLayoutEffect(() => {
    if (!target || !expanded) return;
    document.getElementById(target)?.scrollIntoView?.({ block: 'center' });
    setTarget('');
  }, [target, expanded]);
  const [reply, setReply] = useState<ReplyTarget | undefined>(
    expandComments && !post.comments.length ? { kind: 'post' } : undefined,
  );
  const replyingToPost = reply?.kind === 'post';
  const parentCommentId = reply?.kind === 'comment' ? reply.id : undefined;
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const comments = new Map(post.comments.map(comment => [comment.id, comment]));
  const rows = expanded ? post.comments : post.comments.filter(comment =>
    comment.approvalRequests.some(approval => approval.status === 'pending'));

  function author(message: Post | Comment) {
    return message.authorAgentId ? byId.get(message.authorAgentId) ?? message.authorAgent : null;
  }
  const agent = author(post);
  const profile = agent ?? human;
  const byline = <>
    <span className="moment-portrait">
      {agent ? <LiveAvatar avatar={agent.avatar} status={agent.runtimeStatus} size={40} />
        : <Avatar avatar={human.avatar} />}
    </span>
    <strong className="truncate">{profile.displayName}</strong>
    {post.category === 'memo' && <span className="moment-memo">备忘</span>}
  </>;
  const composer = <PostComposer agents={agents} skills={skills} postId={post.id} parentCommentId={parentCommentId}
    replyTo={agent?.handle} onEvent={onEvent} onSent={() => setReply(undefined)} />;

  return (
    <article className="moment" id={'post-' + post.id}>
      <header className="moment-heading" ref={seen}>
        {agent ? <Link className="moment-byline" href={'/agents/' + encodeURIComponent(agent.id)}
          title={agent.displayName + ' · @' + agent.handle + ' · ' + agentToolLabel(agent)}>{byline}</Link>
          : <span className="moment-byline">{byline}</span>}
        <div className="moment-meta">
          {post.unreadKey && <span className="moment-unread" role="img" aria-label="未读动态" />}
          {agent && agent.runtimeStatus !== 'idle' && <Status status={agent.runtimeStatus} />}
          <Link href={'/posts/' + encodeURIComponent(post.id)}>
            <Timestamp iso={post.createdAt} /><span className="sr-only">，查看动态详情</span>
          </Link>
        </div>
      </header>
      <Content message={post} agents={agents} onEvent={onEvent} />
      {post.activeRuns.filter(isLiveRun).map(run =>
        <RunProgress key={run.id} run={run} agent={byId.get(run.agentId)}
          log={runLogs[run.id] ?? run.logTail} onEvent={onEvent} />)}
      <footer className="moment-footer">
        <button type="button" aria-expanded={expanded} onClick={() => {
          setExpanded(!expanded);
          setReply(!expanded && !post.comments.length ? { kind: 'post' } : undefined);
        }}>
          <MessageCircle size={17} />评论 {post.comments.length}
          {!expanded && post.comments.some(comment => comment.unreadKey) &&
            <span className="moment-unread" role="img" aria-label="有未读评论" />}
        </button>
        {expanded && post.comments.length > 0 && <button type="button" aria-expanded={replyingToPost}
          onClick={() => setReply(replyingToPost ? undefined : { kind: 'post' })}>{replyingToPost ? '取消回复' : '写回复'}</button>}
        <BookmarkButton targetType="post" targetId={post.id} isBookmarked={post.isBookmarked} onEvent={onEvent} />
      </footer>
      {replyingToPost && composer}
      {rows.length > 0 && <section className={expanded ? 'moment-thread' : 'moment-pending'}
        aria-label={expanded ? '评论区' : '待审批请求'}>
        {rows.map(comment => {
          const writer = author(comment);
          const parent = comment.parentCommentId && comments.get(comment.parentCommentId);
          const isAgent = comment.authorType === 'agent';
          const hidden = isAgent && comment.isHidden;
          const replying = parentCommentId === comment.id;
          const name = writer?.displayName ?? (isAgent ? 'Agent' : human.displayName);
          return <div key={comment.id} className={'moment-comment' + (expanded && parent ? ' nested' : '')}
            id={'comment-' + comment.id}>
            {!expanded ? <p className="moment-context">来自 {name} 的待审批请求</p> : hidden ? (
              <header className="moment-hidden">
                <span className="truncate">已隐藏 {name} 的一条回复</span> · <VisibilityButton comment={comment} onEvent={onEvent} />
              </header>
            ) : <CommentHeader comment={comment} onEvent={onEvent}>
              {writer ? <Link href={'/agents/' + encodeURIComponent(writer.id)}>{writer.displayName}</Link>
                : <strong>{name}</strong>}
              {parent && <span className="muted">回复 {author(parent)?.displayName ?? human.displayName}</span>}
              <Timestamp iso={comment.createdAt} />
              {isAgent && <VisibilityButton comment={comment} onEvent={onEvent} />}
              <button type="button" aria-expanded={replying}
                onClick={() => setReply(replying ? undefined : { kind: 'comment', id: comment.id })}>
                {replying ? '取消回复' : '回复'}
              </button>
              <BookmarkButton targetType="comment" targetId={comment.id} isBookmarked={comment.isBookmarked} onEvent={onEvent} />
            </CommentHeader>}
            <Content visible={expanded && !hidden} message={comment} agents={agents} onEvent={onEvent} />
            {expanded && !hidden && replying && composer}
          </div>;
        })}
      </section>}
    </article>
  );
}
