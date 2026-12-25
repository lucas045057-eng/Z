import { z } from 'zod';

export function isValidHandle(value: unknown): value is string {
  return typeof value === 'string' && /^[\w\p{Script=Han}]+$/u.test(value);
}

function lowerAscii(value: string) {
  return value.replace(/[A-Z]/g, letter => letter.toLowerCase());
}

export function normalizeHashtag(tag: string): string | null {
  const value = tag.replace(/^#/, '');
  return /^[\p{L}\p{N}_-]{1,40}$/u.test(value) ? lowerAscii(value) : null;
}

function* outsideCode(text: string, tokens: RegExp) {
  let code = '';
  for (const match of text.matchAll(tokens)) {
    const [token, value] = match;
    if (value !== undefined) {
      if (!code) yield match;
    } else if (!code) {
      code = token;
    } else if (token === code || (code.length >= 3 && token.startsWith(code))) {
      code = '';
    }
  }
}

/** Keep original spelling and offsets for rendering. Indexing deduplicates normalized values. */
export function* matchHashtags(text: string) {
  const tokens = /`+|~{3,}|(?<![\w@+%#./?&=:-])#([\p{L}\p{N}_-]+)/gu;
  for (const match of outsideCode(text, tokens)) {
    const tag = normalizeHashtag(match[0]);
    if (tag) yield { tag, text: match[0], index: match.index };
  }
}

export function extractHashtags(text: string): string[] {
  const found = new Set<string>();
  for (const { tag } of matchHashtags(text)) found.add(tag);
  return [...found];
}

export const HandleSchema = z.string().refine(isValidHandle, '用户名只能包含英文字母、数字、下划线和汉字');

export function generateHandleSlug(displayName: string): string {
  const words = displayName.normalize('NFKC').toLowerCase().match(/[a-z0-9\p{Script=Han}]+/gu);
  return words?.join('_') ?? 'agent';
}

export function availableAgentHandle(displayName: string, taken: (handle: string) => boolean): string {
  const base = generateHandleSlug(displayName);
  let handle = base;
  for (let suffix = 2; taken(handle); suffix++) handle = base + '_' + suffix;
  return handle;
}

/** Read complete tokens in source order. A known prefix must never wake a different agent. */
export function extractMentions(text: string, knownHandles: Iterable<string>): string[] {
  const known = new Set(knownHandles);
  const found = new Set<string>();
  // Unlike an ASCII email prefix, Chinese prose can immediately precede a mention.
  const tokens = /`+|~{3,}|(?<![\w@+%-])@([\w\p{Script=Han}]+)/gu;
  for (const match of outsideCode(text, tokens)) {
    const handle = match[1]!;
    if (known.has(handle)) found.add(handle);
  }
  return [...found];
}

export const SkillSlugSchema = z.string().trim().transform(lowerAscii).pipe(z.string().regex(
  /^[a-z0-9\p{Script=Han}][a-z0-9\p{Script=Han}_-]{0,39}$/u,
  '技能标识限 1–40 个英文字母、数字、汉字、下划线或连字符，不能以下划线或连字符开头',
));

function trimSlug(value: string, length: number) {
  return [...value].slice(0, length).join('').replace(/[-_]+$/, '');
}

export function generateSkillSlug(name: string): string {
  const words = name.normalize('NFKC').toLowerCase().match(/[a-z0-9\p{Script=Han}]+/gu);
  return words ? trimSlug(words.join('-'), 40) : 'skill';
}

export function availableSkillSlug(name: string, taken: (slug: string) => boolean): string {
  const base = generateSkillSlug(name);
  let slug = base;
  for (let n = 2; taken(slug); n++) {
    const suffix = '-' + n;
    slug = trimSlug(base, 40 - suffix.length) + suffix;
  }
  return slug;
}

export function extractSkillInvocations(text: string, knownSlugs: Iterable<string>): string[] {
  const known = new Map<string, string>();
  for (const slug of knownSlugs) known.set(slug.toLowerCase(), slug);
  const found = new Set<string>();
  const tokens = /`+|~{3,}|(?<![\w@+%#./?&=:-])\/([a-z0-9\p{Script=Han}][a-z0-9\p{Script=Han}_-]{0,39})/giu;
  const continuation = /^(?:[\w\p{Script=Han}/\\-]|\.[\w\p{Script=Han}]|\?[\w-]+=)/iu;
  for (const match of outsideCode(text, tokens)) {
    const slug = known.get(match[1]!.toLowerCase());
    if (slug && !continuation.test(text.slice(match.index + match[0].length))) found.add(slug);
  }
  return [...found];
}

export function parseSkillMarkdown(raw: string): { name?: string; description?: string; content: string } {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const end = text.startsWith('---\n') && /\n---(?:\n|$)/.exec(text);
  if (!end) return { content: text.trim() };
  const fields: { name?: string; description?: string } = {};
  for (const line of text.slice(4, end.index).split('\n')) {
    const key = line.split(':', 1)[0];
    if (key !== 'name' && key !== 'description') continue;
    let value = line.slice(key.length + 1).trim();
    if (/^[|>][+\d-]*(?:\s+#.*)?$/.test(value)) continue;
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1).replace(/\\(['"])/g, '$1').trim();
    if (value) fields[key] = value;
  }
  return { ...fields, content: text.slice(end.index + end[0].length).trim() };
}

export function isNoUpdateResponse(text: string): boolean {
  return text.trim().toUpperCase() === '[NO_UPDATE]';
}
