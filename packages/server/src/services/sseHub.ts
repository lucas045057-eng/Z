import type { ServerResponse } from 'node:http';
import { SseEventSchema, type SseEvent } from '@z/shared';

const MAX_CLIENT_BACKLOG_BYTES = 4 * 1024 * 1024;

export class SseHub {
  private readonly clients = new Set<ServerResponse>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly heartbeatMs = 20_000) {}

  connect(response: ServerResponse) {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.write(': connected\n\n');
    this.clients.add(response);
    response.once('close', () => {
      this.clients.delete(response);
      if (!this.clients.size) this.stopTimer();
    });
    if (!this.timer) {
      this.timer = setInterval(() => this.send(': ping\n\n'), this.heartbeatMs);
      this.timer.unref();
    }
  }

  broadcast(event: SseEvent) {
    if (!this.clients.size) return;
    const safe = SseEventSchema.parse(event);
    this.send(`event: ${safe.type}\ndata: ${JSON.stringify(safe)}\n\n`);
  }

  private send(frame: string) {
    for (const client of this.clients) {
      if (client.writableLength > MAX_CLIENT_BACKLOG_BYTES) client.destroy();
      else if (!client.destroyed && !client.writableEnded) client.write(frame);
    }
  }

  private stopTimer() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  close() {
    this.stopTimer();
    for (const client of this.clients) client.end();
    this.clients.clear();
  }
}
