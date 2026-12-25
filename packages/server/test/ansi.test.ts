import { expect, it } from 'vitest';
import { stripAnsi } from '../src/utils/ansi.js';

it('removes cursor controls and true colour without corrupting Markdown, CJK or emoji', () => {
  expect(stripAnsi('\x1b[?25l\x1b[38;2;0;127;255m**你好，世界**\x1b[0m\r\n第二行🌱\x1b[K'))
    .toBe('**你好，世界**\n第二行🌱');
});

it('removes OSC titles, hyperlink wrappers, DCS strings and isolated controls', () => {
  expect(stripAnsi('\x1b]0;标题\x07\x1b]8;;https://example.org\x1b\\文字\x1b]8;;\x1b\\'
    + '\x1bPignore\nthis\x1b\\\x00\x03\x7f\n\x9b32m完成\x9b0m')).toBe('文字\n完成');
});

it('retains only the final progress line and preserves line endings and indentation', () => {
  expect(stripAnsi('第一行\r\n⠋ 1%\r⠙ 20%\r\x1b[2K完成\r\n\n\t正文\r')).toBe('第一行\n完成\n\n\t正文');
});

it('discards erased spinner text and unfinished status sequences from a probe', () => {
  expect(stripAnsi('loading\r\x1b[2K\r\nDone')).toBe('\nDone');
  expect(stripAnsi('Ready\x1b]0;hidden')).toBe('Ready');
});
