import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

let fs, session;
const app = agent()
  .onRequest('initialize', ({ params }) => {
    fs = !!(params.clientCapabilities.fs?.readTextFile && params.clientCapabilities.fs?.writeTextFile);
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } };
  })
  .onRequest('session/new', ({ params }) => {
    session = params;
    return { sessionId: 'new-id' };
  })
  .onRequest('session/load', ({ params }) => { session = params; return {}; })
  .onRequest('session/prompt', async ({ client, params }) => {
    const { sessionId } = params;
    const prompt = params.prompt[0].text.split('\n').at(-1);
    const notify = update => client.notify('session/update', { sessionId, update });
    const text = text => notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    process.stderr.write('wsl: localhost proxies are not supported in NAT mode.\n');
    if (prompt.includes('region')) {
      if (prompt.includes('tool')) await notify({ sessionUpdate: 'tool_call', toolCallId: 'r', title: 'Inspect' });
      await text('error #35');
      await text('01');
      if (prompt.includes('reject')) throw new Error('Prompt rejected');
    } else {
      const { cwd, mcpServers } = session;
      const path = cwd + '/note.txt';
      // Even an agent ignoring the advertised capabilities must not get Windows fs access for /home.
      const read = await client.request('fs/read_text_file', { sessionId, path }).then(r => r.content, () => 'blocked');
      if (fs) await client.request('session/request_permission', {
        sessionId, options: [{ kind: 'allow_once', optionId: 'once', name: 'once' }],
        toolCall: { toolCallId: 'edit', title: 'Edit', kind: 'edit', locations: [{ path }] },
      });
      const write = await client.request('fs/write_text_file', { sessionId, path, content: 'changed' })
        .then(() => 'ok', () => 'blocked');
      await text(JSON.stringify({ argv: process.argv.slice(2), cwd, mcpServers, fs, read, write }));
    }
    return { stopReason: 'end_turn' };
  });
const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
await connection.closed;
