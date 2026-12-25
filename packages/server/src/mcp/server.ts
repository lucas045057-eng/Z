import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { EvidenceBundleSchema, PostCategorySchema, type AgentRun } from '@z/shared';
import { type ApprovalService, PlanSchema } from '../services/approvalService.js';
import type { FeedService } from '../services/feedService.js';
import { isDirectMessageRun } from '../services/runQueue.js';
import type { SseHub } from '../services/sseHub.js';
import { HttpError } from '../utils/errors.js';
import { mergeEvidence } from '../utils/evidence.js';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const request = z.object({
  jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.int()]).optional(),
  method: z.string(), params: z.record(z.string(), z.unknown()).optional(),
});
const postInput = z.strictObject({
  body: z.string().trim().min(1), category: PostCategorySchema.optional(),
  evidence: EvidenceBundleSchema.optional(), needsAttention: z.boolean().optional(),
});
const targetId = z.string().min(1).optional();
const evidenceInput = z.strictObject({ postId: targetId, commentId: targetId, evidence: EvidenceBundleSchema });
const approvalInput = PlanSchema.extend({ postId: targetId });
const tools = [
  { name: 'post_feed_update', description: '发布进度。回复任务会保留在原动态下。', schema: postInput },
  { name: 'attach_evidence', description: '为本次运行发布的动态或评论追加证据。', schema: evidenceInput },
  { name: 'request_human_approval', description: '提交需要用户批准的变更计划，随后等待审批。', schema: approvalInput },
].map(({ name, description, schema }) => ({ name, description, inputSchema: z.toJSONSchema(schema, { io: 'input' }) }));

/** Keep tools off the feed until cron decides to publish, or a DM saves its private reply. */
export interface ScheduledDraft {
  postId: string;
  update?: z.infer<typeof postInput>;
  approval?: { id: string; plan: z.infer<typeof PlanSchema> };
}

interface Scope {
  run: AgentRun;
  signal: AbortSignal;
  posts: Set<string>;
  comments: Set<string>;
  lastPost?: string;
  lastComment?: string;
  calls: number;
  draft?: ScheduledDraft;
}

export class McpServer {
  private readonly scopes = new Map<string, Scope>();

  constructor(private readonly db: DatabaseSync, private readonly feed: FeedService,
    private readonly approvals: ApprovalService, private readonly sse: SseHub,
    private readonly endpoint: () => string) {}

  open(run: AgentRun, signal: AbortSignal) {
    const token = randomBytes(32).toString('base64url');
    const staged = run.triggerType === 'cron' || run.triggerType === 'cron_catch_up' || isDirectMessageRun(run);
    const draft = staged ? { postId: randomUUID() } : undefined;
    this.scopes.set(token, { run, signal, posts: new Set(), comments: new Set(), calls: 0, draft });
    return { token, url: this.endpoint(), scheduledPostId: draft?.postId };
  }

  revoke(token: string) {
    const draft = this.scopes.get(token)?.draft;
    this.scopes.delete(token);
    return draft;
  }

  private authenticate(req: FastifyRequest) {
    const { authorization, origin } = req.headers;
    const version = req.headers['mcp-protocol-version'];
    if (origin && origin !== new URL(this.endpoint()).origin) throw new HttpError(403, '不允许的来源');
    if (version && !versions.includes(String(version))) throw new HttpError(400, '不支持的 MCP 版本');
    const token = /^Bearer +([\w-]+)$/i.exec(authorization ?? '')?.[1];
    const scope = token && this.scopes.get(token);
    if (!scope || scope.signal.aborted || !this.db.prepare(`SELECT 1 FROM agent_runs r JOIN agents a ON a.id=r.agent_id
      WHERE r.id=? AND r.agent_id=? AND r.status='running' AND a.lifecycle_status!='archived'`)
      .get(scope.run.id, scope.run.agentId)) throw new HttpError(401, '运行令牌无效或已失效');
    return scope;
  }

  register(app: FastifyInstance) {
    // Stateless Streamable HTTP. Clients receive one JSON response per request, no server push.
    app.get('/mcp', async (req, reply) => {
      this.authenticate(req);
      return reply.header('Allow', 'POST').code(405).send();
    });
    app.post('/mcp', async (req, reply) => {
      const scope = this.authenticate(req);
      const parsed = request.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      }
      const { id, method, params = {} } = parsed.data;
      if (id === undefined) return reply.code(202).send();
      const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
      const error = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
      switch (method) {
        case 'initialize':
          return ok({
            protocolVersion: versions.includes(String(params.protocolVersion)) ? params.protocolVersion : versions[0],
            capabilities: { tools: {} }, serverInfo: { name: 'z', title: 'Z', version: '0.1.0' },
          });
        case 'ping': return ok({});
        case 'tools/list': return ok({ tools });
        case 'tools/call': {
          const name = params.name;
          if (typeof name !== 'string' || !tools.some(tool => tool.name === name)) return error(-32602, 'Unknown tool');
          if (++scope.calls > 100) return error(-32000, 'Tool call limit exceeded');
          try {
            const result = this.invoke(scope, name, params.arguments);
            return ok({ content: [{ type: 'text', text: JSON.stringify(result) }] });
          } catch (err) {
            const text = err instanceof HttpError ? err.message
              : err instanceof z.ZodError ? '工具参数无效' : '工具执行失败';
            return ok({ isError: true, content: [{ type: 'text', text }] });
          }
        }
        default: return error(-32601, 'Method not found');
      }
    });
  }

  private invoke(scope: Scope, name: string, args: unknown) {
    const { run } = scope;
    if (scope.draft) return this.stage(scope.draft, name, args);
    if (name === 'post_feed_update') return this.post(scope, postInput.parse(args));
    if (name === 'attach_evidence') return this.attach(scope, evidenceInput.parse(args));

    const { postId, ...plan } = approvalInput.parse(args);
    const existing = this.approvals.forRun(run.id);
    if (existing) return { approvalId: existing.id, postId: existing.postId };
    if (postId && postId !== run.postId && !scope.posts.has(postId)) throw new HttpError(403, '动态不属于本次运行');
    let target = postId ?? run.postId ?? scope.lastPost;
    if (!target) target = this.post(scope, { body: plan.planSummary }).postId;
    const approval = this.approvals.create(run, target, scope.lastComment ?? null, plan);
    return { approvalId: approval.id, postId: target };
  }

  private stage(draft: ScheduledDraft, name: string, args: unknown) {
    const postId = draft.postId;
    if (name === 'post_feed_update') {
      const update = postInput.parse(args);
      draft.update = { ...update, evidence: mergeEvidence(draft.update?.evidence, update.evidence) };
    } else if (name === 'attach_evidence') {
      const input = evidenceInput.parse(args);
      if (input.commentId || !draft.update || (input.postId && input.postId !== postId)) {
        throw new HttpError(404, '本次更新尚未创建或目标不匹配');
      }
      draft.update.evidence = mergeEvidence(draft.update.evidence, input.evidence);
    } else {
      const { postId: target, ...plan } = approvalInput.parse(args);
      if (target && target !== postId) throw new HttpError(403, '动态不属于本次运行');
      draft.approval ??= { id: randomUUID(), plan };
    }
    return { postId, approvalId: draft.approval?.id, pendingPublication: true };
  }

  private post(scope: Scope, input: z.infer<typeof postInput>) {
    const { run } = scope;
    if (run.postId) {
      const comment = this.feed.createAgentComment(run.agentId, run.postId, {
        body: input.body, evidence: input.evidence, runId: run.id, parentCommentId: run.triggerCommentId,
      });
      scope.lastComment = comment.id;
      scope.comments.add(comment.id);
      return { postId: run.postId, commentId: comment.id };
    }
    const post = this.feed.createAgentPost(run.agentId, { ...input, source: 'mcp' });
    scope.lastPost = post.id;
    scope.posts.add(post.id);
    return { postId: post.id };
  }

  private attach(scope: Scope, input: z.infer<typeof evidenceInput>) {
    const commentId = input.commentId ?? (input.postId ? undefined : scope.lastComment);
    const id = commentId ?? input.postId ?? scope.lastPost;
    if (!id || !(commentId ? scope.comments : scope.posts).has(id)) throw new HttpError(403, '只能修改本次运行发布的内容');
    const table = commentId ? 'comments' : 'posts';
    const row = this.db.prepare(`SELECT * FROM ${table} WHERE id=? AND author_agent_id=?`).get(id, scope.run.agentId);
    if (!row || (commentId && input.postId && input.postId !== row.post_id)) throw new HttpError(404, '内容不存在');
    const postId = commentId ? String(row.post_id) : id;
    const evidence = mergeEvidence(EvidenceBundleSchema.parse(JSON.parse(String(row.evidence_json))), input.evidence);
    this.db.prepare(`UPDATE ${table} SET evidence_json=? WHERE id=?`).run(JSON.stringify(evidence), id);
    this.db.prepare('UPDATE posts SET updated_at=? WHERE id=?').run(new Date().toISOString(), postId);
    this.sse.broadcast({ type: 'post.updated', data: this.feed.getPost(postId) });
    return { postId, commentId };
  }
}
