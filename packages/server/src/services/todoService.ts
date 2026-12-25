import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Todo } from '@z/shared';
import { HttpError } from '../utils/errors.js';
import type { SseHub } from './sseHub.js';

export class TodoService {
  constructor(private readonly db: DatabaseSync, private readonly sse: SseHub) {}

  list(): Todo[] {
    return this.db.prepare('SELECT id, text, done FROM todos ORDER BY rowid DESC').all().map(row => ({
      id: String(row.id), text: String(row.text), done: Boolean(row.done),
    }));
  }

  create(text: string) {
    this.db.prepare('INSERT INTO todos(id,text) VALUES (?,?)').run(randomUUID(), text);
    return this.publish();
  }

  update(id: string, input: Partial<Pick<Todo, 'text' | 'done'>>) {
    const result = this.db.prepare('UPDATE todos SET text=coalesce(?,text), done=coalesce(?,done) WHERE id=?')
      .run(input.text ?? null, input.done === undefined ? null : Number(input.done), id);
    if (!result.changes) throw new HttpError(404, '待办事项不存在');
    return this.publish();
  }

  delete(id: string) {
    if (!this.db.prepare('DELETE FROM todos WHERE id=?').run(id).changes) throw new HttpError(404, '待办事项不存在');
    return this.publish();
  }

  private publish() {
    const data = this.list();
    this.sse.broadcast({ type: 'todos.updated', data });
    return data;
  }
}
