import { addAbortSignal, type Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { SaxesParser } from 'saxes';
import { openPromise } from 'yauzl';

const maxXmlBytes = 8 * 1024 * 1024;
const wordNamespaces = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);

export async function docxText(path: string, limit: number, signal: AbortSignal): Promise<{ text: string; truncated: boolean }> {
  signal.throwIfAborted();
  const zip = await openPromise(path, { strictFileNames: true });
  try {
    if (zip.entryCount > 4096) throw new Error('Too many DOCX entries');
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      if (entry.fileName !== 'word/document.xml') continue;
      if (!entry.canDecodeFileData()) throw new Error('Unsupported or encrypted DOCX');
      if (entry.uncompressedSize > maxXmlBytes) throw new Error('DOCX XML too large');
      const stream = await zip.openReadStreamPromise(entry);
      return await readDocument(stream, entry.crc32, limit, signal);
    }
    throw new Error('Missing word/document.xml');
  } finally {
    zip.close();
  }
}

async function readDocument(stream: Readable, expectedCrc: number, limit: number, signal: AbortSignal) {
  const parser = new SaxesParser({ xmlns: true });
  let text = '';
  let truncated = false;
  let separator = '';
  let depth = 0;
  let deleted = 0;
  let inText = false;
  let inRun = false;

  function append(value: string) {
    if (truncated) return;
    const part = separator + value;
    separator = '';
    const remaining = limit - text.length;
    text += part.slice(0, remaining);
    truncated = part.length > remaining;
  }

  parser.on('doctype', () => { throw new Error('DOCX DTD is not allowed'); });
  parser.on('opentag', ({ uri, local }) => {
    if (++depth > 256) throw new Error('DOCX XML nested too deeply');
    if (depth === 1 && (!wordNamespaces.has(uri) || local !== 'document')) throw new Error('Invalid Word document');
    if (!wordNamespaces.has(uri)) return;
    if (local === 'del' || local === 'moveFrom') deleted++;
    if (deleted) return;
    if (local === 'r') inRun = true;
    if (local === 't') inText = true;
    if (local === 'p' || local === 'tc' || local === 'tr') append('');
    if (inRun && local === 'tab') append('\t');
    if (local === 'br' || local === 'cr') append('\n');
  });
  parser.on('closetag', ({ uri, local }) => {
    depth--;
    if (!wordNamespaces.has(uri)) return;
    if (local === 'del' || local === 'moveFrom') deleted--;
    if (deleted) return;
    if (local === 'r') inRun = false;
    if (local === 't') inText = false;
    // A cell or row boundary replaces its last paragraph break.
    if (local === 'p' || local === 'tr') separator = '\n';
    if (local === 'tc') separator = '\t';
  });
  const onText = (value: string) => { if (inText && !deleted) append(value); };
  parser.on('text', onText);
  parser.on('cdata', onText);

  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let crc = 0;
  for await (const chunk of addAbortSignal(signal, stream)) {
    bytes += chunk.length;
    if (bytes > maxXmlBytes) throw new Error('DOCX XML too large');
    crc = crc32(chunk, crc);
    parser.write(decoder.decode(chunk, { stream: true }));
  }
  parser.write(decoder.decode()).close();
  if (crc !== expectedCrc) throw new Error('Damaged DOCX XML');
  if (truncated) text = text.replace(/[\uD800-\uDBFF]$/, '');
  return { text: text.trim() ? text : '', truncated };
}
