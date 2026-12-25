import { randomUUID } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AttachmentSchema, type Attachment } from '@z/shared';
import type { MultipartFile } from '@fastify/multipart';
import type { FastifyReply } from 'fastify';
import { HttpError } from '../utils/errors.js';
import { resolveUploadPath } from '../utils/paths.js';

export function attachmentFromRow(row: Record<string, unknown>): Attachment {
  return AttachmentSchema.parse({
    id: row.id, ownerId: row.owner_id, ownerType: row.owner_type, originalName: row.original_name,
    storedRelPath: row.stored_rel_path, localSourcePath: row.local_source_path,
    mimeType: row.mime_type, sizeBytes: row.size_bytes, isImage: Boolean(row.is_image),
    createdAt: row.created_at, url: '/api/uploads/' + row.id,
  });
}

/** Claim each upload once, inside the transaction that creates its owner. */
export function linkAttachments(db: DatabaseSync, type: 'post' | 'comment' | 'turn', ownerId: string, ids: string[] = []) {
  if (!ids.length) return;
  const link = db.prepare(`UPDATE attachments SET owner_type = ?, owner_id = ?
    WHERE id = ? AND owner_id IS NULL AND owner_type != 'agent_avatar'`);
  for (const id of new Set(ids)) {
    if (!link.run(type, ownerId, id).changes) throw new HttpError(400, '附件不存在或已被使用');
  }
}

const inlineTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
function contentType(header: Buffer, declared: string) {
  if (header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (header.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (/^GIF8[79]a/.test(header.toString('latin1'))) return 'image/gif';
  if (header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (inlineTypes.has(declared) || !/^[\w.+-]+\/[\w.+-]+$/.test(declared)) return 'application/octet-stream';
  return declared;
}

export class UploadService {
  constructor(private readonly db: DatabaseSync, private readonly root: string) {}

  private get(id: string): Attachment {
    const row = this.db.prepare('SELECT * FROM attachments WHERE id=?').get(id);
    if (!row) throw new HttpError(404, '附件不存在');
    return attachmentFromRow(row);
  }

  async save(part: MultipartFile, purpose?: 'avatar'): Promise<Attachment> {
    if (!part.filename) {
      part.file.resume();
      throw new HttpError(400, '附件缺少文件名');
    }
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const ext = extname(part.filename).toLowerCase();
    const stored = createdAt.slice(0, 7) + '/' + id + (/^\.[a-z0-9]{1,12}$/.test(ext) ? ext : '.bin');
    const path = resolveUploadPath(this.root, stored);
    await mkdir(dirname(path), { recursive: true });
    const file = await open(resolveUploadPath(this.root, stored), 'wx+');
    try {
      let mime: string;
      let size: number;
      try {
        // FileHandle consumes the multipart stream incrementally without a
        // second stream retaining a reference to the descriptor during close.
        await file.writeFile(part.file);
        if (part.file.truncated) throw new HttpError(413, '附件过大');
        const header = Buffer.alloc(12);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        mime = contentType(header.subarray(0, bytesRead), part.mimetype.toLowerCase());
        size = (await file.stat()).size;
      } finally {
        await file.close();
      }
      if (purpose === 'avatar' && !inlineTypes.has(mime)) {
        throw new HttpError(400, '头像仅支持 JPG、PNG、WebP 或 GIF 图片');
      }
      const ownerType = purpose === 'avatar' ? 'agent_avatar' : 'post';
      this.db.prepare(`INSERT INTO attachments
        (id,owner_type,original_name,stored_rel_path,mime_type,size_bytes,is_image,created_at)
        VALUES (?,?,?,?,?,?,?,?)`)
        .run(id, ownerType, part.filename, stored, mime, size, Number(mime.startsWith('image/')), createdAt);
    } catch (error) {
      await unlink(path).catch(() => {});
      throw error;
    }
    return this.get(id);
  }

  async send(id: string, reply: FastifyReply) {
    const file = this.get(id);
    const path = resolveUploadPath(this.root, file.storedRelPath);
    const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new HttpError(404, '附件文件不存在');
      throw error;
    });
    const disposition = inlineTypes.has(file.mimeType) ? 'inline' : 'attachment';
    const name = encodeURIComponent(file.originalName).replace(/'/g, '%27');
    return reply.type(file.mimeType)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Content-Disposition', `${disposition}; filename*=UTF-8''${name}`)
      .send(handle.createReadStream());
  }
}
