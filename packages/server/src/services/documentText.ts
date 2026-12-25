import { open, readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Attachment, ConversationTurn } from '@z/shared';
import type { DocumentExcerpt } from '../adapters/agentAdapter.js';
import { docxText } from './docxText.js';

const maxCharacters = 48_000;
const maxDocuments = 12;
const textExtensions = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.log', '.xml', '.yaml', '.yml']);

function kind(file: Attachment) {
  if (file.isImage) return;
  const ext = extname(file.originalName).toLowerCase();
  if (ext === '.docx' || file.mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (ext === '.pdf' || file.mimeType === 'application/pdf') return 'pdf';
  if (textExtensions.has(ext) || file.mimeType.startsWith('text/')) return 'text';
  if (ext === '.doc' || file.mimeType === 'application/msword') return 'doc';
}

export function referencedDocuments(prompt: string, history: ConversationTurn[]): Attachment[] {
  if (/不要|不用|无需|禁止|别再|别读|别看|忽略|\b(?:do not|don't|ignore|never)\b/i.test(prompt)) return [];
  const reread = /(?:重新|再次|再|重)(?:读|看|阅读|解析)|\bre-?read\b/i;
  const previous = /刚才|上次|之前|刚上传|前面|上述|上面|刚发|\bprevious\b/i;
  const use = /读|看|分析|检查|解析|提取|参考|根据|按照|对照|总结|\b(?:read|use|review|check)\b/i;
  const document = /文档|附件|文件|表格|材料|模板|任务书|报告|word|docx|pdf|\b(?:files?|documents?|attachments?)\b/i;
  if (!document.test(prompt) || !(reread.test(prompt) || (previous.test(prompt) && use.test(prompt)))) return [];
  for (let i = history.length - 1; i >= 0; i--) {
    const turn = history[i]!;
    if (turn.role !== 'user') continue;
    const files = turn.attachments.filter(file => file.ownerType === 'turn' && file.ownerId === turn.id && kind(file));
    if (files.length) return files;
  }
  return [];
}

async function plainText(path: string, limit: number, signal: AbortSignal) {
  const file = await open(path, 'r');
  try {
    signal.throwIfAborted();
    const buffer = Buffer.alloc(4 * limit + 4);
    const { bytesRead } = await file.read(buffer);
    const bytes = buffer.subarray(0, bytesRead);
    const stream = bytesRead === buffer.length;
    const bom = bytes.subarray(0, 2).toString('hex');
    const encoding = bom === 'fffe' ? 'utf-16le' : bom === 'feff' ? 'utf-16be' : 'utf-8';
    let text: string;
    try {
      text = new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream });
    } catch {
      // Older text and CSV files exported on Chinese Windows often use GBK.
      text = new TextDecoder('gb18030', { fatal: true }).decode(bytes, { stream });
    }
    if (text.includes('\0')) throw new Error('文件包含二进制数据');
    return { text: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ''), truncated: stream || text.length > limit };
  } finally {
    await file.close();
  }
}

async function pdfText(path: string, limit: number, signal: AbortSignal) {
  const { getDocumentProxy, extractText } = await import('unpdf');
  const pdf = await getDocumentProxy(await readFile(path, { signal }), {
    useWorkerFetch: false, disableFontFace: true, verbosity: 0,
  });
  try {
    let text = '';
    const pages = Math.min(pdf.numPages, 100);
    for (let page = 1; page <= pages; page++) {
      signal.throwIfAborted();
      const result = await extractText(pdf, { pages: [page], mergePages: true });
      text += (page > 1 ? '\n\n' : '') + result.text;
      if (text.length > limit) return { text: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ''), truncated: true };
    }
    return { text, truncated: pages < pdf.numPages };
  } finally {
    await pdf.loadingTask.destroy();
  }
}

export async function documentExcerpts(files: Attachment[], signal: AbortSignal, onStep: (step: string) => void) {
  const documents = files.flatMap(file => {
    const format = kind(file);
    return format ? [{ file, format }] : [];
  });
  const excerpts: DocumentExcerpt[] = [];
  const count = Math.min(documents.length, maxDocuments);
  let remaining = maxCharacters;
  for (let i = 0; i < count; i++) {
    signal.throwIfAborted();
    const { file, format } = documents[i]!;
    const { originalName: name, localSourcePath: path } = file;
    onStep('读取文档 ' + (i + 1) + '/' + count);
    if (format === 'doc') {
      excerpts.push({ name, text: '', note: '旧版 Word 格式，请另存为 .docx 后上传。' });
      continue;
    }
    try {
      if (!path) throw new Error('缺少附件路径');
      const limit = Math.floor(remaining / (count - i));
      const read = format === 'docx' ? docxText : format === 'pdf' ? pdfText : plainText;
      const { text, truncated } = await read(path, limit, signal);
      remaining -= text.length;
      const note = !text.trim() ? '没有可提取的文字，可能是空白文档或扫描件。'
        : truncated ? '正文较长，仅提取了开头部分。' : undefined;
      excerpts.push({ name, text, note });
    } catch {
      signal.throwIfAborted();
      excerpts.push({ name, text: '', note: '无法提取正文，请确认文件完整、未加密且格式正确。' });
    }
  }
  if (documents.length > count) {
    excerpts.push({ name: '其余附件', text: '', note: '只提取了前 ' + count + ' 份文档，请分批发送。' });
  }
  if (count) {
    const readable = excerpts.filter(item => item.text.trim()).length;
    onStep(readable === count ? '已读取 ' + count + ' 份文档' : '已读取 ' + readable + '/' + count + ' 份文档');
  }
  return excerpts;
}
