import { useState } from 'react';
import { Bookmark } from 'lucide-react';
import type { AppSettingsPublic, BookmarkItem, BookmarkTargetType, HumanProfile } from '@z/shared';
import { setBookmark } from './BookmarkButton';
import { EmptyState } from './EmptyState';
import { InboxPanel, InboxPreview, InboxRow, InboxTabs, useInbox, type InboxProps } from './Inbox';
import { chatHref, postHref } from './navigation';
import { useCardAction } from './useCardAction';

const tabs = [['all', '全部'], ['post', '动态'], ['comment', '评论'], ['turn', '私聊']] as const;
const empty = {
  all: '还没有收藏。点一下书签图标，就能把喜欢的内容留在这里。',
  post: '还没有收藏动态。', comment: '还没有收藏评论。', turn: '还没有收藏私聊消息。',
};

function preview(item: BookmarkItem, human: HumanProfile) {
  if (item.targetType === 'turn') {
    const { turn, agent } = item;
    return {
      author: turn.role === 'user' ? human : agent, body: turn.content, attachments: turn.attachments,
      href: chatHref(agent.id), tag: '私聊', createdAt: turn.createdAt,
    };
  }
  const message = item.targetType === 'post' ? item.post : item.comment;
  return {
    author: message.authorType === 'human' ? human : message.authorAgent, body: message.body,
    attachments: message.attachments, createdAt: message.createdAt, tag: item.targetType === 'post' ? '动态' : '评论',
    href: item.targetType === 'post' ? postHref(item.post.id) : postHref(item.postId, item.comment.id),
  };
}

function Unbookmark({ item, onEvent }: { item: BookmarkItem; onEvent: InboxProps['onEvent'] }) {
  const { pending, execute, error } = useCardAction();
  return <>
    {error && <span role="alert" className="error">{error}</span>}
    <button disabled={pending} onClick={() => execute(() => setBookmark(item, false, onEvent))}>
      <Bookmark size={16} fill="currentColor" />取消收藏
    </button>
  </>;
}

export function BookmarksPage({ agents, settings, revision, onEvent }: InboxProps & { settings: AppSettingsPublic }) {
  const [type, setType] = useState<BookmarkTargetType | 'all'>('all');
  const { data, update, error, retry } = useInbox<BookmarkItem[]>('/api/bookmarks?type=' + type, revision);
  return <>
    <InboxTabs title="书签" tabs={tabs} value={type} onChange={setType} />
    <InboxPanel key={type} label={tabs.find(([key]) => key === type)![1]} items={data}
      empty={<EmptyState kind="bookmarks">{empty[type]}</EmptyState>} error={error} retry={retry}>
      {item => {
        const { body, attachments, ...row } = preview(item, settings.humanProfile);
        return <InboxRow key={item.id} agents={agents} {...row} action={<Unbookmark item={item} onEvent={event => {
          update(current => current.filter(entry => entry.id !== item.id));
          onEvent(event);
        }} />}>
          <InboxPreview body={body} agents={agents} attachment={attachments[0]?.originalName} />
        </InboxRow>;
      }}
    </InboxPanel>
  </>;
}
