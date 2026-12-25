import type { CreateBookmarkInput, SseEvent } from '@z/shared';
import { Bookmark } from 'lucide-react';
import { api, post } from './api';
import { useCardAction } from './useCardAction';

type OnEvent = (event: SseEvent) => void;
const labels = { post: '动态', comment: '评论', turn: '私聊消息' };

export async function setBookmark({ targetType, targetId }: CreateBookmarkInput, bookmarked: boolean, onEvent: OnEvent) {
  if (bookmarked) await post('/api/bookmarks', { targetType, targetId });
  else await api('/api/bookmarks/' + targetType + '/' + encodeURIComponent(targetId), { method: 'DELETE' });
  onEvent({ type: 'bookmark.updated', data: { targetType, targetId, bookmarked } });
}

type Props = CreateBookmarkInput & { isBookmarked: boolean; onEvent: OnEvent };

export function BookmarkButton({ targetType, targetId, isBookmarked, onEvent }: Props) {
  const { pending, error, execute } = useCardAction();
  const label = (isBookmarked ? '取消收藏' : '收藏') + labels[targetType];
  return <>
    <button type="button" className="bookmark-toggle" title={label} aria-label={label}
      aria-pressed={isBookmarked} disabled={pending}
      onClick={() => execute(() => setBookmark({ targetType, targetId }, !isBookmarked, onEvent))}>
      <Bookmark size={17} fill={isBookmarked ? 'currentColor' : 'none'} />
    </button>
    {error && <span role="alert" className="error">{error}</span>}
  </>;
}
