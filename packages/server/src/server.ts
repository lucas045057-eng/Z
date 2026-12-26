import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { z } from 'zod';
import {
  type AdapterType, ApprovalDecisionInputSchema, CreateCommentInputSchema, CreateDirectMessageInputSchema,
  CreatePostInputSchema, FeedTabSchema, CreateAgentListInputSchema, UpdateAgentListInputSchema,
  CreateSkillInputSchema, InspectSkillPathInputSchema, UpdateSkillInputSchema,
  CreateTodoInputSchema, UpdateTodoInputSchema, UpdateAutonomousGlobalSettingsInputSchema,
  CreateBookmarkInputSchema, BookmarkTargetTypeSchema, NotificationTabSchema,
  HumanProfileSchema, LifecycleStatusSchema, PostCategorySchema, UpdateAgentInputSchema, WorktreeCleanupInputSchema,
} from '@z/shared';
import type { AgentAdapter } from './adapters/agentAdapter.js';
import { AcpAdapter } from './adapters/acpAdapter.js';
import { ClaudeCodeAdapter } from './adapters/claudeCodeAdapter.js';
import { CodexCliAdapter } from './adapters/codexCliAdapter.js';
import { PiRpcAdapter } from './adapters/piRpcAdapter.js';
import { openDatabase } from './db/database.js';
import { databasePath } from './db/path.js';
import { lanSwitch } from './listener.js';
import { McpServer } from './mcp/server.js';
import { AgentService, parseAgentCreate } from './services/agentService.js';
import { AutonomousService, type AutonomousServiceOptions } from './services/autonomousService.js';
import { BookmarkService } from './services/bookmarkService.js';
import { ListService } from './services/listService.js';
import { NotificationService } from './services/notificationService.js';
import { ApprovalService } from './services/approvalService.js';
import { ChatService } from './services/chatService.js';
import { discoverCliSessions } from './services/cliSessionDiscovery.js';
import { CronService } from './services/cronService.js';
import { FeedService, type DispatchHook } from './services/feedService.js';
import { registerModelRoutes } from './services/modelCatalog.js';
import { readMyProfile } from './services/profileReader.js';
import { ProviderRegistry, type ProviderRegistryOptions } from './services/providerRegistry.js';
import { RunOrchestrator } from './services/runOrchestrator.js';
import { SearchService } from './services/searchService.js';
import { SettingsService } from './services/settingsService.js';
import { SkillService } from './services/skillService.js';
import { SseHub } from './services/sseHub.js';
import { TodoService } from './services/todoService.js';
import { UploadService } from './services/uploadService.js';
import { WorktreeService } from './services/worktreeService.js';
import { registerStatic } from './static.js';
import { cookieOptions, LEGACY_SESSION_COOKIE, SESSION_COOKIE } from './utils/crypto.js';
import { HttpError } from './utils/errors.js';
import type { LoginRateLimiterOptions } from './utils/loginRateLimiter.js';
import { checkRequestOriginAndHost, normalizeIp } from './utils/requestGuard.js';

export interface AppOptions {
  dbPath?: string;
  dataDir?: string;
  webDist?: string;
  port?: number;
  dispatchHook?: DispatchHook;
  heartbeatMs?: number;
  enableCron?: boolean;
  enableAutonomous?: boolean;
  autonomousOptions?: AutonomousServiceOptions;
  deferStart?: boolean;
  adapters?: Partial<Record<AdapterType, AgentAdapter>>;
  cliHome?: string;
  providerOptions?: ProviderRegistryOptions;
  loginRateLimit?: LoginRateLimiterOptions;
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const loopbacks = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const isLocal = (req: FastifyRequest) => loopbacks.has(req.raw.socket?.remoteAddress ?? '');
const session = (req: FastifyRequest) => req.cookies[SESSION_COOKIE] ?? req.cookies[LEGACY_SESSION_COOKIE];
const publicRoutes = new Set(['GET /api/auth/status', 'POST /api/auth/login', 'GET /api/health']);
const feedQuery = z.object({
  listId: z.string().min(1).optional(), tag: z.string().optional(),
  tab: FeedTabSchema.optional(), agentId: z.string().optional(), cursor: z.string().optional(),
  authorType: z.enum(['human', 'agent']).optional(), category: PostCategorySchema.optional(),
  hasMedia: z.union([z.enum(['true', 'false']), z.boolean()]).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const loginInput = z.union([z.strictObject({ pin: z.string() }), z.strictObject({ pairToken: z.string() })]);
const settingsPatch = z.strictObject({
  humanProfile: HumanProfileSchema.partial().optional(),
  autonomous: UpdateAutonomousGlobalSettingsInputSchema.optional(),
}).refine(patch => patch.humanProfile !== undefined || patch.autonomous !== undefined, '请选择要修改的设置');
const lifecycle = z.union([
  z.strictObject({ status: LifecycleStatusSchema }).transform(input => input.status),
  z.strictObject({ lifecycleStatus: LifecycleStatusSchema }).transform(input => input.lifecycleStatus),
]);
type ById = { Params: { id: string } };
type SkillRequest = { Body: { sourceMode?: unknown; sourcePath?: unknown } };

export async function createApp(options: AppOptions = {}) {
  const port = z.int().min(0).max(65535).parse(options.port ?? 4310);
  const temporary = options.dbPath === ':memory:' && !options.dataDir
    ? mkdtempSync(join(root, '.test-z-')) : undefined;
  const dataDir = resolve(options.dataDir ?? temporary ?? (options.dbPath ? dirname(options.dbPath) : join(root, 'data')));
  const db = openDatabase(options.dbPath ?? databasePath(dataDir));
  const app = Fastify({ trustProxy: false, exposeHeadRoutes: false });
  const sse = new SseHub(options.heartbeatMs);
  const settings = new SettingsService(db, sse, options.loginRateLimit, () => autonomous.onSettingsChanged());
  const providers = new ProviderRegistry({ home: options.cliHome, ...options.providerOptions });
  const acp: AgentAdapter = options.adapters?.acp ?? new AcpAdapter();
  const releaseWorkspace = (id: string) => acp.disposeAgent?.(id);
  const agents = new AgentService(db, sse, agent => {
    cron.rebuild(agent);
    autonomous.onAgentChanged(agent);
    if (agent.lifecycleStatus === 'archived' && agent.adapterType === 'acp') void orchestrator.stopAgent(agent.id);
  }, id => { void releaseWorkspace(id); });
  const skills = new SkillService(db, sse, ids => agents.notifySkillsChanged(ids));
  const worktrees = new WorktreeService(db, agents, dataDir, async id => {
    // Removing a checkout must wait for any ephemeral writer to leave it too.
    await Promise.all([releaseWorkspace(id), autonomous.preempt(id)]);
  });
  const feed = new FeedService(db, agents, sse, event => {
    autonomous.preempt(event.run.agentId);
    orchestrator.wake();
    return options.dispatchHook?.(event);
  });
  const uploadsRoot = join(dataDir, 'uploads');
  const uploads = new UploadService(db, uploadsRoot);
  const search = new SearchService(db);
  const approvals = new ApprovalService(db, agents, sse, run => orchestrator.notifyQueued(run));
  const mcp = new McpServer(db, feed, approvals, sse, () => 'http://127.0.0.1:' + settings.port + '/mcp');
  const adapters: Record<AdapterType, AgentAdapter> = {
    claude_code: new ClaudeCodeAdapter({ tempDir: dataDir }),
    codex_cli: new CodexCliAdapter(),
    pi_rpc: new PiRpcAdapter({ tempDir: dataDir }),
    acp,
    ...options.adapters,
  };
  const orchestrator = new RunOrchestrator(db, agents, feed, approvals, sse, mcp, adapters,
    uploadsRoot, worktrees, skills, agentId => autonomous.preempt(agentId));
  const autonomous = new AutonomousService(db, agents, settings, feed, adapters, sse, dataDir,
    agentId => orchestrator.isBusy(agentId), options.autonomousOptions);
  const cron = new CronService(db, agents, orchestrator);
  const chat = new ChatService(db, agents, sse, orchestrator, options.dispatchHook);
  const lists = new ListService(db, sse);
  const todos = new TodoService(db, sse);
  const bookmarks = new BookmarkService(db, agents, sse);
  const notifications = new NotificationService(db, agents, sse);
  const services = { lists, todos, bookmarks, notifications, agents, skills, worktrees, feed, chat, uploads,
    settings, search, sse, orchestrator, approvals, cron, autonomous, mcp };
  const setLanEnabled = lanSwitch(app.server, settings, sse);
  let started = false;
  const startRuntime = () => {
    if (started) return;
    orchestrator.start();
    if (options.enableCron) cron.start();
    if (options.enableAutonomous) autonomous.start();
    if (options.dbPath !== ':memory:') void providers.listProviders().catch(() => {});
    started = true;
  };

  app.addHook('preClose', async () => {
    providers.close();
    cron.stop();
    await autonomous.stop();
    sse.close();
    await orchestrator.close();
  });
  app.addHook('onClose', async () => {
    db.close();
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  });
  app.addHook('onListen', async () => {
    const address = app.server.address();
    if (address && typeof address !== 'string') settings.setPort(address.port);
  });

  try {
    await settings.initialize(port || 4310);
    await app.register(cookie);
    await app.register(multipart, { limits: { files: 1, fileSize: 50 * 1024 * 1024 } });
  } catch (error) {
    await app.close();
    throw error;
  }

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof z.ZodError) {
      return reply.code(400).send({ error: '请求参数无效', issues: error.issues.map(({ path, message }) => ({ path, message })) });
    }
    if (error instanceof HttpError) {
      if (error.headers) reply.headers(error.headers);
      return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    }
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
      && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    req.log.error(error);
    return reply.code(500).send({ error: '服务器内部错误' });
  });

  app.addHook('onRequest', async (req, reply) => {
    const path = req.routeOptions.url ?? req.url.split('?')[0]!;
    const api = path === '/api' || path.startsWith('/api/');
    if (api) reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
    const local = isLocal(req);
    const guard = checkRequestOriginAndHost({
      method: req.method,
      path,
      host: req.headers.host,
      origin: req.headers.origin,
      fetchSite: req.headers['sec-fetch-site'],
      fetchMode: req.headers['sec-fetch-mode'],
      isLocal: local,
      localAddress: req.raw.socket?.localAddress,
    });
    if (!guard.ok) throw new HttpError(403, guard.message, guard.reason);
    if (local) return;
    if (path === '/mcp') throw new HttpError(403, 'MCP 仅允许本机访问');
    if (path === '/api/skills/inspect-path') throw new HttpError(403, '仅本机可读取本地技能路径');
    if (req.method === 'POST' && (path === '/api/settings/lan' || path === '/api/settings/lan/reset-pin')) {
      throw new HttpError(403, '仅本机可更改局域网设置');
    }
    if (!settings.lanEnabled) throw new HttpError(403, '未开启局域网访问');
    if (!api || publicRoutes.has(req.method + ' ' + path)) return;
    if (!settings.validSession(session(req))) throw new HttpError(401, '请先登录');
    if (path === '/api/settings/lan/qr') throw new HttpError(403, '仅本机可查看配对二维码');
  });

  registerModelRoutes(app, providers);
  app.get('/api/providers', async req => {
    const { refresh } = z.object({ refresh: z.enum(['0', '1']).optional() }).parse(req.query);
    return providers.listProviders({ refresh: refresh === '1' });
  });
  mcp.register(app);
  app.get('/api/cli-sessions', async req => {
    const { type } = z.object({ type: z.enum(['claude_code', 'codex_cli']) }).parse(req.query);
    return discoverCliSessions(type, options.cliHome);
  });
  app.get('/api/runs/active', async () => agents.activeRuns());
  app.post<ById>('/api/runs/:id/stop', async req => orchestrator.stopRun(req.params.id));
  app.post<ById>('/api/agents/:id/stop', async req => orchestrator.stopAgent(req.params.id));
  app.post<ById>('/api/agents/:id/report', async (req, reply) => {
    const run = orchestrator.enqueueRun({
      agentId: req.params.id, triggerType: 'progress_report', promptText: '请汇报当前进度、最新成果、遇到的问题和下一步计划。',
    });
    return reply.code(202).send(run);
  });
  app.post<ById>('/api/agents/:id/rollover', async req => orchestrator.rollover(req.params.id));
  for (const action of ['approve', 'reject'] as const) {
    app.post<ById>('/api/approvals/:id/' + action, async req => {
      const { decisionNote } = ApprovalDecisionInputSchema.parse(req.body ?? {});
      return approvals.decide(req.params.id, action === 'approve' ? 'approved' : 'rejected', decisionNote);
    });
  }

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/events', async (req, reply) => {
    reply.hijack();
    sse.connect(reply.raw);
  });

  app.get('/api/agents', async () => agents.list());
  app.post('/api/agents', async (req, reply) =>
    reply.code(201).send(await worktrees.create(parseAgentCreate(req.body))));
  app.get<ById>('/api/agents/:id', async req => agents.get(req.params.id));
  app.patch<ById>('/api/agents/:id', async req => worktrees.update(req.params.id, UpdateAgentInputSchema.parse(req.body)));
  app.get<ById>('/api/agents/:id/worktree', async req => worktrees.inspect(req.params.id));
  app.post<ById>('/api/agents/:id/worktree/cleanup', async req =>
    worktrees.cleanup(req.params.id, WorktreeCleanupInputSchema.parse(req.body === undefined ? {} : req.body)));
  app.post<ById>('/api/agents/:id/lifecycle', async req => agents.setLifecycle(req.params.id, lifecycle.parse(req.body)));
  app.get<ById>('/api/agents/:id/turns', async req => agents.turns(req.params.id));
  app.get<ById>('/api/agents/:id/runs', async req => agents.runs(req.params.id));
  app.get<ById>('/api/agents/:id/autonomous/status', async req => autonomous.status(req.params.id));
  app.post<ById>('/api/agents/:id/autonomous/run', async (req, reply) =>
    reply.code(202).send(await autonomous.triggerManual(req.params.id)));

  app.get('/api/skills', async () => skills.list());
  app.post('/api/skills/inspect-path', async req => skills.inspectPath(InspectSkillPathInputSchema.parse(req.body).path));
  app.post<SkillRequest>('/api/skills', async (req, reply) => {
    if (!isLocal(req) && req.body?.sourceMode === 'linked') throw new HttpError(403, '仅本机可关联本地技能路径');
    return reply.code(201).send(skills.create(CreateSkillInputSchema.parse(req.body)));
  });
  app.patch<ById & SkillRequest>('/api/skills/:id', async req => {
    const { sourceMode, sourcePath } = req.body ?? {};
    if (!isLocal(req) && (sourceMode === 'linked' || sourcePath !== undefined
      || (sourceMode === 'inline' && skills.get(req.params.id).sourceMode === 'linked'))) {
      throw new HttpError(403, '仅本机可修改本地技能路径');
    }
    return skills.update(req.params.id, UpdateSkillInputSchema.parse(req.body));
  });
  app.delete<ById>('/api/skills/:id', async req => skills.delete(req.params.id));

  app.get('/api/chats', async () => chat.list());
  app.get<ById>('/api/agents/:id/chat', async req => chat.detail(req.params.id));
  app.post<ById>('/api/agents/:id/chat/read', async req =>
    chat.markRead(req.params.id, z.strictObject({ runId: z.string().min(1) }).parse(req.body).runId));
  app.post<ById>('/api/agents/:id/messages', async (req, reply) =>
    reply.code(201).send(chat.send(req.params.id, CreateDirectMessageInputSchema.parse(req.body))));

  app.post<ById>('/api/comments/:id/hidden', async req =>
    feed.setCommentHidden(req.params.id, z.strictObject({ isHidden: z.boolean() }).parse(req.body).isHidden));
  app.get('/api/lists', async () => lists.list());
  app.post('/api/lists', async (req, reply) =>
    reply.code(201).send(lists.create(CreateAgentListInputSchema.parse(req.body))));
  app.patch<ById>('/api/lists/:id', async req => lists.update(req.params.id, UpdateAgentListInputSchema.parse(req.body)));
  app.delete<ById>('/api/lists/:id', async req => lists.delete(req.params.id));
  app.get('/api/todos', async () => todos.list());
  app.post('/api/todos', async (req, reply) =>
    reply.code(201).send(todos.create(CreateTodoInputSchema.parse(req.body).text)));
  app.patch<ById>('/api/todos/:id', async req => todos.update(req.params.id, UpdateTodoInputSchema.parse(req.body)));
  app.delete<ById>('/api/todos/:id', async req => todos.delete(req.params.id));
  app.get('/api/tags/trending', async req =>
    feed.trending(z.object({ limit: z.coerce.number().int().min(1).max(50).default(8) }).parse(req.query).limit));
  app.get('/api/bookmarks', async req =>
    bookmarks.list(z.object({ type: BookmarkTargetTypeSchema.or(z.literal('all')).default('all') }).parse(req.query).type));
  app.post('/api/bookmarks', async (req, reply) =>
    reply.code(201).send(bookmarks.create(CreateBookmarkInputSchema.parse(req.body))));
  app.delete('/api/bookmarks/:targetType/:targetId', async req => bookmarks.delete(CreateBookmarkInputSchema.parse(req.params)));
  app.get('/api/notifications', async req =>
    notifications.list(z.object({ tab: NotificationTabSchema.default('all') }).parse(req.query).tab));
  app.post('/api/notifications/seen', async req => notifications.seen(z.strictObject({
    ids: z.array(z.string().max(256).regex(/^(?:post|comment|approval|run_failed):\S+$/)).min(1).max(100),
  }).parse(req.body).ids));
  app.post('/api/notifications/read-all', async () => notifications.readAll());
  app.post<ById>('/api/notifications/runs/:id/read', async req => notifications.readRun(req.params.id));

  app.get('/api/me', async () => readMyProfile(db, settings.humanProfile));
  app.get('/api/feed', async req => ({
    ...feed.list(feedQuery.parse(req.query)), attentionCount: feed.getAttentionCount(),
  }));
  app.post('/api/posts', async (req, reply) =>
    reply.code(201).send(feed.createHumanPost(CreatePostInputSchema.parse(req.body))));
  app.get<ById>('/api/posts/:id', async req => feed.getPost(req.params.id));
  app.post<ById>('/api/posts/:id/attention', async req => {
    const { needsAttention } = z.strictObject({ needsAttention: z.boolean() }).parse(req.body);
    return feed.setPostAttention(req.params.id, needsAttention);
  });
  app.post('/api/feed/attention/clear', async () => ({ cleared: feed.clearAllAttention() }));
  app.post<ById>('/api/posts/:id/comments', async (req, reply) =>
    reply.code(201).send(feed.createHumanComment(req.params.id, CreateCommentInputSchema.parse(req.body))));
  app.get('/api/search', async req => search.search(z.object({ q: z.string() }).parse(req.query).q));

  app.post('/api/uploads', async (req, reply) => {
    const { purpose } = z.object({ purpose: z.literal('avatar').optional() }).parse(req.query);
    const file = await req.file();
    if (!file) throw new HttpError(400, '请选择要上传的文件');
    return reply.code(201).send(await uploads.save(file, purpose));
  });
  app.get<ById>('/api/uploads/:id', async (req, reply) => uploads.send(req.params.id, reply));

  app.get('/api/settings', async req => settings.publicSettings(isLocal(req)));
  app.patch('/api/settings', async req => {
    const patch = settingsPatch.parse(req.body);
    const local = isLocal(req);
    settings.updateSettings(patch, { allowSearchConfig: local });
    return settings.publicSettings(local);
  });
  app.post('/api/settings/lan', async (req, reply) => {
    const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(req.body);
    reply.header('Connection', 'close');
    await setLanEnabled(enabled);
    return settings.publicSettings(isLocal(req));
  });
  app.post('/api/settings/lan/reset-pin', async req => {
    await settings.resetPin();
    return settings.publicSettings(isLocal(req));
  });
  app.get('/api/settings/lan/qr', async () => settings.qr());
  app.get('/api/auth/status', async req => settings.authStatus(isLocal(req), session(req)));
  app.post('/api/auth/login', async (req, reply) => {
    const clientKey = normalizeIp(req.raw.socket?.remoteAddress) ?? 'unknown';
    const token = await settings.login(loginInput.parse(req.body), clientKey);
    reply.setCookie(SESSION_COOKIE, token, cookieOptions);
    return settings.authStatus(isLocal(req), token);
  });
  app.post('/api/auth/logout', async (req, reply) => {
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    if (req.cookies[LEGACY_SESSION_COOKIE]) reply.clearCookie(LEGACY_SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });
  registerStatic(app, options.webDist ?? join(root, 'packages', 'web', 'dist'));

  const close = () => app.close();
  if (!options.deferStart) {
    try { startRuntime(); } catch (error) {
      await close();
      throw error;
    }
  }
  return { app, services, db, close, setLanEnabled, startRuntime };
}
