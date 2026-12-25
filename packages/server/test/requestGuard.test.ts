import { describe, expect, it } from 'vitest';
import { checkRequestOriginAndHost, normalizeIp, type RequestGuardInput } from '../src/utils/requestGuard.js';

function guard(overrides: Partial<RequestGuardInput> = {}) {
  return checkRequestOriginAndHost({
    method: 'GET',
    path: '/api/health',
    host: '127.0.0.1:4310',
    origin: undefined,
    fetchSite: undefined,
    fetchMode: undefined,
    isLocal: true,
    localAddress: '127.0.0.1',
    ...overrides,
  });
}

describe('normalizeIp', () => {
  it('trims, lowercases, and unwraps IPv4-mapped IPv6 addresses', () => {
    expect(normalizeIp(undefined)).toBeUndefined();
    expect(normalizeIp('   ')).toBeUndefined();
    expect(normalizeIp(' 127.0.0.1 ')).toBe('127.0.0.1');
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeIp('::FFFF:192.168.1.42')).toBe('192.168.1.42');
    expect(normalizeIp('::1')).toBe('::1');
    expect(normalizeIp('FE80::1')).toBe('fe80::1');
    expect(normalizeIp('::ffff:7f00:1')).toBe('::ffff:7f00:1');
  });
});

describe('checkRequestOriginAndHost', () => {
  it('allows canonical loopback hosts including Vite dev proxy and inject defaults', () => {
    for (const host of [
      '127.0.0.1',
      '127.0.0.1:4310',
      '127.0.0.1:5173',
      'localhost',
      'localhost:80',
      'LOCALHOST:4310',
      '[::1]',
      '[::1]:4310',
    ]) {
      expect(guard({ host }), host).toEqual({ ok: true });
    }
  });

  it('rejects malformed, non-canonical, and obfuscated Host headers', () => {
    for (const host of [
      undefined,
      '',
      ['127.0.0.1:4310', 'evil.com'],
      ' 127.0.0.1:4310',
      '127.0.0.1:0',
      '127.0.0.1:080',
      '127.0.0.1:65536',
      '127.0.0.1:99999',
      'user@127.0.0.1:4310',
      '127.0.0.1:4310/path',
      '0177.0.0.1:4310',
      '2130706433:4310',
      '0x7f000001:4310',
      '127.1:4310',
      '127.0.0.1.:4310',
    ]) {
      expect(guard({ host }), String(host)).toMatchObject({ ok: false, reason: 'invalid_host' });
    }
  });

  it('rejects DNS rebinding and non-loopback hosts on local sockets', () => {
    for (const host of [
      'evil.com',
      'evil.com:4310',
      'sub.localhost:4310',
      'localhost.:4310',
      '0.0.0.0:4310',
      '127.0.0.2:4310',
      '192.168.1.10:4310',
    ]) {
      expect(guard({ host }), host).toMatchObject({ ok: false, reason: 'forbidden_host' });
    }
  });

  it('enforces localAddress matching on LAN sockets and blocks external domains without a socket', () => {
    expect(guard({ isLocal: false, localAddress: '192.168.1.50', host: '192.168.1.50:4310' })).toEqual({ ok: true });
    expect(guard({ isLocal: false, localAddress: '::ffff:192.168.1.50', host: '192.168.1.50:4310' })).toEqual({ ok: true });
    expect(guard({ isLocal: false, localAddress: 'fe80::1', host: '[fe80::1]:4310' })).toEqual({ ok: true });

    for (const host of ['evil.com:4310', '192.168.1.99:4310', '127.0.0.1:4310', 'localhost:4310']) {
      expect(guard({ isLocal: false, localAddress: '192.168.1.50', host }), host).toMatchObject({
        ok: false,
        reason: 'forbidden_host',
      });
    }

    expect(guard({ isLocal: false, localAddress: undefined, host: 'localhost:80' })).toEqual({ ok: true });
    expect(guard({ isLocal: false, localAddress: undefined, host: '192.168.1.50:4310' })).toEqual({ ok: true });
    expect(guard({ isLocal: false, localAddress: undefined, host: '[fe80::1]:4310' })).toEqual({ ok: true });
    expect(guard({ isLocal: false, localAddress: undefined, host: 'evil.com:4310' })).toMatchObject({
      ok: false,
      reason: 'forbidden_host',
    });
  });

  it('validates Origin strictly against http scheme and Host', () => {
    expect(guard({ host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' })).toEqual({ ok: true });
    expect(guard({ host: 'localhost:80', origin: 'http://localhost' })).toEqual({ ok: true });
    expect(guard({ host: '[::1]:4310', origin: 'http://[::1]:4310' })).toEqual({ ok: true });
    expect(guard({
      isLocal: false,
      localAddress: '192.168.1.50',
      host: '192.168.1.50:4310',
      origin: 'http://192.168.1.50:4310',
    })).toEqual({ ok: true });

    for (const origin of [
      '',
      'null',
      ['http://127.0.0.1:4310'],
      ' http://127.0.0.1:4310',
      'http://127.0.0.1:4310/',
      'http://127.0.0.1:4310/api',
      'http://127.0.0.1:4310?x=1',
      'http://127.0.0.1:4310?',
      'http://127.0.0.1:4310#frag',
      'http://user@127.0.0.1:4310',
      'http://127.0.0.1:9999',
      'https://127.0.0.1:4310',
      'https://evil.com',
      'http://evil.com:4310',
    ]) {
      expect(guard({ origin }), String(origin)).toMatchObject({ ok: false, reason: 'forbidden_origin' });
    }
  });

  it('blocks cross-site mutations and non-navigate API/MCP fetches while allowing top-level GET navigations', () => {
    expect(guard({ method: 'POST', path: '/api/posts', fetchSite: 'same-origin' })).toEqual({ ok: true });
    expect(guard({ method: 'POST', path: '/api/posts', fetchSite: 'none' })).toEqual({ ok: true });
    expect(guard({ method: 'GET', path: '/api/health', fetchSite: 'cross-site', fetchMode: 'navigate' })).toEqual({ ok: true });
    expect(guard({ method: 'GET', path: '/', fetchSite: 'cross-site', fetchMode: 'navigate' })).toEqual({ ok: true });
    expect(guard({ method: 'GET', path: '/', fetchSite: 'cross-site' })).toEqual({ ok: true });

    for (const input of [
      { method: 'POST', path: '/api/posts', fetchSite: 'cross-site' },
      { method: 'PATCH', path: '/api/settings', fetchSite: 'same-site' },
      { method: 'DELETE', path: '/api/todos/1', fetchSite: 'cross-site' },
      { method: 'POST', path: '/', fetchSite: 'cross-site', fetchMode: 'navigate' },
      { method: 'GET', path: '/api/agents', fetchSite: 'cross-site', fetchMode: 'cors' },
      { method: 'GET', path: '/api/events', fetchSite: 'cross-site', fetchMode: 'no-cors' },
      { method: 'GET', path: '/api/health', fetchSite: 'cross-site' },
      { method: 'GET', path: '/mcp', fetchSite: 'cross-site', fetchMode: 'cors' },
      { method: 'GET', path: '/api/health', fetchSite: ['same-origin', 'cross-site'] },
    ] satisfies Partial<RequestGuardInput>[]) {
      expect(guard(input), JSON.stringify(input)).toMatchObject({ ok: false, reason: 'cross_site_request' });
    }
  });
});
