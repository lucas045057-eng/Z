import { lookup } from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { withWindowsProxy } from './cliProcess.js';

export interface FetchOptions {
  fetch?: typeof fetch;
  lookup?: (hostname: string, options: { all: true; verbatim: true }) => Promise<readonly { address: string }[]>;
  proxyEnv?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  onAttempt?: () => void;
}

const privateNetworks = new BlockList();
const blocked = new BlockList();
for (const [network, prefix] of [
  ['10.0.0.0', 8], ['127.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['::1', 128], ['fc00::', 7],
] as const) privateNetworks.addSubnet(network, prefix, isIP(network) === 6 ? 'ipv6' : 'ipv4');
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['100.64.0.0', 10], ['169.254.0.0', 16], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ['::', 128], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['2002::', 16], ['2001::', 32],
] as const) blocked.addSubnet(network, prefix, isIP(network) === 6 ? 'ipv6' : 'ipv4');

function allowed(address: string, localSearch: boolean) {
  const family = isIP(address);
  if (!family || address.includes('%')) return false;
  if (family === 6) {
    const normalized = new URL('http://[' + address + ']').hostname;
    const mapped = /^\[::ffff:([\da-f]+):([\da-f]+)\]$/.exec(normalized);
    if (mapped) {
      const octets = mapped.slice(1).flatMap(hex => [parseInt(hex, 16) >> 8, parseInt(hex, 16) & 255]);
      return allowed(octets.join('.'), localSearch);
    }
    if (privateNetworks.check(address, 'ipv6')) return localSearch;
    return /^\[[23][\da-f]{3}:/.test(normalized) && !blocked.check(address, 'ipv6');
  }
  return !blocked.check(address) && (localSearch || !privateNetworks.check(address));
}

function targetHost(url: URL, localSearch: boolean) {
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    (!localSearch && /(^|\.)(localhost|local|internal)$/i.test(host))) return;
  return host;
}

// Validate evidence without making an extra network request. Fetches still check every DNS result below.
export function isPublicSourceUrl(value: string): boolean {
  const url = URL.parse(value);
  const host = url && targetHost(url, false);
  return !!host && (!isIP(host) || allowed(host, false));
}

async function resolveTarget(url: URL, options: FetchOptions, localSearch: boolean) {
  const host = targetHost(url, localSearch);
  if (!host) throw new Error('Blocked URL');
  const resolve: NonNullable<FetchOptions['lookup']> = options.lookup ?? lookup;
  const addresses = isIP(host) ? [{ address: host }] : await resolve(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => !allowed(address, localSearch))) throw new Error('Blocked address');
  return addresses[0]!.address;
}

type Query = { method?: 'POST'; headers?: Record<string, string>; body?: string };
function pinnedRequest(url: URL, address: string, signal: AbortSignal, query: Query, env: NodeJS.ProcessEnv) {
  const secure = url.protocol === 'https:';
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const proxyEnv = { ...env, HTTPS_PROXY: env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY,
    HTTP_PROXY: env.HTTP_PROXY || env.https_proxy || env.HTTPS_PROXY };
  const transport = secure ? https : http;
  const agent = new transport.Agent({ proxyEnv, keepAlive: false });
  return new Promise<Response>((resolve, reject) => {
    const req = transport.request({ hostname: address, port: url.port || undefined, path: url.pathname + url.search,
      method: query.method ?? 'GET', signal, agent, servername: isIP(hostname) ? '' : hostname,
      headers: { Host: url.host, 'User-Agent': 'Z-Discovery/1.0', 'Accept-Encoding': 'identity', ...query.headers },
    }, response => {
      const status = response.statusCode ?? 500;
      if (status < 200 || status > 599) {
        response.destroy();
        reject(new Error('Invalid HTTP status'));
        return;
      }
      const headers = new Headers();
      for (const name of ['location', 'content-type', 'content-length']) {
        const value = response.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const empty = [204, 205, 304].includes(status);
      if (empty) response.resume();
      const body = empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>;
      resolve(new Response(body, { status, headers }));
    });
    req.on('error', reject);
    req.end(query.body);
  });
}

async function readLimited(response: Response, limit: number, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (Number(response.headers.get('content-length')) > limit) throw new Error('Response too large');
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) throw new Error('Response too large');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

async function follow(raw: string, options: FetchOptions, signal: AbortSignal, query: Query, search: boolean) {
  let url = new URL(raw);
  for (let hops = 0; ; hops++) {
    const address = await resolveTarget(url, options, search);
    signal.throwIfAborted();
    const local = search && !allowed(address, false);
    options.onAttempt?.();
    const response = options.fetch
      ? await options.fetch(url.href, { ...query, signal, redirect: 'manual' })
      : await pinnedRequest(url, address, signal, query, local ? {} : options.proxyEnv ?? withWindowsProxy(process.env));
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const location = response.headers.get('location');
      if (!location || ![301, 302, 303, 307, 308].includes(response.status)) throw new Error('HTTP ' + response.status);
      if (search || query.headers || hops >= 3) throw new Error('Redirect refused');
      url = new URL(location, url);
      continue;
    }
    const text = await readLimited(response, options.maxBytes ?? 1024 * 1024, signal);
    return { url: url.href, text, contentType: response.headers.get('content-type') ?? '' };
  }
}

async function bounded(raw: string, options: FetchOptions, query: Query, search = false) {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 10000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([follow(raw, options, signal, query, search), cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

export function safeFetchPublicUrl(raw: string, options: FetchOptions = {}, query: Query = {}) {
  return bounded(raw, options, query);
}

export function querySearxng(baseUrl: string, topic: string, options: FetchOptions) {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/$/, '') + '/search';
  url.search = new URLSearchParams({ q: topic, format: 'json' }).toString();
  return bounded(url.href, options, {}, true);
}
