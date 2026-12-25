// A local JSONL peer for the production Codex adapter. The server supplies
// the real cwd, sandbox flags, stdin, resume ID and per-run MCP credentials.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
const prompt = await text(process.stdin);
const sandbox = args[args.indexOf('-s') + 1];
const thread = args.includes('resume') ? args[args.indexOf('resume') + 1] : randomUUID();
const emit = event => console.log(JSON.stringify(event));
emit({ type: 'thread.started', thread_id: thread });

let reply = '已处理 · ' + sandbox;
if (sandbox === 'workspace-write') {
  assert.match(prompt, /更新 result.txt/);
  await writeFile('result.txt', 'approved\n');
} else if (prompt.split('\n').at(-1).includes('[plan]')) {
  reply = JSON.stringify({
    replyText: '计划已就绪',
    needsApproval: { title: '申请写入', planSummary: '更新 result.txt', proposedActions: ['修改一行'] },
  });
} else if (prompt.includes('[mention]')) {
  reply = '@Author 已接手';
} else if (prompt.includes('[busy]')) {
  emit({ type: 'item.started', item: { type: 'command_execution', command: 'busy pid=' + process.pid } });
  await delay(30_000);
  throw new Error('Expected the busy process to be stopped');
} else if (prompt.includes('[silent]')) {
  reply = '[NO_UPDATE]';
} else if (prompt.includes('[digest]')) {
  reply = '有新进展';
} else if (prompt.includes('[mcp]')) {
  const prefix = 'mcp_servers.z.url=';
  const url = JSON.parse(args.find(arg => arg.startsWith(prefix)).slice(prefix.length));
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const response = await fetch(url, {
    method: 'POST', signal: AbortSignal.timeout(5000),
    headers: {
      authorization: 'Bearer ' + process.env.Z_MCP_TOKEN,
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'post_feed_update', arguments: { body: 'MCP 进度 @AgentB' } },
    }),
  });
  assert.equal(response.status, 200);
  const { result } = await response.json();
  assert.ok(!result.isError);
  reply = 'published ' + JSON.parse(result.content[0].text).postId;
} else if (prompt.includes('[handoff]')) {
  assert.match(prompt, /上一段对话摘要：[\s\S]*整理花坛/);
  reply = '已接续';
}
emit({ type: 'item.completed', item: { type: 'agent_message', text: reply } });
