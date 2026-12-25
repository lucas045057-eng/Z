import { connect } from 'node:net';

const port = Number(process.env.Z_MCP_PORT);
const token = process.env.Z_MCP_TOKEN;
if (!token || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('缺少本地 MCP 连接信息');
const socket = connect(port, '127.0.0.1');
socket.write(token);
socket.on('error', () => { process.exitCode = 1; });
socket.on('close', () => process.stdin.destroy());
process.stdin.pipe(socket).pipe(process.stdout);
