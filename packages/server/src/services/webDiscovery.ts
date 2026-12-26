import { createHash } from 'node:crypto';
import { querySearxng, safeFetchPublicUrl, type FetchOptions } from '../utils/publicFetch.js';

export { safeFetchPublicUrl };
export type { FetchOptions };

type Language = 'zh' | 'en';
export interface DiscoveredArticle {
  id: string;
  url: string;
  canonicalUrl: string;
  title: string;
  excerpt: string;
  contentHash: string;
  language: Language;
  sourceLabel: string;
}

export interface DiscoveryRequest {
  interests: string[];
  sources: string[];
  language: 'both' | Language;
  searchConfig: { provider: 'none' | 'tavily' | 'brave' | 'searxng'; baseUrl?: string; apiKey?: string };
  seenCanonicalUrls: ReadonlySet<string>;
  seenContentHashes: ReadonlySet<string>;
  maxArticles?: number;
  maxFetches?: number;
  signal: AbortSignal;
}

export interface DiscoveryResult {
  articles: DiscoveredArticle[];
  webFetches: number;
  errors: string[];
}

export function canonicalizeUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) {
    if (/^(utm_.*|fbclid|gclid|spm|from|ref|source|si|mc_cid|mc_eid)$/i.test(name)) url.searchParams.delete(name);
  }
  url.searchParams.sort();
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.href;
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
function decode(text: string) {
  return text.replace(/&(#[xX][\da-fA-F]+|#\d+|[a-z]+);/gi, (match, name: string) => {
    if (!name.startsWith('#')) return entities[name.toLowerCase()] ?? match;
    const code = Number(name.slice(1).replace(/^x/i, '0x'));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}
const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();
const clean = (text: string) => collapse(decode(text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^<>]*>/g, ' ')));
function element(text: string, tag: string) {
  return new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)</' + tag + '\\s*>', 'i').exec(text)?.[1] ?? '';
}
function attribute(tag: string, name: string) {
  const match = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i').exec(tag);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? '';
}

export function extractReadablePage(htmlOrText: string, contentType: string, fallbackTitle = '') {
  let title = '';
  let text = htmlOrText;
  if (/html/i.test(contentType) || /<(?:html|head|title|body|article|p|h1|div|meta)\b/i.test(text)) {
    text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
      .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
    const meta = text.match(/<meta\b[^>]*>/gi)?.find(tag => /\bog:title\b/i.test(tag));
    title = clean(element(text, 'title') || attribute(meta ?? '', 'content') || element(text, 'h1'));
    text = clean(text.replace(/<(head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' '));
  } else text = collapse(text);
  const contentHash = createHash('sha256').update(text.toLowerCase().slice(0, 4000)).digest('hex');
  return { title: title || fallbackTitle, excerpt: text.slice(0, 6000), contentHash };
}

export function parseFeedItems(xmlOrJson: string, baseUrl: string) {
  const items: { url: string; title: string; summary: string; publishedAt: string }[] = [];
  for (const match of xmlOrJson.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
    const entry = match[2]!;
    const link = entry.match(/<link\b[^>]*>/gi)?.find(tag => attribute(tag, 'href') &&
      ['', 'alternate'].includes(attribute(tag, 'rel')));
    const raw = link ? decode(attribute(link, 'href')) : clean(element(entry, 'link'));
    if (!raw) continue;
    try {
      items.push({ url: new URL(raw, baseUrl).href, title: clean(element(entry, 'title')),
        summary: clean(element(entry, 'description') || element(entry, 'summary')),
        publishedAt: clean(element(entry, 'pubDate') || element(entry, 'updated')) });
    } catch { continue; }
  }
  return items;
}

type Page = Awaited<ReturnType<typeof safeFetchPublicUrl>>;
type Candidate = { url: string; title: string; summary?: string; language: Language; sourceLabel: string; score: number; fixedLanguage?: Language };
type Source = { label: string; url: string; language: Language; kind: 'feed' | 'hn' | 'v2ex' | 'wiki' };

function builtins(topic: string): Source[] {
  const query = encodeURIComponent(topic);
  const sources: Source[] = [
    { label: 'Hacker News', language: 'en', kind: 'hn',
      url: 'https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=15' + (topic ? '&query=' + query : '') },
    { label: '阮一峰的网络日志', language: 'zh', kind: 'feed', url: 'https://www.ruanyifeng.com/blog/atom.xml' },
    { label: 'Lobste.rs', language: 'en', kind: 'feed', url: 'https://lobste.rs/rss' },
    { label: '少数派', language: 'zh', kind: 'feed', url: 'https://sspai.com/feed' },
    { label: 'Simon Willison', language: 'en', kind: 'feed', url: 'https://simonwillison.net/atom/everything/' },
    { label: 'V2EX', language: 'zh', kind: 'v2ex', url: 'https://www.v2ex.com/api/topics/hot.json' },
    { label: '开源中国', language: 'zh', kind: 'feed', url: 'https://www.oschina.net/news/rss' },
  ];
  if (topic) for (const language of ['en', 'zh'] as const) {
    sources.push({ label: language === 'en' ? 'Wikipedia' : '中文维基百科', language, kind: 'wiki',
      url: 'https://' + language + '.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=5&srsearch=' + query });
  }
  return sources;
}

function builtinItems(source: Source, page: Page) {
  if (source.kind === 'feed') return parseFeedItems(page.text, page.url);
  const json = JSON.parse(page.text);
  const rows: unknown = source.kind === 'hn' ? json.hits : source.kind === 'wiki' ? json.query.search : json;
  if (!Array.isArray(rows)) throw new Error('Invalid source response');
  return rows.flatMap(row => {
    if (typeof row?.title !== 'string') return [];
    const url = source.kind === 'wiki' ? 'https://' + source.language + '.wikipedia.org/wiki/' +
      encodeURIComponent(row.title.replaceAll(' ', '_')) : row.url;
    return typeof url === 'string' ? [{ url, title: row.title, summary: String(row.snippet ?? row.content ?? '') }] : [];
  });
}

async function search(config: DiscoveryRequest['searchConfig'], topic: string, options: FetchOptions) {
  const { provider, apiKey, baseUrl } = config;
  const query = topic || 'technology 科技';
  let page: Page;
  if (provider === 'searxng') {
    if (!baseUrl) throw new Error('Missing SearXNG URL');
    page = await querySearxng(baseUrl, query, options);
  } else if (provider === 'tavily') {
    if (!apiKey) throw new Error('Missing Tavily key');
    page = await safeFetchPublicUrl('https://api.tavily.com/search', options, { method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, max_results: 6 }) });
  } else if (provider === 'brave') {
    if (!apiKey) throw new Error('Missing Brave key');
    page = await safeFetchPublicUrl('https://api.search.brave.com/res/v1/web/search?q=' + encodeURIComponent(query) + '&count=6',
      options, { headers: { 'X-Subscription-Token': apiKey } });
  } else return [];
  const json = JSON.parse(page.text);
  const rows: unknown = provider === 'brave' ? json.web.results : json.results;
  if (!Array.isArray(rows)) throw new Error('Invalid search response');
  return rows.flatMap(row => typeof row?.url === 'string' ? [{ url: row.url as string, title: String(row.title ?? ''),
    summary: String(row.description ?? row.content ?? '') }] : []);
}

function languageOf(text: string): Language {
  return /\p{Script=Han}/u.test(text) ? 'zh' : 'en';
}

export async function discoverPublicArticles(request: DiscoveryRequest, dependencies: FetchOptions = {}): Promise<DiscoveryResult> {
  const { signal, searchConfig, language } = request;
  const result: DiscoveryResult = { articles: [], webFetches: 0, errors: [] };
  const { articles, errors } = result;
  const budget = Math.floor(request.maxFetches ?? 8);
  const limit = Math.floor(request.maxArticles ?? 3);
  const available = () => !signal.aborted && result.webFetches < budget && articles.length < limit;
  const options: FetchOptions = { ...dependencies, signal, onAttempt() {
    if (!available()) throw new Error('Fetch budget exhausted');
    result.webFetches++;
  } };
  const visited = new Set(request.seenCanonicalUrls);
  const hashes = new Set(request.seenContentHashes);
  const candidates = new Map<string, Candidate>();
  const topic = request.interests.map(value => value.trim()).filter(Boolean).join(' ');
  const keywords = [...new Set(topic.toLowerCase().split(/[\s,，、]+/).filter(Boolean))];
  const sources = builtins(topic).filter(source => language === 'both' || source.language === language);
  const report = (label: string, error: unknown) => {
    if (!signal.aborted) errors.push(label + ': ' + (error instanceof Error ? error.message : 'Request failed'));
  };
  function enqueue(items: { url: string; title: string; summary?: string }[], sourceLabel: string, lang?: Language) {
    for (const item of items) {
      try {
        const canonical = canonicalizeUrl(item.url);
        if (visited.has(canonical)) continue;
        const words = (item.title + ' ' + (item.summary ?? '')).toLowerCase();
        const score = keywords.filter(keyword => words.includes(keyword)).length;
        const inferred = lang ?? languageOf(words);
        if (score > (candidates.get(canonical)?.score ?? -1)) {
          candidates.set(canonical, { ...item, sourceLabel, language: inferred, score, fixedLanguage: lang });
        }
      } catch { continue; }
    }
  }
  function accept(page: Page, sourceLabel: string, title = '', lang?: Language) {
    const canonicalUrl = canonicalizeUrl(page.url);
    if (visited.has(canonicalUrl)) return;
    visited.add(canonicalUrl);
    candidates.delete(canonicalUrl);
    if (page.contentType && !/text\/|html/i.test(page.contentType)) return;
    const content = extractReadablePage(page.text, page.contentType, title || new URL(page.url).hostname);
    if (content.excerpt.length < 80 || hashes.has(content.contentHash)) return;
    const detected = lang ?? languageOf(content.excerpt);
    if (language !== 'both' && language !== detected) return;
    hashes.add(content.contentHash);
    articles.push({ id: 'c' + (articles.length + 1), url: page.url, canonicalUrl, sourceLabel, language: detected, ...content });
  }
  for (const raw of new Set(request.sources)) {
    if (!available()) break;
    try {
      if (visited.has(canonicalizeUrl(raw))) continue;
      const page = await safeFetchPublicUrl(raw, options);
      const label = new URL(page.url).hostname;
      if (/rss|atom|xml/i.test(page.contentType) || /<(rss|feed|rdf:RDF)\b/i.test(page.text)) {
        enqueue(parseFeedItems(page.text, page.url), label);
      } else accept(page, label);
    } catch (error) { report('Custom source', error); }
  }
  if (available() && searchConfig.provider !== 'none') {
    try { enqueue(await search(searchConfig, topic, options), searchConfig.provider); }
    catch (error) { report(searchConfig.provider, error); }
  }
  while (available()) {
    const english = articles.filter(article => article.language === 'en').length;
    const preferred = language !== 'both' ? language : english * 2 === articles.length ? undefined
      : english * 2 > articles.length ? 'zh' : 'en';
    const ranked = [...candidates.values()].sort((left, right) =>
      Number(right.language === preferred) - Number(left.language === preferred) || right.score - left.score);
    const next = ranked[0];
    const missing = preferred ?? (next?.language === 'en' ? 'zh' : 'en');
    const missingIndex = sources.findIndex(source => source.language === missing);
    const balance = language === 'both' && limit > articles.length + (preferred ? 0 : 1) && missingIndex >= 0
      && !ranked.some(candidate => candidate.language === missing) && budget - result.webFetches >= (preferred ? 2 : 3);
    if (sources.length && (!next || balance)) {
      const source = sources.splice(next && balance ? missingIndex : 0, 1)[0]!;
      try {
        const page = await safeFetchPublicUrl(source.url, options);
        enqueue(builtinItems(source, page), source.label, source.language);
      } catch (error) { report(source.label, error); }
      continue;
    }
    if (!next) break;
    const canonical = canonicalizeUrl(next.url);
    candidates.delete(canonical);
    try {
      const page = await safeFetchPublicUrl(next.url, options);
      accept(page, next.sourceLabel, next.title, next.fixedLanguage);
    } catch (error) { report(next.sourceLabel, error); }
    visited.add(canonical);
  }
  return result;
}
