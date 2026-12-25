import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@agentclientprotocol/sdk';
import { bridge } from './bridge.js';

// ACP configures MCP at session creation, but Z revokes its bearer after every turn.
// Authenticate one stdio connection, then forward each message with the current run's scope.
export class AcpBridge {
  readonly secret = randomBytes(32).toString('base64url');
  scope?: { url: string; token: string };
  private readonly sockets = new Set<Socket>();
  private readonly listener = createServer(socket => {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    const authenticate = () => {
      const key = socket.read(this.secret.length) as Buffer | null;
      if (!key) return;
      socket.off('readable', authenticate);
      if (key.toString() !== this.secret || !this.listener.listening) return socket.destroy();
      socket.setTimeout(0);
      this.listener.close();
      void bridge(socket, socket, () => this.scope).catch(() => socket.destroy());
    };
    socket.on('readable', authenticate);
  });

  async open(signal: AbortSignal): Promise<McpServer> {
    signal.throwIfAborted();
    this.listener.listen({ port: 0, host: '127.0.0.1', signal });
    await once(this.listener, 'listening', { signal });
    const address = this.listener.address();
    if (!address || typeof address === 'string') throw new Error('无法启动本地 MCP 连接');
    const ext = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
    const path = fileURLToPath(new URL('./acpStdio.' + ext, import.meta.url));
    return { name: 'z', command: process.execPath, args: [path], env: [
      { name: 'Z_MCP_PORT', value: String(address.port) },
      { name: 'Z_MCP_TOKEN', value: this.secret },
    ] };
  }

  close() {
    this.scope = undefined;
    this.listener.close();
    for (const socket of this.sockets) socket.destroy();
  }
}
