import { describe, expect, it } from 'vitest';
import {
  availableSkillSlug, extractSkillInvocations, generateSkillSlug, parseSkillMarkdown, SkillSlugSchema,
  extractMentions, generateHandleSlug, HandleSchema, isNoUpdateResponse, isValidHandle,
} from '../src/index.js';

describe('skill slugs', () => {
  it('normalizes ASCII case and rejects invalid characters, prefixes and lengths', () => {
    expect(SkillSlugSchema.parse('  AI_2-简报  ')).toBe('ai_2-简报');
    for (const slug of ['', '-dev', '_dev', 'a/b', 'a b', 'K', '🐶', '长'.repeat(41)]) {
      expect(SkillSlugSchema.safeParse(slug).success).toBe(false);
    }
  });

  it('generates bounded slugs and reserves space for numeric suffixes', () => {
    expect(generateSkillSlug('  ＡＩ / 工作助手 ２ 🤖 ')).toBe('ai-工作助手-2');
    expect(generateSkillSlug('🪴')).toBe('skill');
    expect(generateSkillSlug('字'.repeat(39) + ' test')).toBe('字'.repeat(39));
    const base = '𠀀'.repeat(40);
    const taken = new Set([base, '𠀀'.repeat(38) + '-2']);
    expect(availableSkillSlug(base + 'a', slug => taken.has(slug))).toBe('𠀀'.repeat(38) + '-3');
  });
});

describe('extractSkillInvocations', () => {
  it('returns canonical slugs in first-use order across Chinese and ASCII text', () => {
    const slugs = ['dev', 'Rev_2', '写作-技巧'].values();
    expect(extractSkillInvocations('请/写作-技巧，/rev_2 /Dev /REV_2 /未知 /dev-more', slugs))
      .toEqual(['写作-技巧', 'Rev_2', 'dev']);
  });

  it('ignores URL segments, paths, inline code and fenced code', () => {
    const text = ['https://x/foo a/bar ./baz `/inline`', '```ts', '/code', '```', '~~~', '/example', '~~~ /ok'].join('\n');
    expect(extractSkillInvocations(text, ['foo', 'bar', 'baz', 'inline', 'code', 'example', 'ok'])).toEqual(['ok']);
  });

  it('does not invoke a 40-character prefix of a longer token', () => {
    const slug = 'a'.repeat(40);
    expect(extractSkillInvocations('/' + slug + '𠀀', [slug])).toEqual([]);
    expect(extractSkillInvocations('/' + slug + '。', [slug])).toEqual([slug]);
  });

  it('ignores absolute path and URL prefixes but permits sentence punctuation', () => {
    const text = '/review/file /review.txt /review?view=all /check. /done?';
    expect(extractSkillInvocations(text, ['review', 'check', 'done'])).toEqual(['check', 'done']);
  });
});

describe('parseSkillMarkdown', () => {
  it('extracts quoted single-line fields from leading frontmatter with a BOM and CRLF', () => {
    const raw = '\uFEFF---\r\nname: "A \\"标题\\""\r\ndescription: \'it\\\'s useful\'\r\nother: x\r\n---\r\n # 步骤\r\n正文 ';
    expect(parseSkillMarkdown(raw)).toEqual({ name: 'A "标题"', description: "it's useful", content: '# 步骤\n正文' });
    expect(parseSkillMarkdown('---\nname: 技能\n---')).toEqual({ name: '技能', content: '' });
  });

  it('keeps ordinary Markdown and incomplete frontmatter as content', () => {
    expect(parseSkillMarkdown('\uFEFF  # 标题\r\n---\r\n正文 ')).toEqual({ content: '# 标题\n---\n正文' });
    expect(parseSkillMarkdown('---\nname: xyz\n---oops')).toEqual({ content: '---\nname: xyz\n---oops' });
  });

  it('skips block scalars and nested properties in frontmatter', () => {
    expect(parseSkillMarkdown('---\nmetadata:\n  name: nested\ndescription: >-\n  several\n  lines\n---\n步骤'))
      .toEqual({ content: '步骤' });
  });
});

describe('extractMentions', () => {
  it('keeps first-mention order and deduplicates mixed Chinese and ASCII handles', () => {
    const handles = new Set(['张三', 'AI_2', '小林3', '张']);
    expect(extractMentions('请@小林3、@AI_2 和 @张三，@AI_2 再看一下。', handles))
      .toEqual(['小林3', 'AI_2', '张三']);
  });

  it('matches the complete handle without routing to a known prefix', () => {
    expect(extractMentions('@dev_2 @devops @dev3 @开发组长 @dev @开发组', [
      'dev', 'dev_2', '开发', '开发组',
    ])).toEqual(['dev_2', 'dev', '开发组']);
  });

  it('ignores email addresses and mention-like text inside Markdown code', () => {
    const text = [
      'foo@bar.com me+label@corp.org «@yes» @@no',
      '`@a` `` x = `@b` ``',
      '```ts', 'const t = `@c`;', '```',
      '~~~', '@d', '~~~', '@done',
    ].join('\n');
    expect(extractMentions(text, ['bar', 'corp', 'yes', 'no', 'a', 'b', 'c', 'd', 'done']))
      .toEqual(['yes', 'done']);
  });

  it('can consume a one-shot iterator and preserves exact case', () => {
    expect(extractMentions('@alice @ALICE @bob', ['ALICE', 'bob'].values()))
      .toEqual(['ALICE', 'bob']);
  });
});

describe('handles', () => {
  it.each(['陈_二', 'dev_2', 'A', '007', '𠀀'])('accepts %s', (handle) => {
    expect(isValidHandle(handle)).toBe(true);
    expect(HandleSchema.parse(handle)).toBe(handle);
  });

  it.each(['', ' ', 'a-b', '名字\n', '@abc', 'a/b', 'a.b', '🐶'])('rejects %j', (handle) => {
    expect(isValidHandle(handle)).toBe(false);
    expect(HandleSchema.safeParse(handle).success).toBe(false);
  });

  it('creates a usable handle from a display name even when all characters are punctuation', () => {
    expect(generateHandleSlug('  ＡＩ / 工作助手 ２ 🤖 ')).toBe('ai_工作助手_2');
    expect(generateHandleSlug('🪴')).toBe('agent');
  });

  it('does not mistake coerced JavaScript values for real handles', () => {
    for (const value of [null, undefined, 123, ['dev']]) {
      expect(isValidHandle(value)).toBe(false);
    }
  });

  it('normalizes successive separators in generated handles', () => {
    expect(generateHandleSlug('___AI__ -  简报____')).toBe('ai_简报');
  });
});

describe('isNoUpdateResponse', () => {
  it.each(['[NO_UPDATE]', '\n  [no_update] \r\n', '　[No_Update]　'])('accepts %j', (text) => {
    expect(isNoUpdateResponse(text)).toBe(true);
  });

  it.each(['', 'NO_UPDATE', '[NO UPDATE]', '[NO_UPDATE] 但有变更', '输出 [NO_UPDATE]', '`[NO_UPDATE]`'])
    ('keeps real replies such as %j', (text) => {
      expect(isNoUpdateResponse(text)).toBe(false);
    });
});
