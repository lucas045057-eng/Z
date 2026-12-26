import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AdapterRunContext, IsolatedRunRequest } from '../src/adapters/agentAdapter.js';
import { ClaudeCodeAdapter } from '../src/adapters/claudeCodeAdapter.js';
import { CodexCliAdapter } from '../src/adapters/codexCliAdapter.js';
import { PiRpcAdapter } from '../src/adapters/piRpcAdapter.js';
import { AcpAdapter } from '../src/adapters/acpAdapter.js';

let root: string;
let executable: string;
let capture: string;
beforeEach(() => {
  root = mkdtempSync(join(process.cwd(), '.test-isolated-'));
  executable = join(root, 'peer.cjs');
  capture = join(root, 'capture');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function request(adapterType: IsolatedRunRequest['agent']['adapterType'], signal = new AbortController().signal) {
  const agent = { id: 'one', displayName: 'One', adapterType, adapterConfig: {
    model: 'example', reasoningEffort: 'high' as const, command: process.execPath, args: [executable],
  }, systemPrompt: 'PRIVATE', rolloverSummary: 'PRIVATE', sessionRef: 'PRIVATE', workspacePath: 'PRIVATE' };
  return { agent, cwd: mkdtempSync(join(root, 'empty-')), signal, prompt: 'public only', onSessionRef: vi.fn(),
    skills: [{ content: 'PRIVATE' }], attachments: [{ isImage: true, localSourcePath: 'PRIVATE' }] };
}
function peer(code: string) {
  writeFileSync(executable, 'const args=process.argv.slice(2), fs=require("node:fs");' +
    'const save=data=>fs.writeFileSync(' + JSON.stringify(capture) + ',JSON.stringify({args,pid:process.pid,cwd:process.cwd(),token:process.env.Z_MCP_TOKEN,...data}));' +
    'const send=data=>console.log(JSON.stringify(data));' + code);
}
const recorded = () => JSON.parse(readFileSync(capture, 'utf8'));
const env = { ...process.env, Z_MCP_TOKEN: 'PRIVATE' };

it.each([
  [undefined, 'read-only', ['--ignore-rules']],
  ['safe_approval', 'read-only', ['--ignore-rules']],
  ['trust_workspace', 'workspace-write', []],
  ['full_access', 'danger-full-access', []],
] as const)('uses ephemeral Codex with raw stdin for %s', async (permissionMode, sandbox, rules) => {
  peer(`process.stdin.on('data', input=>{
    save({input:String(input)});
    send({type:'thread.started',thread_id:'ephemeral'});
    send({type:'item.completed',item:{type:'agent_message',text:'ok'}});
  })`);
  const input = { ...request('codex_cli'), permissionMode };
  expect(await new CodexCliAdapter({ executable, env }).runIsolated(input)).toEqual({ replyText: 'ok' });
  const data = recorded();
  expect(data).toMatchObject({ cwd: input.cwd, input: input.prompt });
  expect(data.args).toEqual(['exec', '-c', 'model="example"', '-c', 'model_reasoning_effort="high"',
    '--ephemeral', ...rules, '-s', sandbox, '-C', input.cwd, '--json', '--skip-git-repo-check', '-']);
  expect(data.token).toBeUndefined();
  expect(input.onSessionRef).not.toHaveBeenCalled();
});

it('stops ephemeral Codex on abort', async () => {
  const adapter = new CodexCliAdapter({ executable, env });
  peer('save({waiting:true});setInterval(()=>{},1000)');
  const controller = new AbortController();
  const pending = adapter.runIsolated(request('codex_cli', controller.signal));
  await vi.waitFor(() => expect(recorded().waiting).toBe(true));
  controller.abort();
  await expect(pending).rejects.toThrow(/abort/i);
});

it.each([
  [undefined, 'plan', ['--tools', '']],
  ['safe_approval', 'plan', ['--tools', '']],
  ['trust_workspace', 'acceptEdits', ['--allowedTools', 'Bash,PowerShell,Read,Edit,Write,Glob,Grep,WebSearch,WebFetch']],
  ['full_access', 'bypassPermissions', []],
] as const)('runs isolated Claude without session persistence for %s', async (permissionMode, mode, tools) => {
  peer(`process.stdin.on('data',input=>{
    const config=args.includes('--mcp-config') ? args[args.indexOf('--mcp-config')+1] : undefined;
    save({input:String(input),config,json:config && JSON.parse(fs.readFileSync(config))});
    send({type:'result',result:'ok',session_id:'ephemeral'});
  })`);
  const input = { ...request('claude_code'), permissionMode };
  expect(await new ClaudeCodeAdapter({ executable, env, tempDir: root }).runIsolated(input)).toEqual({ replyText: 'ok' });
  const data = recorded();
  expect(data).toMatchObject({ cwd: input.cwd, input: input.prompt });
  expect(data.args).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', mode, ...tools,
    '--no-session-persistence', ...(mode === 'bypassPermissions' ? [] : ['--strict-mcp-config', '--mcp-config', data.config]),
    '--model', 'example', '--effort', 'high']);
  if (mode !== 'bypassPermissions') {
    expect(data.json).toEqual({ mcpServers: {} });
    expect(existsSync(data.config)).toBe(false);
  }
  expect(data.token).toBeUndefined();
  expect(input.onSessionRef).not.toHaveBeenCalled();
});

const noPiTools = ['--no-tools', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files'];
it.each([
  [undefined, '--no-approve', noPiTools],
  ['safe_approval', '--no-approve', noPiTools],
  ['trust_workspace', '--no-approve', []],
  ['full_access', '--approve', []],
] as const)('accepts null Pi state without publishing an identity for %s', async (permissionMode, approval, tools) => {
  peer(`require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const msg=JSON.parse(line);
    if(msg.type==='get_state') return send({type:'response',command:'get_state',success:true,data:{sessionFile:null,sessionId:null}});
    save({msg});send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'ok'}]}});send({type:'agent_settled'});
  })`);
  const input = { ...request('pi_rpc'), permissionMode };
  expect(await new PiRpcAdapter({ executable, env }).runIsolated(input)).toEqual({ replyText: 'ok' });
  const data = recorded();
  expect(data.cwd).toBe(input.cwd);
  expect(data.msg).toEqual({ type: 'prompt', message: input.prompt });
  expect(data.args).toEqual(['--mode', 'rpc', approval, '--no-session', ...tools, '--model', 'example', '--thinking', 'high']);
  expect(data.token).toBeUndefined();
  expect(input.onSessionRef).not.toHaveBeenCalled();
});

it('denies peer requests, stops only the ephemeral ACP child, and preserves work across abort', async () => {
  peer(`const trace=[], replies=[];
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,params,result,error}=JSON.parse(line);
      const respond=result=>send({jsonrpc:'2.0',id,result});
      if(method) trace.push({method,params});
      if(method==='initialize') return respond({protocolVersion:params.protocolVersion,agentCapabilities:{loadSession:true}});
      if(method==='session/new') return respond({sessionId:'fresh'});
      if(method==='session/prompt') {
        save({trace}); if(params.prompt[0].text==='wait') return;
        if(params.prompt[0].text==='work') return respond({stopReason:'end_turn'});
        global.promptId=id;
        for(const [index,name] of ['session/request_permission','session/request_permission','fs/read_text_file','fs/write_text_file'].entries())
          send({jsonrpc:'2.0',id:100+index,method:name,params:{sessionId:'fresh',path:'/private',content:'x',toolCall:{toolCallId:'call'},options:[{kind:index?'allow_once':'reject_once',name:'choice',optionId:'choice'}]}});
      } else if(!method) {
        replies.push({id,result,error}); if(replies.length!==4) return;
        save({trace,replies});send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'fresh',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}}});
        send({jsonrpc:'2.0',id:global.promptId,result:{stopReason:'end_turn'}});
      }
    })`);
  const adapter = new AcpAdapter();
  const input = request('acp');
  const work = { agent: { ...input.agent, workspacePath: root, systemPrompt: '', rolloverSummary: '', sessionRef: null },
    prompt: 'work', signal: input.signal, attachments: [], onLog: vi.fn() } as unknown as AdapterRunContext;
  try {
    work.agent.sessionRef = (await adapter.run(work)).sessionRef;
    const pid = recorded().pid;
    expect(await adapter.runIsolated(input)).toEqual({ replyText: 'ok' });
    const data = recorded();
    expect(data.pid).not.toBe(pid);
    expect(data.cwd).toBe(input.cwd);
    expect(data.trace.map((entry: { method: string }) => entry.method)).toEqual(['initialize', 'session/new', 'session/prompt']);
    expect(data.trace[0].params.clientCapabilities).toEqual({});
    expect(data.trace[1].params).toEqual({ cwd: input.cwd, mcpServers: [] });
    expect(data.token).toBeUndefined();
    expect(data.replies.sort((left: { id: number }, right: { id: number }) => left.id - right.id)).toMatchObject([
      { result: { outcome: { outcome: 'selected', optionId: 'choice' } } }, { result: { outcome: { outcome: 'cancelled' } } },
      { error: { message: expect.stringContaining('自主活动禁止访问本地文件') } },
      { error: { message: expect.stringContaining('自主活动禁止访问本地文件') } },
    ]);
    expect(() => process.kill(data.pid, 0)).toThrow();
    const controller = new AbortController();
    const pending = adapter.runIsolated({ ...input, signal: controller.signal, prompt: 'wait' });
    await vi.waitFor(() => expect(recorded().pid).not.toBe(data.pid));
    controller.abort();
    await expect(pending).rejects.toThrow(/abort/i);
    expect(() => process.kill(recorded().pid, 0)).toThrow();
    await adapter.run(work);
    expect(recorded().pid).toBe(pid);
  } finally { await adapter.closeAll(); }
}, 15000);
