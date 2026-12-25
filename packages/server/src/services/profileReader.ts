import type { DatabaseSync } from 'node:sqlite';
import type { HumanProfile, MeResponse } from '@z/shared';
import { approvalColumns, approvalFromRow, commentFromRow } from './feedReader.js';
import { attachmentFromRow } from './uploadService.js';

function readReplies(db: DatabaseSync, humanName: string): MeResponse['replies'] {
  const rows = db.prepare(`SELECT c.*, EXISTS (SELECT 1 FROM bookmarks WHERE target_type='comment' AND target_id=c.id) AS bookmarked,
      substr(p.body, 1, 140) AS excerpt, p.author_agent_id AS post_agent_id,
      CASE WHEN p.author_type='human' THEN ? ELSE coalesce(a.display_name, '已删除的 Agent') END AS post_author
    FROM comments c JOIN posts p ON p.id=c.post_id
    LEFT JOIN agents a ON a.id=p.author_agent_id
    WHERE c.author_type='human' ORDER BY c.created_at DESC, c.rowid DESC LIMIT 50`).all(humanName);
  const replies = rows.map(row => ({
    comment: commentFromRow(row), postId: String(row.post_id), postBodyExcerpt: String(row.excerpt),
    postAuthorName: String(row.post_author), postAuthorAgentId: row.post_agent_id as string | null,
  }));
  if (!replies.length) return [];

  const comments = new Map(replies.map(({ comment }) => [comment.id, comment]));
  const ids = [...comments.keys()];
  const slots = ids.map(() => '?').join(',');
  const files = db.prepare(`SELECT * FROM attachments WHERE owner_type='comment' AND owner_id IN (${slots})
    ORDER BY created_at, rowid`).all(...ids);
  for (const row of files) comments.get(String(row.owner_id))!.attachments.push(attachmentFromRow(row));
  const approvals = db.prepare(`SELECT ${approvalColumns} FROM approval_requests WHERE post_id IS NOT NULL AND comment_id IN (${slots})
    ORDER BY created_at, rowid`).all(...ids);
  for (const row of approvals) comments.get(String(row.comment_id))!.approvalRequests.push(approvalFromRow(row));
  return replies;
}

export function readMyProfile(db: DatabaseSync, profile: HumanProfile): MeResponse {
  const totals = db.prepare(`SELECT count(*) AS posts, count(*) FILTER (WHERE category='memo') AS memos,
      (SELECT count(*) FROM comments WHERE author_type='human') AS replies,
      (SELECT count(*) FROM agents WHERE lifecycle_status='active') AS active,
      (SELECT count(*) FROM agents WHERE lifecycle_status='archived') AS archived
    FROM posts WHERE author_type='human' AND is_archived=0`).get()!;

  const images = db.prepare(`SELECT f.*, count(*) OVER () AS total, p.id AS post_id, c.id AS comment_id,
      CASE WHEN coalesce(c.author_type, p.author_type)='human' THEN ?
        ELSE coalesce(a.display_name, '已删除的 Agent') END AS author_name
    FROM attachments f
    LEFT JOIN comments c ON f.owner_type='comment' AND c.id=f.owner_id
    JOIN posts p ON p.id=CASE f.owner_type WHEN 'post' THEN f.owner_id ELSE c.post_id END
    LEFT JOIN agents a ON a.id=CASE f.owner_type WHEN 'post' THEN p.author_agent_id ELSE c.author_agent_id END
    WHERE f.is_image=1 AND f.owner_type IN ('post', 'comment')
    ORDER BY f.created_at DESC, f.rowid DESC LIMIT 60`).all(profile.displayName);
  return {
    profile,
    counts: {
      posts: Number(totals.posts), memos: Number(totals.memos), replies: Number(totals.replies),
      media: Number(images[0]?.total ?? 0), activeAgents: Number(totals.active), archivedAgents: Number(totals.archived),
    },
    replies: readReplies(db, profile.displayName),
    media: images.map(row => ({
      attachment: attachmentFromRow(row), postId: String(row.post_id), commentId: row.comment_id as string | null,
      authorName: String(row.author_name), createdAt: String(row.created_at),
    })),
  };
}
