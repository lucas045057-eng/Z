import { useState } from 'react';
import type { ApprovalRequest, SseEvent } from '@z/shared';
import { Check, CircleCheck, CircleX, ShieldQuestion } from 'lucide-react';
import { post } from './api';
import { useCardAction } from './useCardAction';
import { useSeenNotification } from './useSeen';

type ApprovalProps = { approval: ApprovalRequest; onEvent: (event: SseEvent) => void };

export function ApprovalCard({ approval, onEvent }: ApprovalProps) {
  const [note, setNote] = useState('');
  const { pending, error, execute } = useCardAction();
  const seen = useSeenNotification(approval.unreadKey, onEvent);
  const unread = approval.unreadKey && <span className="moment-unread" role="img" aria-label="未读审批" />;
  if (approval.status !== 'pending') {
    const approved = approval.status === 'approved';
    return (
      <div className="moment-decision">
        <span ref={seen} className={approved ? 'approved' : 'rejected'}>
          {approved ? <CircleCheck size={14} /> : <CircleX size={14} />}
          {approved ? '已批准' : '已拒绝'}
        </span>
        {unread}
        {approval.title}
        {approval.decisionNote && <span className="muted">{approval.decisionNote}</span>}
      </div>
    );
  }

  function decide(action: 'approve' | 'reject') {
    return execute(async () => {
      const data = await post<ApprovalRequest>('/api/approvals/' + encodeURIComponent(approval.id) + '/' + action,
        { decisionNote: note.trim() || undefined });
      onEvent({ type: 'approval.updated', data });
    });
  }

  return (
    <section className="moment-approval" aria-label="待确认的方案">
      <h3 ref={seen}><ShieldQuestion size={18} />{approval.title}{unread}</h3>
      <p>{approval.planSummary}</p>
      {approval.proposedActions.length > 0 && <ul>
        {approval.proposedActions.map((action, index) => <li key={index}>{action}</li>)}
      </ul>}
      <input aria-label="审批备注" placeholder="补充备注（选填）" value={note} disabled={pending}
        onChange={event => setNote(event.currentTarget.value)} />
      {error && <p className="error" role="alert">{error}</p>}
      <div className="moment-approval-actions">
        <button type="button" className="btn primary" disabled={pending} onClick={() => decide('approve')}>
          <Check size={16} />{approval.postId === null ? '批准并执行' : '批准执行'}
        </button>
        <button type="button" className="btn" disabled={pending} onClick={() => decide('reject')}>拒绝</button>
        <span>仅授权本次操作</span>
      </div>
    </section>
  );
}
