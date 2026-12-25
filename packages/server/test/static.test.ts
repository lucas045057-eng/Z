import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createApp } from '../src/server.js';

const index = '<!doctype html><title>Z</title>';
const headers = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };
let dir: string;
let webDist: string;
let server: Awaited<ReturnType<typeof createApp>>;

beforeEach(async () => {
  dir = mkdtempSync(join(process.cwd(), '.test-web-'));
  webDist = join(dir, 'packages', 'web', 'dist');
  mkdirSync(join(webDist, 'assets'), { recursive: true });
  writeFileSync(join(webDist, 'index.html'), index);
  writeFileSync(join(webDist, 'assets', 'app-C7p.js'), 'export default 42;');
  writeFileSync(join(webDist, 'assets', 'app-A1b.css'), 'main { color: green }');
  server = await createApp({ dbPath: ':memory:', dataDir: dir, webDist });
});

afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

it('serves the entry page and client-side deep links without caching HTML', async () => {
  for (const url of ['/', '/index.html', '/agents/123?tab=history', '/posts/example', '/future/page/']) {
    const res = await server.app.inject({ url, headers });
    expect(res.statusCode, url).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.body).toBe(index);
  }
  for (const url of ['/agents/123', '/me', '/notifications', '/bookmarks', '/lists', '/lists/abc', '/tags/宣传片', '/chat', '/chat/demo', '/skills']) {
    expect((await server.app.inject(url)).body, url).toBe(index);
    expect((await server.app.inject({ url, headers: { accept: '*/*' } })).body, url).toBe(index);
  }
});

it('serves Vite assets with their MIME types and long-lived immutable caching', async () => {
  for (const [url, mime, content] of [
    ['/assets/app-C7p.js?v=123', 'javascript', 'export default 42;'],
    ['/assets/app-A1b.css', 'text/css', 'main { color: green }'],
  ] as const) {
    const res = await server.app.inject(url);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain(mime);
    expect(res.headers['cache-control']).toMatch(/max-age=31536000.*immutable/);
    expect(res.body).toBe(content);
  }
});

it('serves local provider icons as SVG with MIME sniffing disabled', async () => {
  const icon = readFileSync(new URL('../../web/public/icons/claude_code.svg', import.meta.url), 'utf8');
  mkdirSync(join(webDist, 'icons'));
  writeFileSync(join(webDist, 'icons', 'claude_code.svg'), icon);
  const res = await server.app.inject('/icons/claude_code.svg');
  expect(res.statusCode).toBe(200);
  expect(res.headers['content-type']).toContain('image/svg+xml');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.body).toBe(icon);
});

it('keeps JSON errors for reserved routes, missing assets and non-HTML requests', async () => {
  // Even accidentally bundled files must not shadow a reserved route.
  mkdirSync(join(webDist, 'api'));
  writeFileSync(join(webDist, 'api', 'nope'), 'wrong route');
  expect((await server.app.inject({ url: '/mcp', headers })).statusCode).toBe(401);
  for (const url of ['/api', '/api/nope', '/%61pi/nope', '/mcp/tools', '/assets/missing', '/missing.js']) {
    const res = await server.app.inject({ url, headers });
    expect(res.statusCode, url).toBe(404);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.json().error).toBeTruthy();
  }
  expect((await server.app.inject({ method: 'POST', url: '/agents/123', headers })).statusCode).toBe(404);
  const json = await server.app.inject({ url: '/agents/123', headers: { accept: 'application/json' } });
  expect(json.statusCode).toBe(404);
});

it('denies traversal, Windows path aliases and links outside the distribution', async () => {
  const outside = join(webDist, '..', 'dist-private');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret'), 'private data');
  symlinkSync(outside, join(webDist, 'redirect'), 'junction');
  for (const url of [
    '/..%2fdist-private/secret', '/%2e%2e%5cdist-private%5csecret', '/%252e%252e%252fdist-private/secret',
    '/redirect/secret', '/C%3A%5Cprivate', '/index.html%3Astream', '/%00file', '/.env',
  ]) {
    const res = await server.app.inject({ url, headers });
    expect([400, 403, 404], url).toContain(res.statusCode);
    expect(res.body).not.toContain('private data');
    expect(res.body).not.toContain(index);
  }
});

it('keeps the login page reachable on an enabled LAN without opening up the API', async () => {
  const get = (url: string) => server.app.inject({ url, headers, remoteAddress: '192.168.3.3' });
  expect((await get('/')).statusCode).toBe(403);
  await server.setLanEnabled(true);
  expect((await get('/')).body).toBe(index);
  expect((await get('/assets/app-C7p.js')).statusCode).toBe(200);
  expect((await get('/api/feed')).statusCode).toBe(401);
  expect((await get('/api/nope')).statusCode).toBe(401);
  expect((await get('/mcp')).statusCode).toBe(403);
});

it('keeps the backend available without a web build', async () => {
  rmSync(webDist, { recursive: true });
  expect((await server.app.inject('/api/health')).json()).toEqual({ ok: true });
  expect((await server.app.inject({ url: '/', headers })).statusCode).toBe(404);
});

it('uses the sibling web package by default, including its actual Vite entry when built', async () => {
  const entry = new URL('../../web/dist/index.html', import.meta.url);
  const actual = await createApp({ dbPath: ':memory:' });
  try {
    const res = await actual.app.inject({ url: '/agents/123', headers });
    if (!existsSync(entry)) {
      expect(res.statusCode).toBe(404);
      return;
    }
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(readFileSync(entry, 'utf8'));
    const script = res.body.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
    expect(script).toBeTruthy();
    const asset = await actual.app.inject(script!);
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['cache-control']).toContain('immutable');
  } finally {
    await actual.close();
  }
});
