import { useState } from 'react';
import type { NotificationItem, NotificationsResponse, NotificationTab, SseEvent } from '@z/shared';
import { CircleAlert } from 'lucide-react';
import { ApprovalCard } from './ApprovalCard';
import { EmptyState } from './EmptyState';
import { InboxPanel, InboxPreview, InboxRow, InboxTabs, useInbox, type InboxProps } from './Inbox';
import { useSeenNotification } from './useSeen';

const tabs = [['all', '全部'], ['approvals', '待审批'], ['mentions', '提及与回复']] as const;
const empty = { all: '还没有通知。', approvals: '没有待审批的请求。', mentions: '还没有提及和回复。' };
interface Props extends InboxProps {
  initial?: NotificationsResponse;
  seenIds?: ReadonlySet<string>;
  onCounts?: (counts: Pick<NotificationsResponse, 'unreadCount' | 'pendingApprovalCount'>) => void;
}

function tag(item: NotificationItem) {
  if (item.kind === 'approval') return item.approval.postId === null ? '私聊审批' : '动态审批';
  if (item.kind === 'run_failed') return '任务失败';
  return item.kind === 'post' ? '发布了动态' : '发表了评论';
}

function UnreadDot({ id, onEvent }: { id: string; onEvent: Props['onEvent'] }) {
  const ref = useSeenNotification<HTMLSpanElement>(id, onEvent);
  return <span ref={ref} className="inbox-unread" role="img" aria-label="未读" />;
}

export function NotificationsPage({ agents, revision, onEvent, initial, onCounts, seenIds }: Props) {
  const [tab, setTab] = useState<NotificationTab>('all');
  const { data, update, error, retry } = useInbox('/api/notifications?tab=' + tab, revision, initial,
    ({ unreadCount, pendingApprovalCount }) => onCounts?.({ unreadCount, pendingApprovalCount }));

  function receive(event: SseEvent) {
    if (event.type === 'notifications.updated') {
      const seen = new Set(event.data.seenIds);
      update(current => ({ ...current, items: current.items.map(item =>
        seen.has(item.id) ? { ...item, read: true } : item) }));
    }
    if (event.type === 'approval.updated') {
      update(current => ({ ...current, items: current.items.map(item =>
        item.kind === 'approval' && item.approval.id === event.data.id
          ? { ...item, approval: event.data, read: event.data.status !== 'pending' } : item) }));
    }
    onEvent(event);
  }

  // The API also returns resolved requests in approvals and failed runs in mentions.
  const items = data?.items.filter(item => tab === 'all' || (tab === 'approvals'
    ? item.kind === 'approval' && item.approval.status === 'pending'
    : item.kind === 'post' || item.kind === 'comment'));
  return <>
    <InboxTabs title="通知" tabs={tabs} value={tab} onChange={setTab} />
    <InboxPanel key={tab} label={tabs.find(([key]) => key === tab)![1]} items={items}
      empty={<EmptyState kind="notifications">{empty[tab]}</EmptyState>} error={error} retry={retry}>
      {item => <InboxRow key={item.id} agents={agents} author={item.agent} createdAt={item.createdAt} tag={tag(item)}
        href={item.href} unread={!item.read && !seenIds?.has(item.id) && <UnreadDot id={item.id} onEvent={receive} />}>
        {item.kind === 'approval' ? <ApprovalCard approval={{ ...item.approval, unreadKey: undefined }} onEvent={receive} />
          : item.kind === 'run_failed' ? <div className="inbox-failure">
            <CircleAlert size={17} /><p>{item.run.errorMessage?.trim() || '任务未能完成，请查看详情。'}</p>
          </div>
          : <InboxPreview body={item.body} agents={agents} />}
      </InboxRow>}
    </InboxPanel>
  </>;
}
