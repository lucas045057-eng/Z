import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, afterEach, it, expect } from 'vitest';
import { AttachmentSchema } from '@z/shared';
import { createApp } from '../src/server.js';
import { resolveUploadPath } from '../src/utils/paths.js';

let server: Awaited<ReturnType<typeof createApp>>;
let dir: string;
beforeEach(async () => {
  dir = mkdtempSync(join(process.cwd(), '.test-upload-'));
  server = await createApp({ dbPath: ':memory:', dataDir: dir });
});
afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function upload(name: string, type: string, body: Buffer, url = '/api/uploads') {
  const start = '--boundary\r\nContent-Disposition: form-data; name="file"; filename="' + name +
    '"\r\nContent-Type: ' + type + '\r\n\r\n';
  return server.app.inject({
    method: 'POST', url,
    headers: { 'content-type': 'multipart/form-data; boundary=boundary' },
    payload: Buffer.concat([Buffer.from(start), body, Buffer.from('\r\n--boundary--\r\n')]),
  });
}

it('stores a generated path, detects PNG bytes and serves an identical image with nosniff', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const result = await upload('截图.png', 'application/octet-stream', png);
  expect(result.statusCode).toBe(201);
  const file = AttachmentSchema.parse(result.json());
  expect(file).toMatchObject({ originalName: '截图.png', isImage: true, mimeType: 'image/png', sizeBytes: png.length });
  expect(file.storedRelPath).toMatch(/^\d{4}-\d\d\/[a-f0-9-]{36}\.png$/);
  const download = await server.app.inject(file.url);
  expect(download.headers['x-content-type-options']).toBe('nosniff');
  expect(download.headers['content-type']).toContain('image/png');
  expect(download.headers['content-disposition']).toMatch(/^inline/);
  expect(download.rawPayload).toEqual(png);
  const post = server.services.feed.createHumanPost({ body: 'memo', attachmentIds: [file.id] });
  expect(post.attachments[0]).toMatchObject({ id: file.id, ownerId: post.id, ownerType: 'post' });
});

it('reserves detected avatar images for profile use and still serves their original bytes inline', async () => {
  const images = [
    ['image/png', Buffer.from('89504e470d0a1a0a', 'hex')],
    ['image/jpeg', Buffer.from('ffd8ffe000104a464946', 'hex')],
    ['image/webp', Buffer.from('RIFF....WEBP')],
    ['image/gif', Buffer.from('GIF89a')],
  ] as const;
  for (const [mimeType, header] of images) {
    const response = await upload('头像.bin', 'application/octet-stream', header, '/api/uploads?purpose=avatar');
    expect(response.statusCode, response.body).toBe(201);
    const file = AttachmentSchema.parse(response.json());
    expect(file).toMatchObject({ ownerType: 'agent_avatar', ownerId: null, isImage: true, mimeType });
    const download = await server.app.inject(file.url);
    expect(download.headers['content-disposition']).toMatch(/^inline/);
    expect(download.rawPayload).toEqual(header);
    expect(() => server.services.feed.createHumanPost({ body: '', attachmentIds: [file.id] })).toThrow('附件不存在或已被使用');
  }
  expect((await server.app.inject('/api/me')).json().counts.media).toBe(0);
});

it('rejects unsupported and spoofed avatar uploads without leaving files or records behind', async () => {
  for (const type of ['image/svg+xml', 'image/png', 'image/avif', 'text/plain']) {
    const response = await upload('头像.png', type, Buffer.from('<svg/>'), '/api/uploads?purpose=avatar');
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('头像仅支持');
  }
  expect(server.db.prepare('SELECT id FROM attachments').all()).toEqual([]);
  const entries = readdirSync(join(dir, 'uploads'), { recursive: true, withFileTypes: true });
  expect(entries.filter(entry => entry.isFile())).toEqual([]);
});

it('forces SVG, spoofed images and ordinary files to download', async () => {
  for (const [name, type] of [['icon.svg', 'image/svg+xml'], ['bad.png', 'image/png'], ['readme.txt', 'text/plain']] as const) {
    const body = Buffer.from('<svg onload="alert(1)"></svg>');
    const file = (await upload(name, type, body)).json();
    const res = await server.app.inject(file.url);
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.rawPayload).toEqual(body);
  }
});

it('rejects unknown IDs, traversal, absolute paths, Windows streams and escaping filesystem links', async () => {
  const root = join(dir, 'uploads');
  const outside = join(dir, 'private');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, join(root, 'redirect'), 'junction');
  for (const path of ['../secret', '..\\secret', 'C:\\secret', '/secret', 'file:stream', 'redirect/secret', '']) {
    expect(() => resolveUploadPath(root, path)).toThrow();
  }
  expect((await server.app.inject('/api/uploads/no-such-file')).statusCode).toBe(404);
  const file = (await upload('foo.txt', 'text/plain', Buffer.from('ok'))).json();
  unlinkSync(join(root, file.storedRelPath));
  expect((await server.app.inject(file.url)).statusCode).toBe(404);
  server.db.prepare('UPDATE attachments SET stored_rel_path=? WHERE id=?').run('../private/test', file.id);
  expect((await server.app.inject(file.url)).statusCode).toBe(400);
});

it('rejects malformed form data without writing an attachment', async () => {
  for (const part of [
    'Content-Disposition: form-data; name="text"',
    'Content-Disposition: form-data; name="file"\r\nContent-Type: application/octet-stream',
  ]) {
    const result = await server.app.inject({ method: 'POST', url: '/api/uploads',
      headers: { 'content-type': 'multipart/form-data; boundary=boundary' },
      payload: '--boundary\r\n' + part + '\r\n\r\ntest\r\n--boundary--\r\n' });
    expect(result.statusCode).toBe(400);
  }
  expect(server.db.prepare('SELECT id FROM attachments').all()).toEqual([]);
});
