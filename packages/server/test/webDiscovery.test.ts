import { expect, it, vi } from 'vitest';
import {
  canonicalizeUrl, discoverPublicArticles, extractReadablePage, parseFeedItems, safeFetchPublicUrl, type DiscoveryRequest,
} from '../src/services/webDiscovery.js';

const lookup = async () => [{ address: '8.8.8.8', family: 4 }];
const request: DiscoveryRequest = { interests: ['AI'], sources: [], language: 'both', searchConfig: { provider: 'none' },
  seenCanonicalUrls: new Set(), seenContentHashes: new Set(), signal: new AbortController().signal };
const rss = '<rss><channel><item><title><![CDATA[AI &amp; news]]></title><link>/post</link><description>summary</description><pubDate>today</pubDate></item></channel></rss>';
const atom = '<feed><entry><title>人工智能</title><link href="/post"/><updated>today</updated></entry></feed>';
const body = 'An article with plenty of words. '.repeat(6);
it.each(['localhost', '127.0.0.1', '[::1]', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254',
  '[::ffff:127.0.0.1]', 'user:pass@example.com', 'a.internal.', 'a.local', '[fc00::1]', '[2001:db8::1]', '100.64.0.1'])('blocks %s', async host => {
  const fetch = vi.fn();
  await expect(safeFetchPublicUrl('http://' + host, { lookup, fetch })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it('rechecks redirects, mixed DNS and protocols before fetching', async () => {
  const fetch = vi.fn(async () => Response.redirect('http://127.0.0.1/secret', 302));
  await expect(safeFetchPublicUrl('file:///etc/passwd', { lookup, fetch })).rejects.toThrow();
  await expect(safeFetchPublicUrl('https://example.com', { lookup: async () => [...await lookup(), { address: '::1', family: 6 }], fetch })).rejects.toThrow();
  await expect(safeFetchPublicUrl('https://example.com', { lookup, fetch })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('limits streamed bytes and stalls during lookup', async () => {
  await expect(safeFetchPublicUrl('https://example.com', { lookup, fetch: async () => new Response('你好'), maxBytes: 5 })).rejects.toThrow();
  await expect(safeFetchPublicUrl('https://example.com', { lookup: () => new Promise(() => {}), timeoutMs: 10 })).rejects.toThrow();
});
it('normalizes links, feeds and readable bodies independently of title', () => {
  expect(canonicalizeUrl('HTTPS://EXAMPLE.com/path/?z=2&utm_id=x&ref=y&a=1#abc')).toBe('https://example.com/path?a=1&z=2');
  for (const xml of [rss, atom]) expect(parseFeedItems(xml, 'https://example.com/feed')[0]?.url).toBe('https://example.com/post');
  expect(parseFeedItems(rss, 'https://example.com')[0]?.title).toBe('AI & news');
  const page = extractReadablePage('<title>A</title><script>bad</script><style>bad</style><svg>bad</svg><noscript>bad</noscript><!--bad-->Hi &#38; Bye', 'text/html');
  expect(page.excerpt).toBe('Hi & Bye');
  expect(page.contentHash).toBe(extractReadablePage('hi &  BYE', 'text/plain', 'B').contentHash);
});
it.each(['both', 'en', 'zh'] as const)('uses the requested built-in languages: %s', async language => {
  const calls: string[] = [];
  const result = await discoverPublicArticles({ ...request, language, maxArticles: 2 }, { lookup, fetch: async input => {
    const url = new URL(String(input));
    calls.push(url.href);
    if (url.hostname === 'hn.algolia.com') return Response.json({ hits: [{ title: 'AI', url: 'https://news.example/ai' }] });
    if (url.pathname.endsWith('atom.xml')) return new Response(atom);
    if (url.pathname === '/post') return new Response('中文新闻报道'.repeat(20));
    if (url.pathname === '/ai') return new Response(body);
    return new Response('<rss/>');
  } });
  expect(result.articles.map(article => article.language).sort()).toEqual(language === 'both' ? ['en', 'zh'] : [language]);
  expect(calls.some(url => url.includes('hn.algolia.com') && url.includes('query=AI'))).toBe(language !== 'zh');
  expect(calls.some(url => url.includes('ruanyifeng'))).toBe(language !== 'en');
  expect(result.webFetches).toBe(calls.length);
  expect(calls.length).toBeLessThanOrEqual(8);
});
it('ranks custom feed links, rejects stubs and deduplicates direct pages by body', async () => {
  const sources = ['https://custom.org/feed', 'https://custom.org/one', 'https://custom.org/two'];
  const result = await discoverPublicArticles({ ...request, sources, maxFetches: 5 }, { lookup, fetch: async input => {
    const url = String(input);
    if (url.endsWith('/feed')) return new Response(rss.replace('<channel>', '<channel><item><link>/other</link><title>other</title></item>'));
    if (url.endsWith('/post')) return new Response('different ' + body);
    if (sources.includes(url)) return new Response('<title>' + url + '</title>' + body);
    return new Response('stub');
  } });
  expect(result.articles.map(article => article.url)).toEqual(['https://custom.org/one', 'https://custom.org/post']);
  expect(result.webFetches).toBe(5);
});
it.each(['tavily', 'brave', 'searxng'] as const)('restricts %s credentials and private result URLs', async provider => {
  const fetch = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    if (String(input) === 'https://article.org/') {
      expect(JSON.stringify(init)).not.toContain('key123');
      return new Response(body);
    }
    const results = [{ title: 'AI', url: 'http://127.0.0.1/private' }, { title: 'AI', url: 'https://article.org/' }];
    return Response.json(provider === 'brave' ? { web: { results } } : { results });
  });
  const result = await discoverPublicArticles({ ...request, maxFetches: 2,
    searchConfig: { provider, baseUrl: 'http://127.0.0.1:8888', apiKey: 'key123' } }, { lookup, fetch });
  expect(result.articles[0]?.url).toBe('https://article.org/');
  expect(fetch).toHaveBeenCalledTimes(2);
  const [url, init] = fetch.mock.calls[0]!;
  if (provider === 'searxng') expect(String(url)).toContain('http://127.0.0.1:8888/search?q=AI&format=json');
  if (provider === 'tavily') expect(init?.method).toBe('POST');
  if (provider === 'brave') expect(new Headers(init?.headers).get('X-Subscription-Token')).toBe('key123');
});
it('counts redirects and failures and degrades gracefully offline', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.redirect('https://other.org/')).mockRejectedValue(new Error('offline'));
  const result = await discoverPublicArticles({ ...request, maxFetches: 3 }, { lookup, fetch });
  expect(result.articles).toEqual([]);
  expect(result.errors.length).toBeGreaterThan(0);
  expect(result.webFetches).toBe(3);
  expect(fetch).toHaveBeenCalledTimes(3);
});
it('stops after three redirect hops, cancels oversized bodies and honors caller abort', async () => {
  const redirect = vi.fn(async () => Response.redirect('https://next.org/'));
  await expect(safeFetchPublicUrl('https://first.org/', { lookup, fetch: redirect })).rejects.toThrow(/redirect/i);
  expect(redirect).toHaveBeenCalledTimes(4);
  const cancel = vi.fn();
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(9)); }, cancel });
  await expect(safeFetchPublicUrl('https://first.org/', { lookup, fetch: async () => new Response(stream), maxBytes: 8 })).rejects.toThrow();
  expect(cancel).toHaveBeenCalledOnce();
  const controller = new AbortController();
  const pending = safeFetchPublicUrl('https://first.org/', { lookup, signal: controller.signal, fetch: async () => new Promise(() => {}) });
  controller.abort();
  await expect(pending).rejects.toThrow(/abort/i);
});
it('checks seen links before and after redirects and drops known hashes and short pages', async () => {
  const sources = ['seen', 'moved', 'same', 'stub'].map(path => 'https://custom.org/' + path);
  const fetch = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0]) => {
    if (String(input).endsWith('/moved')) return Response.redirect('https://custom.org/seen?utm_id=abc');
    return new Response(String(input).endsWith('/stub') ? 'short' : body);
  });
  const result = await discoverPublicArticles({ ...request, sources, maxFetches: 4,
    seenCanonicalUrls: new Set([sources[0]!]), seenContentHashes: new Set([extractReadablePage(body, 'text/plain').contentHash]),
  }, { lookup, fetch });
  expect(result.articles).toEqual([]);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([sources[1], sources[0] + '?utm_id=abc', sources[2], sources[3]]);
});
it('falls back through the registry and resolves both Wikipedia APIs and V2EX to real articles', async () => {
  const hosts = new Set<string>();
  const result = await discoverPublicArticles({ ...request, maxFetches: 16 }, { lookup, fetch: async input => {
    const url = new URL(String(input));
    hosts.add(url.hostname);
    if (url.pathname === '/w/api.php') return Response.json({ query: { search: [{ title: 'AI news' }] } });
    if (url.pathname.startsWith('/wiki/') || url.pathname === '/t/1') return new Response(url.hostname + body);
    if (url.hostname === 'www.v2ex.com') return Response.json([{ title: 'AI', url: 'https://www.v2ex.com/t/1' }]);
    if (url.hostname === 'hn.algolia.com') return Response.json({ hits: [] });
    return new Response('<rss/>');
  } });
  expect(result.articles.map(article => article.sourceLabel).sort()).toEqual(['V2EX', 'Wikipedia', '中文维基百科'].sort());
  for (const host of ['sspai.com', 'www.oschina.net', 'simonwillison.net', 'lobste.rs']) expect(hosts.has(host)).toBe(true);
});
it('does not extend local search privileges to redirects or metadata services', async () => {
  for (const baseUrl of ['http://localhost:8888', 'http://169.254.169.254']) {
    const fetch = vi.fn(async () => Response.redirect('http://127.0.0.1/private'));
    const result = await discoverPublicArticles({ ...request, maxFetches: 2, searchConfig: { provider: 'searxng', baseUrl } },
      { lookup: async host => host === 'localhost' ? [{ address: '127.0.0.1' }] : await lookup(), fetch });
    expect(result.articles).toEqual([]);
    expect(fetch.mock.calls.flat().join(' ')).not.toMatch(/private|169\.254/);
  }
});
