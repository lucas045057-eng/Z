import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { createInterface } from 'node:readline';
import { z } from 'zod';

const requestSchema = z.looseObject({
  jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]).optional(), method: z.string(),
});
const initialized = z.object({ result: z.object({ protocolVersion: z.string() }) });

// Use a direct connection, without the system proxy or automatic redirect following.
function post(url: URL, token: string, version: string | undefined, line: string): Promise<unknown> {
  const request = url.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST', agent: false, signal: AbortSignal.timeout(5000),
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token, ...(version ? { 'MCP-Protocol-Version': version } : {}),
      },
    }, res => {
      res.on('error', reject);
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode === 202) return resolve(null);
        if (res.statusCode !== 200) return reject(new Error('MCP HTTP ' + res.statusCode));
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.end(line);
  });
}

export async function bridge(input: NodeJS.ReadableStream, output: NodeJS.WritableStream,
  scope: () => { url: string; token: string } | undefined) {
  const send = (packet: unknown) => output.write(JSON.stringify(packet) + '\n');
  function error(id: string | number | null, code: number, message: string) {
    send({ jsonrpc: '2.0', id, error: { code, message } });
  }
  let version: string | undefined;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let packet: unknown;
    try { packet = JSON.parse(line); } catch {
      error(null, -32700, 'Parse error');
      continue;
    }
    const message = requestSchema.safeParse(packet);
    if (!message.success) {
      error(null, -32600, 'Invalid Request');
      continue;
    }
    const { method, id } = message.data;
    try {
      const current = scope();
      if (!current) throw new Error('No active run');
      const response = await post(new URL(current.url), current.token, version, line);
      if (id === undefined) continue;
      if (!response || typeof response !== 'object' || !('id' in response) || response.id !== id) {
        throw new Error('Invalid MCP response');
      }
      if (method === 'initialize') version = initialized.safeParse(response).data?.result.protocolVersion;
      send(response);
    } catch {
      if (id !== undefined) error(id, -32603, 'Z MCP request failed');
    }
  }
}
