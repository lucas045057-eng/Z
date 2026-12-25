import { once } from 'node:events';
import type { Server } from 'node:http';
import type { SettingsService } from './services/settingsService.js';
import type { SseHub } from './services/sseHub.js';

export const listenHost = (lanEnabled: boolean) => lanEnabled ? '0.0.0.0' : '127.0.0.1';

export function lanSwitch(server: Server, settings: SettingsService, sse: SseHub) {
  let pending = Promise.resolve();

  async function bind(host: string, port: number) {
    server.listen({ host, port });
    await once(server, 'listening');
  }

  async function change(enabled: boolean) {
    const address = server.address();
    const target = listenHost(enabled);
    if (address && typeof address !== 'string' && address.address !== target) {
      // close() releases the listening socket synchronously. Waiting for its
      // callback here would deadlock the POST that requested this switch.
      sse.close();
      server.close();
      try {
        await bind(target, address.port);
      } catch (error) {
        await bind(address.address, address.port);
        throw error;
      }
    }
    if (!enabled) sse.close();
    settings.setLanEnabled(enabled);
  }

  return (enabled: boolean) => {
    const next = pending.then(() => change(enabled));
    pending = next.catch(() => {});
    return next;
  };
}
