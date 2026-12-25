import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Attachment } from '@z/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { documentExcerpts } from '../src/services/documentText.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'z-documents-')); });
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

function save(name: string, contents: string | Buffer): Attachment {
  const path = join(root, name);
  writeFileSync(path, contents);
  return {
    id: name, ownerId: 't', ownerType: 'turn', originalName: name, storedRelPath: name, localSourcePath: path,
    mimeType: 'application/octet-stream', sizeBytes: Buffer.byteLength(contents), isImage: false,
    createdAt: new Date().toISOString(), url: '/api/uploads/' + name,
  };
}

const extract = (...files: Attachment[]) => documentExcerpts(files, new AbortController().signal, vi.fn());

it('shares room across files, retains Chinese Windows text and isolates unreadable documents', async () => {
  const docs = await extract(
    save('long.md', '正文'.repeat(50_000)),
    save('bad.docx', 'not a zip'),
    save('gbk.csv', Buffer.from('d6d0cec42c313233', 'hex')),
    save('任务书.TXT', Buffer.from('\ufeff中文说明', 'utf16le')),
    save('empty.docx', ''),
    save('legacy.doc', 'legacy'),
    save('other.bin', 'not a document'),
  );
  expect(docs).toHaveLength(6);
  expect(docs[0]!.text.length).toBeLessThanOrEqual(8_000);
  expect(docs[0]!.note).toContain('开头');
  expect(docs[1]!.note).toContain('无法提取');
  expect(docs[2]!.text).toBe('中文,123');
  expect(docs[3]!.text).toBe('中文说明');
  expect(docs[4]!.note).toContain('无法提取');
  expect(docs[5]!.note).toContain('.docx');
});

it('skips images, bounds the document count and propagates cancellation', async () => {
  const file = save('笔记.txt', '很短的笔记');
  const step = vi.fn();
  expect(await extract({ ...file, isImage: true })).toEqual([]);
  const documents = await documentExcerpts(Array(20).fill(file), new AbortController().signal, step);
  expect(step).toHaveBeenLastCalledWith('已读取 12 份文档');
  expect(documents.at(-1)?.note).toContain('分批');
  await expect(documentExcerpts([file], AbortSignal.abort(), step)).rejects.toMatchObject({ name: 'AbortError' });
});

// Small self-contained, one-page PDF with a text layer.
function pdf() {
  const stream = 'BT /F1 12 Tf 12 100 Td (A readable PDF) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  objects.forEach((object, index) => {
    xref += String(body.length).padStart(10, '0') + ' 00000 n \n';
    body += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
  });
  return body + xref + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + body.length + '\n%%EOF';
}

it('reads text from a PDF without a desktop viewer', async () => {
  const [document] = await extract(save('report.PDF', pdf()));
  expect(document?.text).toContain('A readable PDF');
});
