import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// On Windows the dynamic TCP range can include ports blocked by fetch (e.g. 10080).
export async function listenForFetch(app: FastifyInstance) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await app.listen({ host: '127.0.0.1', port: randomInt(20000, 49000) });
    } catch (error) {
      if (attempt >= 4 || !(error instanceof Error) || !('code' in error)
        || (error.code !== 'EADDRINUSE' && error.code !== 'EACCES')) throw error;
    }
  }
}
