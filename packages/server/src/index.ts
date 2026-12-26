import { configuredDataDir } from './db/path.js';
import { createApp } from './server.js';
import { listenHost } from './listener.js';

const port = Number(process.env.PORT || 4310);
const server = await createApp({
  port, dataDir: configuredDataDir, enableCron: true, enableAutonomous: true, deferStart: true,
});
const host = listenHost(server.services.settings.lanEnabled);
try {
  const address = await server.app.listen({ host, port });
  server.startRuntime();
  console.log('Z 已启动 ' + address);
} catch (error) {
  await server.close();
  throw error;
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => { await server.close(); });
}
