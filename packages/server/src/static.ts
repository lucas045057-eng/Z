import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { HttpError } from './utils/errors.js';

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8',
};
const notFound = () => new HttpError(404, '未找到页面或资源');

function decodePath(url: string) {
  let path: string;
  try {
    // URL() normalizes dot segments before we can reject them.
    path = decodeURIComponent(url.split('?')[0]!);
  } catch {
    throw notFound();
  }
  if (!path.startsWith('/') || /^\/(?:api|mcp)(?:\/|$)/i.test(path)) throw notFound();
  if (path === '/') return 'index.html';
  const name = path.slice(1).replace(/\/$/, '');
  // Reject dot segments, backslashes, residual escapes, drive letters and NTFS streams.
  if (!name.split('/').every(part => /^[\p{L}\p{N}_@~-]+(?:\.[\p{L}\p{N}_@~-]+)*$/u.test(part))) {
    throw notFound();
  }
  return name;
}

async function findFile(root: string, name: string) {
  const target = resolve(root, name);
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw notFound();
  // Check each component, including dist itself, for symlinks and Windows junctions.
  let current = root;
  try {
    let info = await lstat(root);
    for (const part of rel.split(sep)) {
      if (!info.isDirectory()) throw notFound();
      current = resolve(current, part);
      info = await lstat(current);
    }
    if (info.isSymbolicLink()) throw notFound();
    return info.isFile() ? target : undefined;
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENAMETOOLONG')) {
      return undefined;
    }
    throw error;
  }
}

function htmlRoute(name: string, accept: string | undefined) {
  if (name === 'assets' || name.startsWith('assets/') || extname(name)) return false;
  if (!accept || accept === '*/*') return /^(?:me|chat|notifications|bookmarks|lists|skills|(?:agents|posts|chat|lists|tags)\/[^/]+)$/.test(name);
  return accept.split(',').some(item => /^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i.test(item)
    && !/;\s*q=0(?:\.0*)?\s*(?:;|$)/i.test(item));
}

export function registerStatic(app: FastifyInstance, webDist: string) {
  const root = resolve(webDist);
  // A not-found handler preserves the actual route name used by the LAN auth hook.
  app.setNotFoundHandler(async (req, reply) => {
    if (req.method !== 'GET') throw notFound();
    const name = decodePath(req.url);
    let file = await findFile(root, name);
    if (!file && htmlRoute(name, req.headers.accept)) file = await findFile(root, 'index.html');
    if (!file) throw notFound();
    const cache = name.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    return reply.type(types[extname(file).toLowerCase()] ?? 'application/octet-stream')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', cache)
      .send(createReadStream(file));
  });
}
