import { bridge } from './bridge.js';

const legacy = process.env.Z_MCP_URL === undefined && process.env.Z_MCP_TOKEN === undefined;
const url = URL.parse((legacy ? process.env.BACKYARD_MCP_URL : process.env.Z_MCP_URL) ?? '');
const token = legacy ? process.env.BACKYARD_MCP_TOKEN : process.env.Z_MCP_TOKEN;
if (!url || !token || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
  || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || url.pathname !== '/mcp') {
  console.error('Set Z_MCP_URL to a loopback /mcp endpoint and supply Z_MCP_TOKEN.');
  process.exitCode = 1;
} else {
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  await bridge(process.stdin, process.stdout, () => ({ url: url.href, token }));
}
