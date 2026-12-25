import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, vi } from 'vitest';
import { SseEventSchema, type SseEvent } from '@z/shared';

const cli = fileURLToPath(new URL('./fixtures/codex.mjs', import.meta.url));

// A test launched from a Git hook must never inherit its repository or index.
export function testEnvironment(dir: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return {
    ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CEILING_DIRECTORIES: dir,
    TMP: dir, TEMP: dir, TMPDIR: dir, NODE_USE_ENV_PROXY: '0', TZ: 'UTC',
  };
}

export async function startProduction(dir: string, cleanup: AsyncDisposableStack) {
  const child = fork(new URL('./fixtures/production.mjs', import.meta.url), {
    cwd: dir, silent: true, execArgv: [], windowsHide: true,
    env: {
      ...testEnvironment(dir), PORT: '0', Z_DATA_DIR: join(dir, 'storage'), Z_CODEX_PATH: cli,
    },
  });
  // With an explicitly disconnected IPC pipe, Node on Windows can emit
  // 'exit' and close every stream without emitting the aggregate 'close'.
  const exited = once(child, 'exit');
  let output = '';
  child.stdout!.setEncoding('utf8').on('data', text => { output += text; });
  child.stderr!.setEncoding('utf8').on('data', text => { output += text; });
  const stop = async () => {
    if (child.connected) child.disconnect();
    const timeout = setTimeout(() => child.kill('SIGKILL'), 8_000);
    try {
      const [code, signal] = await exited;
      expect({ code, signal }, output).toEqual({ code: 0, signal: null });
    } finally {
      clearTimeout(timeout);
    }
  };
  cleanup.defer(stop);
  const origin = await vi.waitFor(() => {
    const address = output.match(/http:\/\/127\.0\.0\.1:\d+(?=\s)/)?.[0];
    if (!address) throw new Error('Production listener unavailable. Run pnpm build first.\n' + output);
    return address;
  }, { timeout: 10_000, interval: 25 });
  return { origin, stop };
}

type EventData = { [E in SseEvent as E['type']]: E['data'] };

// Read full frames, even when a network chunk splits a UTF-8 character or
// contains multiple events. Consume in order so an out-of-order run fails.
export async function openEvents(origin: string, cleanup: AsyncDisposableStack) {
  const response = await fetch(origin + '/api/events', { signal: AbortSignal.timeout(15_000) });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  cleanup.defer(() => reader.cancel());
  let buffer = '';
  return async function next<T extends keyof EventData>(
    type: T, matches: (data: EventData[T]) => boolean,
  ) {
    while (true) {
      const end = buffer.indexOf('\n\n');
      if (end < 0) {
        const { done, value } = await reader.read();
        if (done) throw new Error('SSE ended while waiting for ' + type);
        buffer += value;
        continue;
      }
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (frame.startsWith(':')) continue;
      const [name, data] = frame.split('\n');
      const event = SseEventSchema.parse(JSON.parse(data!.slice('data: '.length)));
      expect(name).toBe('event: ' + event.type);
      if (event.type === type) {
        const payload = event.data as EventData[T];
        if (matches(payload)) return payload;
      }
    }
  };
}
