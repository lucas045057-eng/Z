import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { docxText } from '../src/services/docxText.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'z-docx-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });

const signal = new AbortController().signal;
const documentXml = (body: string) =>
  `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

function save(bytes: Uint8Array) {
  const path = join(dir, '测试.docx');
  writeFileSync(path, bytes);
  return path;
}

function docx(xml: string) {
  return save(zipSync({
    'word/header1.xml': strToU8('ignored'),
    'word/document.xml': strToU8(xml),
  }));
}

it('joins Chinese runs, preserves breaks and tabs, and skips deleted text and formatting', async () => {
  const path = docx(documentXml(`
    <w:p>
      <w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr>
      <w:r><w:t>工作</w:t></w:r><w:r><w:t>计划</w:t><w:tab/><w:t>A &amp; B</w:t></w:r>
      <w:del><w:r><w:delText>已删</w:delText><w:t>不可见</w:t><w:br/></w:r></w:del>
      <w:moveFrom><w:r><w:t>原文</w:t></w:r></w:moveFrom>
      <w:r><w:br/><w:t>第二行</w:t><w:cr/><w:t><![CDATA[<三>]]></w:t></w:r>
    </w:p>
    ${paragraph('下一段')}`));
  expect(await docxText(path, 100, signal)).toEqual({
    text: '工作计划\tA & B\n第二行\n<三>\n下一段', truncated: false,
  });
});

it('separates table rows and cells, including empty cells and multiple paragraphs per cell', async () => {
  const cell = (value: string) => `<w:tc>${value}</w:tc>`;
  const path = docx(documentXml(`
    ${paragraph('表前')}
    <w:tbl>
      <w:tr>${cell(paragraph('名称'))}${cell(paragraph('地点'))}${cell(paragraph('金额'))}</w:tr>
      <w:tr>${cell(paragraph('甲') + paragraph('乙'))}${cell('<w:p/>')}${cell(paragraph('123'))}</w:tr>
    </w:tbl>
    ${paragraph('表后')}`));
  expect((await docxText(path, 100, signal)).text).toBe('表前\n名称\t地点\t金额\n甲\n乙\t\t123\n表后');
});

it('decodes split UTF-8 characters and recognizes strict Word XML with another namespace prefix', async () => {
  const value = '中文'.repeat(12000);
  const xml = documentXml(paragraph(value))
    .replace('schemas.openxmlformats.org/wordprocessingml/2006', 'purl.oclc.org/ooxml/wordprocessingml')
    .replaceAll('w:', 'doc:').replace('xmlns:w', 'xmlns:doc');
  expect(await docxText(docx(xml), value.length, signal)).toEqual({ text: value, truncated: false });
});

it('only marks omitted text as truncated and does not split surrogate pairs', async () => {
  const path = docx(documentXml(paragraph('甲😀')));
  expect(await docxText(path, 3, signal)).toEqual({ text: '甲😀', truncated: false });
  expect(await docxText(path, 2, signal)).toEqual({ text: '甲', truncated: true });
  expect(await docxText(path, 0, signal)).toEqual({ text: '', truncated: true });
  expect(await docxText(docx(documentXml('<w:p/>')), 0, signal)).toEqual({ text: '', truncated: false });
});

it('rejects DTDs, malformed XML, missing document parts, and invalid archives', async () => {
  const dtd = '<!DOCTYPE document [<!ENTITY test "forbidden">]>';
  await expect(docxText(docx(dtd + documentXml('')), 20, signal)).rejects.toThrow(/DTD/);
  await expect(docxText(docx(documentXml('<w:p>')), 20, signal)).rejects.toThrow();
  await expect(docxText(save(zipSync({})), 20, signal)).rejects.toThrow(/Missing/);
  await expect(docxText(save(strToU8('invalid')), 20, signal)).rejects.toThrow();
});

it('rejects encrypted entries and corruption even after the output limit', async () => {
  const parts = { 'word/document.xml': strToU8(documentXml(paragraph('abcdef'))) };
  const bytes = Buffer.from(zipSync(parts, { level: 0 }));
  bytes[bytes.indexOf('abcdef') + 5] = 0x61;
  await expect(docxText(save(bytes), 1, signal)).rejects.toThrow(/Damaged/);
  const encrypted = Buffer.from(zipSync(parts));
  const directory = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  encrypted[6] = encrypted[directory + 8] = 1;
  await expect(docxText(save(encrypted), 1, signal)).rejects.toThrow(/encrypted/);
});

it('bounds decompressed document size and the number of ZIP entries', async () => {
  const path = docx(documentXml(paragraph('x'.repeat(8 * 1024 * 1024))));
  await expect(docxText(path, 10, signal)).rejects.toThrow(/too large/);
  const entries = Object.fromEntries(Array.from({ length: 4097 }, (_, index) => [`item-${index}`, new Uint8Array()]));
  await expect(docxText(save(zipSync(entries, { level: 0 })), 10, signal)).rejects.toThrow(/Too many/);
});

it('respects cancellation before opening a document', async () => {
  await expect(docxText(join(dir, 'missing'), 10, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
});
