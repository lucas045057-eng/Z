import { isIP } from 'node:net';

export interface RequestGuardInput {
  method: string;
  path: string;
  host: string | string[] | undefined;
  origin: string | string[] | undefined;
  fetchSite: string | string[] | undefined;
  fetchMode: string | string[] | undefined;
  isLocal: boolean;
  localAddress: string | undefined;
}

export type RequestGuardRejection =
  | 'invalid_host'
  | 'forbidden_host'
  | 'forbidden_origin'
  | 'cross_site_request';

export type RequestGuardResult =
  | { ok: true }
  | { ok: false; reason: RequestGuardRejection; message: string };

const HOST_PATTERN = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::(\d{1,5}))?$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function reject(reason: RequestGuardRejection, message: string): RequestGuardResult {
  return { ok: false, reason, message };
}

function unbracket(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export function normalizeIp(address: string | undefined): string | undefined {
  if (!address) return undefined;
  const trimmed = address.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('::ffff:')) {
    const ipv4 = trimmed.slice('::ffff:'.length);
    if (isIP(ipv4) === 4) return ipv4;
  }
  return trimmed;
}

function parseHostHeader(host: string | string[] | undefined): URL | undefined {
  if (typeof host !== 'string' || host.length === 0) return undefined;
  const match = HOST_PATTERN.exec(host);
  if (!match) return undefined;
  const portStr = match[1];
  if (portStr !== undefined) {
    const portNum = Number(portStr);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || String(portNum) !== portStr) {
      return undefined;
    }
  }
  let url: URL;
  try {
    url = new URL('http://' + host);
  } catch {
    return undefined;
  }
  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return undefined;
  }
  if (!host.startsWith('[')) {
    const colon = host.indexOf(':');
    const rawHostname = (colon === -1 ? host : host.slice(0, colon)).toLowerCase();
    if (rawHostname !== url.hostname) return undefined;
  }
  return url;
}

function isAllowedHost(hostUrl: URL, isLocal: boolean, localAddress: string | undefined): boolean {
  if (isLocal) return LOOPBACK_HOSTS.has(hostUrl.hostname);
  const normalizedLocal = normalizeIp(localAddress);
  if (normalizedLocal !== undefined) {
    let expectedHost: string;
    if (isIP(normalizedLocal) === 6) {
      try {
        expectedHost = new URL('http://[' + normalizedLocal + ']').hostname;
      } catch {
        return false;
      }
    } else {
      expectedHost = normalizedLocal;
    }
    return hostUrl.hostname === expectedHost;
  }
  return hostUrl.hostname === 'localhost' || isIP(unbracket(hostUrl.hostname)) !== 0;
}

function isAllowedOrigin(origin: string | string[], hostUrl: URL): boolean {
  if (typeof origin !== 'string') return false;
  if (
    origin.length === 0
    || origin === 'null'
    || /\s/.test(origin)
    || origin.endsWith('/')
    || origin.includes('?')
    || origin.includes('#')
  ) {
    return false;
  }
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  return (
    originUrl.protocol === 'http:'
    && originUrl.username === ''
    && originUrl.password === ''
    && originUrl.pathname === '/'
    && originUrl.search === ''
    && originUrl.hash === ''
    && originUrl.host === hostUrl.host
  );
}

export function checkRequestOriginAndHost(input: RequestGuardInput): RequestGuardResult {
  const hostUrl = parseHostHeader(input.host);
  if (!hostUrl) return reject('invalid_host', '无效的主机名');
  if (!isAllowedHost(hostUrl, input.isLocal, input.localAddress)) {
    return reject('forbidden_host', '不允许的主机名');
  }
  if (input.origin !== undefined && !isAllowedOrigin(input.origin, hostUrl)) {
    return reject('forbidden_origin', '不允许的请求来源');
  }
  if (input.fetchSite !== undefined) {
    if (typeof input.fetchSite !== 'string') {
      return reject('cross_site_request', '不允许跨站请求');
    }
    const site = input.fetchSite.trim().toLowerCase();
    if (site !== 'same-origin' && site !== 'none') {
      const method = input.method.toUpperCase();
      const mode = typeof input.fetchMode === 'string' ? input.fetchMode.trim().toLowerCase() : undefined;
      const isApiOrMcp = input.path === '/mcp' || input.path === '/api' || input.path.startsWith('/api/');
      if ((method !== 'GET' && method !== 'HEAD') || (isApiOrMcp && mode !== 'navigate')) {
        return reject('cross_site_request', '不允许跨站请求');
      }
    }
  }
  return { ok: true };
}
