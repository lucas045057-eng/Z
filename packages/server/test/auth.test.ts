import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { AppSettingsPublicSchema, AuthStatusSchema, LanStatusSchema } from '@z/shared';
import { createApp } from '../src/server.js';
import { noLocalProviders } from './noLocalProviders.js';

let server: Awaited<ReturnType<typeof createApp>>;
beforeEach(async () => { server = await createApp({ dbPath: ':memory:' }); });
afterEach(async () => { vi.restoreAllMocks(); await server.close(); });
const remoteAddress = '192.168.5.6';
const lan = (url: string, cookie = '') => server.app.inject({ url, remoteAddress, headers: { cookie } });
const settings = async () => AppSettingsPublicSchema.parse((await server.app.inject('/api/settings')).json());

async function login(payload: { pin: string } | { pairToken: string }) {
  const result = await server.app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress, payload });
  expect(result.statusCode).toBe(200);
  const cookie = String(result.headers['set-cookie']);
  expect(cookie).toMatch(/HttpOnly/i);
  expect(cookie).toMatch(/SameSite=Lax/i);
  return cookie.split(';')[0]!;
}

it('allows IPv4, mapped IPv4 and IPv6 loopback, rejects even spoofed LAN clients while disabled', async () => {
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const res = await server.app.inject({ url: '/api/settings', remoteAddress: address });
    expect(res.statusCode).toBe(200);
    expect(res.json().lanPinPlain).toMatch(/^\d{6}$/);
  }
  for (const url of ['/api/agents', '/api/health', '/api/auth/status', '/']) {
    const res = await server.app.inject({ url, remoteAddress, headers: { 'x-forwarded-for': '127.0.0.1' } });
    expect(res.statusCode).toBe(403);
  }
});

it('allows only the public API method/path pairs and static paths on an enabled LAN', async () => {
  await server.setLanEnabled(true);
  expect((await lan('/api/health')).json()).toEqual({ ok: true });
  expect(AuthStatusSchema.parse((await lan('/api/auth/status')).json())).toEqual({
    authenticated: false, isLoopback: false, lanEnabled: true, requiresPin: true,
  });
  expect((await lan('/login')).statusCode).toBe(404);
  for (const url of ['/api/agents', '/api/agents?x=x', '/api/auth/login', '/api/feed', '/api/events', '/api/todos',
    '/api/uploads/test', '/api/health/other', '/api/auth/status/other', '/api/%61gents']) {
    expect((await lan(url)).statusCode).toBe(401);
  }
  const invalid = (await settings()).lanPinPlain === '123456' ? '234567' : '123456';
  const denied = await server.app.inject({ method: 'POST', remoteAddress, url: '/api/auth/login', payload: { pin: invalid } });
  expect(denied.statusCode).toBe(401);
  expect(denied.headers['set-cookie']).toBeUndefined();
  expect((await server.app.inject({ method: 'POST', remoteAddress, url: '/api/health' })).statusCode).toBe(401);
  expect((await server.app.inject({ method: 'POST', remoteAddress, url: '/api/todos', payload: { text: '测试' } })).statusCode).toBe(401);
});

it('accepts PIN or pairing token, hides LAN secrets, supports logout and rejects tampering', async () => {
  vi.spyOn(os, 'networkInterfaces').mockReturnValue({
    wifi: [{ address: '192.168.42.5', family: 'IPv4', internal: false,
      cidr: '192.168.42.5/24', mac: '00:00:00:00:00:00', netmask: '255.255.255.0' }],
  });
  const { app } = server;
  await app.inject({ method: 'POST', url: '/api/settings/lan', payload: { enabled: true } });
  const { lanPinPlain, lanPairToken } = await settings();
  const qr = LanStatusSchema.parse((await app.inject('/api/settings/lan/qr')).json());
  expect(qr.url).toBe('http://192.168.42.5:4310/');
  expect(qr.qrDataUrl).toMatch(/^data:image\/png;base64,/);
  for (const data of [{ pin: lanPinPlain! }, { pairToken: lanPairToken! }]) {
    const cookie = await login(data);
    expect((await lan('/api/agents', cookie)).statusCode).toBe(200);
    expect((await lan('/api/agents', cookie + 'x')).statusCode).toBe(401);
    expect((await lan('/api/auth/status', cookie)).json()).toMatchObject({ authenticated: true, requiresPin: false });
    const result = await lan('/api/settings', cookie);
    expect(result.body).not.toMatch(/lanPinPlain|lanPairToken|sessionSecret|lanPinHash/);
    expect(result.body).not.toContain(lanPairToken);
    expect((await lan('/api/settings/lan/qr', cookie)).statusCode).toBe(403);
    const update = await app.inject({ method: 'PATCH', remoteAddress, url: '/api/settings', headers: { cookie },
      payload: { humanProfile: { displayName: '花园主人' } } });
    expect(update.json().humanProfile.displayName).toBe('花园主人');
    expect(update.body).not.toMatch(/lanPinPlain|lanPairToken/);
    const logout = await app.inject({ method: 'POST', remoteAddress, url: '/api/auth/logout', headers: { cookie } });
    expect(logout.headers['set-cookie']).toContain('Max-Age=0');
  }
});

it('keeps LAN switching and credential rotation local even for paired clients', async () => {
  await server.setLanEnabled(true);
  const before = await settings();
  const cookie = await login({ pairToken: before.lanPairToken! });
  for (const url of ['/api/settings/lan/reset-pin', '/api/settings/lan']) {
    const res = await server.app.inject({ method: 'POST', remoteAddress, url,
      headers: { cookie, 'x-forwarded-for': '127.0.0.1' }, payload: { enabled: false } });
    expect(res.statusCode).toBe(403);
  }
  expect(await settings()).toEqual(before);
  expect((await lan('/api/feed', cookie)).statusCode).toBe(200);
});

it('reports an unavailable pairing URL while offline', async () => {
  vi.spyOn(os, 'networkInterfaces').mockReturnValue({});
  const result = await server.app.inject('/api/settings/lan/qr');
  expect(result.json()).toEqual({ enabled: false, url: null });
});

it('rotates PIN, pairing token and session signing key together', async () => {
  await server.setLanEnabled(true);
  const old = await settings();
  const cookie = await login({ pin: old.lanPinPlain! });
  const reset = await server.app.inject({ method: 'POST', url: '/api/settings/lan/reset-pin' });
  expect(reset.statusCode).toBe(200);
  const current = await settings();
  expect(current.lanPinPlain).not.toBe(old.lanPinPlain);
  expect(current.lanPairToken).not.toBe(old.lanPairToken);
  for (const payload of [{ pin: old.lanPinPlain }, { pairToken: old.lanPairToken }]) {
    expect((await server.app.inject({ method: 'POST', remoteAddress, url: '/api/auth/login', payload })).statusCode).toBe(401);
  }
  expect((await lan('/api/feed', cookie)).statusCode).toBe(401);
  expect((await lan('/api/feed', await login({ pin: current.lanPinPlain! }))).statusCode).toBe(200);
  await server.setLanEnabled(false);
  expect((await lan('/api/feed', cookie)).statusCode).toBe(403);
});

it.each([false, true])('reopens persisted settings and credentials (legacy=%s)', async legacy => {
  const dir = mkdtempSync(join(process.cwd(), '.test-settings-'));
  try {
    await server.close();
    const options = { dataDir: dir, port: 4521, providerOptions: noLocalProviders };
    server = await createApp({ ...options, dbPath: legacy ? join(dir, 'backyard.sqlite') : undefined });
    await server.setLanEnabled(true);
    const previous = await settings();
    const current = await login({ pairToken: previous.lanPairToken! });
    expect(current).toMatch(/^z_session=/);
    const cookie = legacy ? current.replace(/^z_session=/, 'backyard_session=') : current;
    await server.close();
    server = await createApp(options);
    expect(existsSync(join(dir, 'z.sqlite'))).toBe(!legacy);
    expect(await settings()).toEqual(previous);
    expect((await lan('/api/feed', cookie)).statusCode).toBe(200);
    const logout = await server.app.inject({ method: 'POST', remoteAddress, url: '/api/auth/logout', headers: { cookie } });
    expect(String(logout.headers['set-cookie'])).toContain(cookie.split('=')[0] + '=; Max-Age=0');
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('blocks DNS rebinding, cross-origin Origin, and cross-site Sec-Fetch-Site while allowing Vite dev proxy loopback', async () => {
  const rebindLoopback = await server.app.inject({ url: '/api/settings', headers: { host: 'evil.com:4310' } });
  expect(rebindLoopback.statusCode).toBe(403);
  expect(rebindLoopback.json().code).toBe('forbidden_host');

  const octalHost = await server.app.inject({ url: '/api/health', headers: { host: '0177.0.0.1:4310' } });
  expect(octalHost.statusCode).toBe(403);
  expect(octalHost.json().code).toBe('invalid_host');

  const crossOrigin = await server.app.inject({
    method: 'POST',
    url: '/api/posts',
    headers: { host: '127.0.0.1:4310', origin: 'http://evil.com' },
    payload: { body: 'x' },
  });
  expect(crossOrigin.statusCode).toBe(403);
  expect(crossOrigin.json().code).toBe('forbidden_origin');

  const crossPort = await server.app.inject({
    method: 'POST',
    url: '/api/posts',
    headers: { host: '127.0.0.1:4310', origin: 'http://127.0.0.1:9999' },
    payload: { body: 'x' },
  });
  expect(crossPort.statusCode).toBe(403);
  expect(crossPort.json().code).toBe('forbidden_origin');

  const crossSitePost = await server.app.inject({
    method: 'POST',
    url: '/api/posts',
    headers: { host: '127.0.0.1:4310', 'sec-fetch-site': 'cross-site' },
    payload: { body: 'x' },
  });
  expect(crossSitePost.statusCode).toBe(403);
  expect(crossSitePost.json().code).toBe('cross_site_request');

  const crossSiteMcp = await server.app.inject({
    method: 'GET',
    url: '/mcp',
    headers: { host: '127.0.0.1:4310', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
  });
  expect(crossSiteMcp.statusCode).toBe(403);
  expect(crossSiteMcp.json().code).toBe('cross_site_request');

  const crossSiteNav = await server.app.inject({
    method: 'GET',
    url: '/api/health',
    headers: { host: '127.0.0.1:4310', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
  });
  expect(crossSiteNav.statusCode).toBe(200);

  const viteLoopback = await server.app.inject({
    method: 'GET',
    url: '/api/health',
    headers: { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'same-origin' },
  });
  expect(viteLoopback.statusCode).toBe(200);

  await server.setLanEnabled(true);
  const rebindLan = await server.app.inject({
    url: '/api/health',
    remoteAddress,
    headers: { host: 'evil.com:4310' },
  });
  expect(rebindLan.statusCode).toBe(403);
  expect(rebindLan.json().code).toBe('forbidden_host');

  const lanCrossOrigin = await server.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress,
    headers: { host: '192.168.5.10:4310', origin: 'https://evil.com' },
    payload: { pin: '000000' },
  });
  expect(lanCrossOrigin.statusCode).toBe(403);
  expect(lanCrossOrigin.json().code).toBe('forbidden_origin');
});

it('rate-limits PIN brute force with 429 + Retry-After, resists X-Forwarded-For spoofing, and resets on reset-pin / disabling LAN', async () => {
  await server.close();
  server = await createApp({
    dbPath: ':memory:',
    loginRateLimit: { maxFailures: 3, baseLockoutMs: 30_000, globalPinMaxFailures: 10 },
  });
  await server.setLanEnabled(true);
  const { lanPinPlain } = await settings();
  const wrongPin = lanPinPlain === '123456' ? '234567' : '123456';

  for (let i = 0; i < 3; i++) {
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress,
      headers: { 'x-forwarded-for': `10.0.0.${i + 1}` },
      payload: { pin: wrongPin },
    });
    expect(res.statusCode).toBe(401);
  }

  const blocked = await server.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress,
    headers: { 'x-forwarded-for': '10.9.9.9' },
    payload: { pin: lanPinPlain! },
  });
  expect(blocked.statusCode).toBe(429);
  expect(blocked.json().code).toBe('LOGIN_RATE_LIMITED');
  expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

  expect((await server.app.inject({ method: 'POST', url: '/api/settings/lan/reset-pin' })).statusCode).toBe(200);
  const rotated = await settings();
  expect(await login({ pin: rotated.lanPinPlain! })).toMatch(/^z_session=/);

  const wrong2 = rotated.lanPinPlain === '123456' ? '234567' : '123456';
  for (let i = 0; i < 3; i++) {
    expect((await server.app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress, payload: { pin: wrong2 },
    })).statusCode).toBe(401);
  }
  expect((await server.app.inject({
    method: 'POST', url: '/api/auth/login', remoteAddress, payload: { pin: rotated.lanPinPlain! },
  })).statusCode).toBe(429);

  await server.setLanEnabled(false);
  await server.setLanEnabled(true);
  expect(await login({ pin: rotated.lanPinPlain! })).toMatch(/^z_session=/);
});

it('rejects concurrent wrong-PIN bursts synchronously and keeps QR pairToken working during global PIN lockout', async () => {
  await server.close();
  server = await createApp({
    dbPath: ':memory:',
    loginRateLimit: { maxFailures: 3, baseLockoutMs: 30_000, globalPinMaxFailures: 4, globalPinLockoutMs: 60_000 },
  });
  await server.setLanEnabled(true);
  const { lanPinPlain, lanPairToken } = await settings();
  const wrongPin = lanPinPlain === '123456' ? '234567' : '123456';

  const burst = await Promise.all(Array.from({ length: 6 }, () => server.app.inject({
    method: 'POST', url: '/api/auth/login', remoteAddress: '192.168.5.20', payload: { pin: wrongPin },
  })));
  expect(burst.filter(res => res.statusCode === 401)).toHaveLength(3);
  expect(burst.filter(res => res.statusCode === 429)).toHaveLength(3);

  const fourthGlobal = await server.app.inject({
    method: 'POST', url: '/api/auth/login', remoteAddress: '192.168.5.21', payload: { pin: wrongPin },
  });
  expect(fourthGlobal.statusCode).toBe(401);

  const globalBlocked = await server.app.inject({
    method: 'POST', url: '/api/auth/login', remoteAddress: '192.168.5.22', payload: { pin: lanPinPlain! },
  });
  expect(globalBlocked.statusCode).toBe(429);
  expect(globalBlocked.json().code).toBe('LOGIN_RATE_LIMITED');
  expect(Number(globalBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

  const qrRes = await server.app.inject({
    method: 'POST', url: '/api/auth/login', remoteAddress: '192.168.5.22', payload: { pairToken: lanPairToken! },
  });
  expect(qrRes.statusCode).toBe(200);
});
