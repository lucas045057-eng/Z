import { it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { MeResponseSchema, type Post } from '@z/shared';
import { createApp } from '../src/server.js';
import { listenForFetch } from './listenForFetch.js';

let server: Awaited<ReturnType<typeof createApp>>;
afterEach(async () => { await server?.close(); });

it('uses a real listener, sends SSE events and can rebind in both directions on the same port', async () => {
  server = await createApp({ dbPath: ':memory:', port: 0, heartbeatMs: 30 });
  const { app } = server;
  const url = await listenForFetch(app);
  const bound = () => app.server.address() as AddressInfo;
  const get = (path: string) => fetch(url + path);
  expect(await (await get('/api/health')).json()).toEqual({ ok: true });
  const events = await get('/api/events');
  expect(events.headers.get('content-type')).toContain('text/event-stream');
  const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  async function until(part: string) {
    while (!text.includes(part)) {
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE closed early');
      text += value;
    }
  }
  await until(': ping');
  const humanProfile = { displayName: '小周', avatar: '🌿', handle: 'zhou', bio: '写字', location: '上海' };
  const edited = await fetch(url + '/api/settings', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ humanProfile }),
  });
  expect(edited.status).toBe(200);
  expect(await edited.json()).toMatchObject({ humanProfile });
  await until('event: settings.updated');
  expect(text).toContain('"handle":"zhou"');
  expect(text).not.toMatch(/lanPinPlain|lanPairToken/);
  await fetch(url + '/api/posts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"body":"from HTTP"}' });
  await until('event: post.created');
  expect(text).toContain('from HTTP');
  const { agent } = server.services.agents.create({ displayName: 'News', adapterType: 'codex_cli', workspacePath: process.cwd() });
  server.services.feed.createAgentPost(agent.id, { body: '日报'.repeat(80_000) });
  await until('event: attention.count');
  expect(text).toContain('"count":1');
  async function toggle(enabled: boolean) {
    const res = await fetch(url + '/api/settings/lan', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ lanEnabled: enabled });
    expect(bound().address).toBe(enabled ? '0.0.0.0' : '127.0.0.1');
    expect((await get('/api/feed')).status).toBe(200);
  }
  await toggle(true);
  await reader.cancel();
  await toggle(false);
});

function stageImages(...ids: string[]) {
  const insert = server.db.prepare(`INSERT INTO attachments
    (id, owner_type, original_name, stored_rel_path, mime_type, size_bytes, is_image, created_at)
    VALUES (?, 'post', ?, ?, 'image/png', 12, 1, '2026-10-02T00:00:00.000Z')`);
  for (const id of ids) insert.run(id, id + '.png', '2026-10/' + id + '.png');
}

it('filters the HTTP feed by author, category and images on the post itself', async () => {
  server = await createApp({ dbPath: ':memory:', deferStart: true });
  const { app, services: { agents, feed } } = server;
  const { agent } = agents.create({ displayName: 'Editor', adapterType: 'claude_code', workspacePath: process.cwd() });
  stageImages('on-post', 'on-comment');
  const memo = feed.createHumanPost({ body: '日记' });
  feed.createHumanComment(memo.id, { body: '', attachmentIds: ['on-comment'] });
  const work = feed.createHumanPost({ body: '@editor 请处理', category: 'work', attachmentIds: ['on-post'] });
  const report = feed.createAgentPost(agent.id, { body: '已处理' });
  async function ids(query: string) {
    const response = await app.inject('/api/feed?' + query);
    expect(response.statusCode).toBe(200);
    return response.json().items.map((post: Post) => post.id);
  }
  expect(await ids('authorType=human')).toEqual([work.id, memo.id]);
  expect(await ids('authorType=human&category=memo')).toEqual([memo.id]);
  expect(await ids('authorType=agent')).toEqual([report.id]);
  expect(await ids('hasMedia=true')).toEqual([work.id]);
  expect(await ids('hasMedia=false&authorType=human')).toEqual([memo.id]);
  for (const query of ['authorType=me', 'category=all', 'hasMedia=0']) {
    expect((await app.inject('/api/feed?' + query)).statusCode).toBe(400);
  }
});

it('returns the current profile, human activity and images linked to posts and replies', async () => {
  server = await createApp({ dbPath: ':memory:', deferStart: true });
  const { db, app, services: { agents, feed } } = server;
  const profile = { displayName: '春', avatar: '🌱', handle: 'spring', bio: '软件开发', location: '成都', website: 'https://spring.example/' };
  const patch = (humanProfile: object) => app.inject({ method: 'PATCH', url: '/api/settings', payload: { humanProfile } });
  expect((await patch({ ...profile, handle: ' spring ', location: ' 成都 ' })).json().humanProfile).toEqual(profile);
  expect((await patch({ bio: 'x'.repeat(301) })).statusCode).toBe(400);
  expect((await patch({ website: 'javascript:alert(1)' })).statusCode).toBe(400);
  expect((await patch({ website: '' })).json().humanProfile.website).toBe('');
  await patch({ website: profile.website });
  expect((await patch({ displayName: '春' })).json().humanProfile).toEqual(profile);
  const { agent } = agents.create({ displayName: 'Editor', adapterType: 'claude_code', workspacePath: process.cwd() });
  agents.setLifecycle(agents.create({ displayName: 'Quiet', adapterType: 'claude_code', workspacePath: process.cwd() }).agent.id, 'muted');
  agents.setLifecycle(agents.create({ displayName: 'Old', adapterType: 'claude_code', workspacePath: process.cwd() }).agent.id, 'archived');
  stageImages('human-photo', 'report-photo', 'reply-photo', 'agent-reply', 'pending', 'orphan', 'avatar');
  db.exec(`UPDATE attachments SET owner_id='gone' WHERE id='orphan';
    UPDATE attachments SET owner_type='agent_avatar', owner_id='a' WHERE id='avatar'`);
  const archived = feed.createHumanPost({ body: '旧备忘' });
  db.prepare('UPDATE posts SET is_archived=1 WHERE id=?').run(archived.id);
  const note = feed.createHumanPost({ body: '日记', attachmentIds: ['human-photo'] });
  feed.createHumanPost({ body: '@editor 帮我校对' });
  const report = feed.createAgentPost(agent.id, { body: '稿件', attachmentIds: ['report-photo'] });
  const first = feed.createHumanComment(note.id, { body: '补充' });
  const reply = feed.createHumanComment(report.id, {
    body: '请看截图', attachmentIds: ['reply-photo'], evidence: { links: ['https://example.com'] },
  });
  const followup = feed.createAgentComment(agent.id, note.id, { body: '', attachmentIds: ['agent-reply'] });
  const result = await app.inject('/api/me');
  expect(result.statusCode).toBe(200);
  const me = MeResponseSchema.parse(result.json());
  expect(me.profile).toEqual(profile);
  expect(me.counts).toEqual({ posts: 2, memos: 1, replies: 2, media: 4, activeAgents: 1, archivedAgents: 1 });
  expect(me.replies).toEqual([
    { comment: reply, postId: report.id, postBodyExcerpt: '稿件', postAuthorName: 'Editor', postAuthorAgentId: agent.id },
    { comment: first, postId: note.id, postBodyExcerpt: '日记', postAuthorName: '春', postAuthorAgentId: null },
  ]);
  expect(me.media).toMatchObject([
    { attachment: followup.attachments[0], postId: note.id, commentId: followup.id, authorName: 'Editor' },
    { attachment: reply.attachments[0], postId: report.id, commentId: reply.id, authorName: '春' },
    { attachment: report.attachments[0], postId: report.id, commentId: null, authorName: 'Editor' },
    { attachment: note.attachments[0], postId: note.id, commentId: null, authorName: '春' },
  ]);
  expect(me.media[0]?.createdAt).toBe('2026-10-02T00:00:00.000Z');
});

it('counts beyond preview limits and breaks timestamp ties newest-first', async () => {
  server = await createApp({ dbPath: ':memory:', deferStart: true });
  const { db, app, services: { feed } } = server;
  const empty = MeResponseSchema.parse((await app.inject('/api/me')).json());
  expect(empty).toMatchObject({ profile: { displayName: '我', avatar: '🌱' }, replies: [], media: [],
    counts: { posts: 0, memos: 0, replies: 0, media: 0, activeAgents: 0, archivedAgents: 0 } });
  const attachmentIds = Array.from({ length: 61 }, (_, i) => 'photo-' + i);
  stageImages(...attachmentIds);
  const note = feed.createHumanPost({ body: '图'.repeat(4000), attachmentIds });
  const add = db.prepare(`INSERT INTO comments(id, post_id, author_type, body, created_at)
    VALUES (?, ?, 'human', '同一时刻', '2026-10-03T00:00:00.000Z')`);
  for (let i = 0; i < 51; i++) add.run('c' + i, note.id);
  const me = MeResponseSchema.parse((await app.inject('/api/me')).json());
  expect(me.counts).toMatchObject({ replies: 51, media: 61 });
  expect(me.replies).toHaveLength(50);
  expect(me.replies[0]?.comment.id).toBe('c50');
  expect(me.replies[0]!.postBodyExcerpt.length).toBeLessThan(4000);
  expect(me.media).toHaveLength(60);
  expect(me.media[0]?.attachment.id).toBe('photo-60');
});

it('hydrates routes, paginates and tracks attention after replies and bulk clear', async () => {
  server = await createApp({ dbPath: ':memory:', deferStart: true });
  const { app, services } = server;
  const { agent } = services.agents.create({ displayName: 'Test', adapterType: 'codex_cli', workspacePath: process.cwd(), category: 'work' });
  const post = services.feed.createAgentPost(agent.id, { body: '本周汇报' });
  const created = await app.inject({ method: 'POST', url: '/api/posts', payload: { body: '@test follow up' } });
  expect(created.statusCode).toBe(201);
  const first = (await app.inject('/api/feed?limit=1')).json();
  expect(first.attentionCount).toBe(1); // The only pending post is on the next page.
  expect(first.items[0].activeRuns).toHaveLength(1);
  expect((await app.inject('/api/feed?limit=1&cursor=' + encodeURIComponent(first.nextCursor))).json().items[0].id).toBe(post.id);
  const attention = async () => (await app.inject('/api/feed?tab=all')).json().attentionCount;
  expect(await attention()).toBe(1);
  expect((await app.inject('/api/feed?tab=agents&agentId=' + agent.id)).json().items[0].authorAgent.id).toBe(agent.id);
  const url = '/api/posts/' + post.id;
  const reply = await app.inject({ method: 'POST', url: url + '/comments', payload: { body: '请再检查' } });
  expect(reply.statusCode).toBe(201);
  expect((await app.inject(url)).json().comments[0].id).toBe(reply.json().id);
  expect(await attention()).toBe(0);
  expect((await app.inject('/api/search?q=' + encodeURIComponent('再检查'))).json()[0].postId).toBe(post.id);
  await app.inject({ method: 'POST', url: url + '/attention', payload: { needsAttention: true } });
  expect(await attention()).toBe(1);
  await app.inject({ method: 'POST', url: '/api/feed/attention/clear' });
  for (const tab of ['work', 'info', 'attention']) {
    expect((await app.inject('/api/feed?tab=' + tab)).statusCode).toBe(400);
  }
  expect(await attention()).toBe(0);
  expect((await app.inject('/api/feed?tab=nope')).statusCode).toBe(400);
  expect((await app.inject({ method: 'POST', url: '/api/posts', payload: { body: ' ' } })).statusCode).toBe(400);
});

it('returns 404 for retired routes, including for clients requesting HTML', async () => {
  server = await createApp({ dbPath: ':memory:', deferStart: true });
  const { agent } = server.services.agents.create({ displayName: 'Test', adapterType: 'codex_cli', workspacePath: process.cwd() });
  const agentPath = '/api/agents/' + agent.id;
  for (const [method, url] of [
    ['GET', '/api/presets'], ['GET', '/api/v1/inbox'], ['POST', '/api/v1/posts'],
    ['POST', '/api/models/discover'], ['POST', agentPath + '/rotate-token'], ['GET', agentPath + '/terminal/ws'],
    ['POST', agentPath + '/terminal/restart'], ['DELETE', agentPath + '/terminal'],
  ] as const) {
    const response = await server.app.inject({ method, url, headers: { accept: 'text/html' } });
    expect(response.statusCode, url).toBe(404);
  }
});
