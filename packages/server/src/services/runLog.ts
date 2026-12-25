import type { DatabaseSync } from 'node:sqlite';
import type { AgentRun } from '@z/shared';
import { runFromRow } from './agentService.js';
import type { SseHub } from './sseHub.js';

function tail(text: string) {
  const bytes = Buffer.from(text);
  let offset = Math.max(0, bytes.length - 32 * 1024);
  while ((bytes[offset]! & 0xc0) === 0x80) offset++;
  return bytes.toString('utf8', offset);
}

export function runLog(db: DatabaseSync, sse: SseHub, run: AgentRun) {
  let log = '';
  let timer: NodeJS.Timeout | undefined;
  let dirty = false;
  let closed = false;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (dirty) db.prepare('UPDATE agent_runs SET log_tail=? WHERE id=?').run(log, run.id);
    dirty = false;
  };
  return {
    onLog(chunk: string) {
      if (closed || !chunk) return;
      log = tail(log + chunk);
      dirty = true;
      timer ??= setTimeout(flush, 150);
      sse.broadcast({ type: 'run.log', data: { runId: run.id, agentId: run.agentId, chunk } });
    },
    onStep(step: string) {
      if (closed) return;
      const row = db.prepare('UPDATE agent_runs SET current_step=? WHERE id=? RETURNING *')
        .get(step.slice(0, 1000), run.id);
      sse.broadcast({ type: 'run.status', data: runFromRow(row!) });
    },
    close() {
      closed = true;
      flush();
    },
  };
}
