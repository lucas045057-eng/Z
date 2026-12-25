import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  availableSkillSlug, CreateSkillInputSchema, extractSkillInvocations, parseSkillMarkdown, SkillSchema, UpdateSkillInputSchema,
  type Agent, type CreateSkillInput, type InspectedSkill, type Skill, type UpdateSkillInput,
} from '@z/shared';
import type { ResolvedSkill } from '../adapters/agentAdapter.js';
import { transaction } from '../db/database.js';
import { HttpError } from '../utils/errors.js';
import type { SseHub } from './sseHub.js';

const MAX_SKILL_BYTES = 256 * 1024;
const MAX_SKILL_CHARS = 24_000;
const MAX_RUN_SKILL_CHARS = 48_000;
const truncation = '\n\n[内容已截断]';
const selectSkill = `SELECT s.*, (SELECT json_group_array(agent_id ORDER BY added_at, rowid)
  FROM agent_skills WHERE skill_id=s.id) AS agent_ids FROM skills s`;

function clip(text: string, limit: number) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

function fileInfo(path: string, missing: string) {
  try {
    const realPath = realpathSync(path);
    return { realPath, info: statSync(realPath) };
  } catch {
    throw new HttpError(400, missing);
  }
}

function readSkillText(path: string) {
  let fd: number | undefined;
  try {
    const flags = process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    fd = openSync(path, flags);
    const info = fstatSync(fd);
    if (!info.isFile()) throw new HttpError(400, '请选择普通技能文件');
    if (info.size > MAX_SKILL_BYTES) throw new HttpError(400, '技能文件过大，上限 256 KiB');
    const buffer = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size !== info.size) throw new HttpError(400, '技能文件已变更，请重试');
    const bytes = buffer.subarray(0, size);
    if (bytes.includes(0) || !isUtf8(bytes)) throw new HttpError(400, '技能文件包含无效字符');
    return bytes.toString('utf8');
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, '无法读取技能文件，请检查访问权限');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readSkillFile(rawPath: string) {
  let resolvedPath = resolve(rawPath.trim());
  let file = fileInfo(resolvedPath, '找不到指定的文件或文件夹');
  if (file.info.isDirectory()) {
    resolvedPath = join(resolvedPath, 'SKILL.md');
    file = fileInfo(resolvedPath, '该文件夹中未找到 SKILL.md');
  }
  if (!file.info.isFile()) throw new HttpError(400, '请选择普通技能文件');
  if (![resolvedPath, file.realPath].every(path => ['.md', '.markdown', '.txt'].includes(extname(path).toLowerCase()))) {
    throw new HttpError(400, '仅支持读取 .md、.markdown 或 .txt 技能文件');
  }
  const { name, description, content } = parseSkillMarkdown(readSkillText(file.realPath));
  const fallback = /^SKILL\.md$/i.test(basename(resolvedPath))
    ? basename(dirname(resolvedPath)) : basename(resolvedPath, extname(resolvedPath));
  return {
    resolvedPath, name: clip(name || fallback.trim() || '未命名技能', 60),
    description: clip(description ?? '', 300), content,
  };
}

function sourceMissing(path: string) {
  try {
    accessSync(path, constants.R_OK);
    return !statSync(path).isFile();
  } catch {
    return true;
  }
}

function skillFromRow(row: Record<string, unknown>): Skill {
  return SkillSchema.parse({
    id: row.id, slug: row.slug, name: row.name, description: row.description,
    sourceMode: row.source_mode, sourcePath: row.source_path, content: row.content,
    agentIds: JSON.parse(String(row.agent_ids)), createdAt: row.created_at, updatedAt: row.updated_at,
    ...(row.source_mode === 'linked' && sourceMissing(String(row.source_path)) && { sourceMissing: true }),
  });
}

export class SkillService {
  constructor(private readonly db: DatabaseSync, private readonly sse: SseHub,
    private readonly onAgentsChanged?: (agentIds: string[]) => void) {}

  list(): Skill[] {
    return this.db.prepare(selectSkill + ' ORDER BY s.updated_at DESC, s.rowid DESC').all().map(skillFromRow);
  }

  get(id: string): Skill {
    const row = this.db.prepare(selectSkill + ' WHERE s.id=?').get(id);
    if (!row) throw new HttpError(404, '技能包不存在');
    return skillFromRow(row);
  }

  private slugTaken(slug: string, exceptId = '') {
    return !!this.db.prepare('SELECT 1 FROM skills WHERE slug=? AND id<>?').get(slug, exceptId);
  }

  inspectPath(rawPath: string): InspectedSkill {
    const file = readSkillFile(rawPath);
    return {
      ...file, slug: availableSkillSlug(file.name, slug => this.slugTaken(slug)),
      content: clip(file.content, 200_000), truncated: file.content.length > 200_000,
    };
  }

  create(input: CreateSkillInput): Skill {
    return this.save(randomUUID(), input);
  }

  update(id: string, input: UpdateSkillInput): Skill {
    const changes = UpdateSkillInputSchema.parse(input);
    const current = this.get(id);
    const sourceMode = changes.sourceMode ?? current.sourceMode;
    const sourcePath = changes.sourcePath !== undefined ? changes.sourcePath
      : sourceMode === 'linked' ? current.sourcePath : null;
    return this.save(id, {
      name: changes.name ?? current.name, slug: changes.slug ?? current.slug,
      description: changes.description ?? current.description, content: changes.content ?? current.content,
      sourceMode, sourcePath,
    });
  }

  private save(id: string, input: CreateSkillInput) {
    const parsed = CreateSkillInputSchema.parse(input);
    const { name, description, sourceMode } = parsed;
    const sourcePath = sourceMode === 'linked' ? readSkillFile(parsed.sourcePath!).resolvedPath : null;
    if (parsed.slug && this.slugTaken(parsed.slug, id)) throw new HttpError(409, '该技能标识已存在');
    const slug = parsed.slug ?? availableSkillSlug(name, candidate => this.slugTaken(candidate));
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO skills(id,slug,name,description,source_mode,source_path,content,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET slug=excluded.slug, name=excluded.name,
      description=excluded.description, source_mode=excluded.source_mode, source_path=excluded.source_path,
      content=excluded.content, updated_at=excluded.updated_at`).run(
      id, slug, name, description, sourceMode, sourcePath, sourceMode === 'linked' ? '' : parsed.content, now, now);
    return this.publish().find(skill => skill.id === id)!;
  }

  delete(id: string): { ok: true } {
    const agentIds = transaction(this.db, () => {
      const rows = this.db.prepare('SELECT agent_id FROM agent_skills WHERE skill_id=? ORDER BY added_at, rowid').all(id);
      if (!this.db.prepare('DELETE FROM skills WHERE id=?').run(id).changes) throw new HttpError(404, '技能包不存在');
      return rows.map(row => String(row.agent_id));
    });
    this.publish();
    if (agentIds.length) this.onAgentsChanged?.(agentIds);
    return { ok: true };
  }

  private publish() {
    const data = this.list();
    this.sse.broadcast({ type: 'skills.updated', data });
    return data;
  }

  resolveForRun(agent: Agent, promptText: string): ResolvedSkill[] {
    const ids = new Set(agent.skillIds);
    if (promptText.includes('/')) {
      const slugToId = new Map(this.db.prepare('SELECT slug, id FROM skills').all()
        .map(row => [String(row.slug), String(row.id)]));
      for (const slug of extractSkillInvocations(promptText, slugToId.keys())) ids.add(slugToId.get(slug)!);
    }
    if (!ids.size) return [];
    const lookup = this.db.prepare('SELECT slug,name,source_mode,source_path,content FROM skills WHERE id=?');
    const skills: ResolvedSkill[] = [];
    let remaining = MAX_RUN_SKILL_CHARS;
    for (const id of ids) {
      if (remaining <= 0) break;
      const row = lookup.get(id);
      if (!row) continue;
      const name = String(row.name);
      let raw: string;
      if (row.source_mode === 'linked') {
        try {
          raw = readSkillFile(String(row.source_path)).content;
        } catch (error) {
          const reason = error instanceof Error ? error.message : '请检查关联路径';
          throw new Error(`无法读取技能包「${name}」（${row.source_path}）：${reason}`);
        }
      } else {
        raw = parseSkillMarkdown(String(row.content)).content;
      }
      const limit = Math.min(remaining, MAX_SKILL_CHARS);
      const truncated = raw.length > limit;
      if (truncated && limit < truncation.length) break;
      const content = truncated ? clip(raw, limit - truncation.length) + truncation : raw;
      skills.push({ id, slug: String(row.slug), name, content, truncated });
      remaining -= content.length;
    }
    return skills;
  }
}
