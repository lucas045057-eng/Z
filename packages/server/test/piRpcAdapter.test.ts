import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defaultAutonomousAgentConfig } from '@z/shared';
import type { AdapterRunContext } from '../src/adapters/agentAdapter.js';
import { PiRpcAdapter } from '../src/adapters/piRpcAdapter.js';
import * as cli from '../src/utils/cliProcess.js';
import * as wsl from '../src/utils/wsl.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn,
}));

let root: string;
let binary: string;
beforeEach(() => {
  root = mkdtempSync(join(process.cwd(), '.test-pi-'));
  binary = join(root, process.platform === 'win32' ? 'pi.exe' : 'pi');
  writeFileSync(binary, '');
  vi.spyOn(wsl, 'resolveWslCommand').mockImplementation(async (_distro, _bin, args) => ['/home/me/.local/bin/pi', args]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  spawn.mockReset();
  rmSync(root, { recursive: true, force: true });
});

function context(): AdapterRunContext {
  const now = new Date().toISOString();
  return {
    agent: {
      id: 'agent', displayName: 'Pi', handle: 'test', avatar: 'π', bio: '', category: 'work',
      adapterType: 'pi_rpc', workspacePath: root, permissionMode: 'safe_approval',
      worktreeEnabled: false, worktreePath: null, worktreeBranch: null, worktreeBaseRef: null,
      systemPrompt: '私密系统指令\n第二行', rolloverSummary: '上次已完成', segmentIndex: 2, sessionRef: null,
      runtimeStatus: 'running', lifecycleStatus: 'active', cronEnabled: false, cronCatchUpEnabled: true,
      cronPrompt: null, cronExpr: null, lastScheduledSlot: null,
      adapterConfig: { providerId: 'pi' }, skillIds: [], autonomous: defaultAutonomousAgentConfig(), createdAt: now, updatedAt: now,
    },
    run: {
      id: 'run', agentId: 'agent', triggerType: 'progress_report', status: 'running', postId: null,
      triggerCommentId: null, promptText: '', logTail: '', currentStep: '', errorMessage: null,
      permissionOverride: null, startedAt: now, finishedAt: null, createdAt: now,
    },
    prompt: '检查 & echo "$(whoami)"\n下一行', turns: [], permissionMode: 'safe_approval',
    attachments: [{
      id: 'upload', ownerType: 'post', ownerId: 'p', originalName: '图片.png', storedRelPath: 'file.png',
      localSourcePath: 'E:\\项目\\a b.png', mimeType: 'image/png', isImage: true,
      sizeBytes: 42, url: '/api/uploads/upload', createdAt: now,
    }],
    signal: new AbortController().signal, onLog: vi.fn(), onStep: vi.fn(), onSessionRef: vi.fn(),
  };
}

async function start(ctx: AdapterRunContext, linger = false) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
  });
  spawn.mockReturnValue(child);
  const sent: string[] = [];
  child.stdin.on('data', data => sent.push(data.toString()));
  child.stdin.on('finish', () => { if (!linger) child.emit('close', 0); });
  const kill = vi.spyOn(cli, 'killTree').mockImplementation(async () => { child.emit('close', null); });
  const emit = (record: object) => child.stdout.write(JSON.stringify(record) + '\n');
  const state = (data = { sessionFile: '/home/me/pi.jsonl', sessionId: 'new' }) =>
    emit({ type: 'response', command: 'get_state', success: true, data });
  const answer = (text: string) => emit({ type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } });
  const result = new PiRpcAdapter({ env: { PATH: root }, readProxy: () => '', tempDir: root }).run(ctx);
  await vi.waitFor(() => expect(sent).toEqual(['{"type":"get_state"}\n']), { interval: 5 });
  const [file, args, options] = spawn.mock.calls[0]! as [string, string[], object];
  return { child, sent, emit, state, answer, result, file, args, options, kill };
}

it.each([
  ['safe_approval', ['--no-approve', '--tools', 'read,grep,find,ls', '--no-mcp']],
  ['trust_workspace', ['--no-approve']],
  ['full_access', ['--approve']],
] as const)('selects Pi project and tool permissions for %s', async (permissionMode, flags) => {
  const ctx = context();
  ctx.agent.systemPrompt = '';
  const { args, state, emit, result } = await start({ ...ctx, permissionMode });
  state();
  emit({ type: 'agent_settled' });
  await result;
  expect(args).toEqual(['--mode', 'rpc', ...flags]);
});

it('waits for state, streams LF-framed updates and persists the settled reply after a retry', async () => {
  const ctx = context();
  ctx.skills = [{ id: 's', name: '审阅', slug: 'review', content: '先检查边界条件' }];
  ctx.agent.adapterConfig = { model: 'foo/a & b', reasoningEffort: 'ultra' };
  const { child, sent, emit, state, answer, result, file, args, options, kill } = await start(ctx);
  expect(file).toBe(binary);
  expect(options).toMatchObject({ cwd: root, windowsHide: true, shell: false });
  expect(args.slice(0, 3)).toEqual(['--mode', 'rpc', '--no-approve']);
  expect(args[args.indexOf('--model') + 1]).toBe('foo/a & b');
  expect(args[args.indexOf('--thinking') + 1]).toBe('xhigh');
  expect(args[args.indexOf('--tools') + 1]).toBe('read,grep,find,ls');
  expect(args).not.toContain('--session');
  const path = args[args.indexOf('--append-system-prompt') + 1]!;
  expect(readFileSync(path, 'utf8')).toBe(ctx.agent.systemPrompt);
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  emit({ type: 'response', command: 'unrelated', success: true });
  expect(sent).toHaveLength(1);
  state();
  expect(ctx.onSessionRef).toHaveBeenCalledWith('/home/me/pi.jsonl');
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatch(/^[^\r\n]+\n$/);
  const prompt = JSON.parse(sent[1]!);
  expect(prompt.type).toBe('prompt');
  expect(prompt.message).toContain(ctx.prompt);
  expect(prompt.message).toContain(ctx.agent.rolloverSummary);
  expect(prompt.message).toContain('先检查边界条件');
  expect(prompt.message).toContain(ctx.attachments[0]!.localSourcePath);
  expect(prompt.message).not.toContain(ctx.agent.systemPrompt);
  emit({ type: 'response', command: 'prompt', success: true });
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'retry me' } });
  vi.useFakeTimers();
  emit({ type: 'agent_end', willRetry: true });
  await vi.advanceTimersByTimeAsync(5000);
  expect(child.stdin.writableEnded).toBe(false);
  vi.useRealTimers();
  emit({ type: 'tool_execution_start', toolName: 'read' });
  emit({ type: 'tool_execution_end', toolName: 'read', isError: false });
  expect(ctx.onStep).toHaveBeenCalledTimes(2);
  expect(ctx.onLog).toHaveBeenCalledWith(expect.stringContaining('read'));
  const delta = '换\u2028行\u2029测试';
  const bytes = Buffer.from(JSON.stringify({ type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta } }) + '\r\n');
  const split = bytes.indexOf('换') + 1;
  child.stdout.write(bytes.subarray(0, split));
  child.stdout.write(bytes.subarray(split));
  expect(ctx.onLog).toHaveBeenCalledWith(delta);
  answer('初稿');
  answer('最终回复');
  emit({ type: 'agent_end', willRetry: false });
  expect(child.stdin.writableEnded).toBe(false);
  emit({ type: 'agent_settled', aborted: false });
  await expect(result).resolves.toEqual({ replyText: '最终回复', sessionRef: '/home/me/pi.jsonl' });
  expect(child.stdin.writableEnded).toBe(true);
  expect(kill).not.toHaveBeenCalled();
  expect(readdirSync(root)).toHaveLength(1);
});

it('resumes in WSL with Linux paths and distinct argv tokens, stripping only proxy notices', async () => {
  const ctx = context();
  ctx.agent.workspacePath = '/home/me/work dir';
  ctx.agent.sessionRef = '/home/me/session 1.jsonl';
  ctx.agent.adapterConfig = { wslDistro: 'Ubuntu-24.04', reasoningEffort: 'medium' };
  ctx.permissionMode = 'trust_workspace';
  const { child, sent, emit, state, answer, result, file, args, options } = await start(ctx);
  expect(file).toBe('wsl.exe');
  expect(options).toMatchObject({ shell: false, windowsHide: true });
  expect(options).not.toHaveProperty('cwd', ctx.agent.workspacePath);
  expect(args.slice(0, 9)).toEqual(['-d', 'Ubuntu-24.04', '--cd', '/home/me/work dir', '--exec',
    '/home/me/.local/bin/pi', '--mode', 'rpc', '--no-approve']);
  expect(args[args.indexOf('--session') + 1]).toBe(ctx.agent.sessionRef);
  expect(args[args.indexOf('--thinking') + 1]).toBe('medium');
  expect(args[args.indexOf('--append-system-prompt') + 1]).toMatch(/^\/[^\\]+$/);
  expect(args).not.toContain('--tools');
  state({ sessionFile: '', sessionId: 'session-id' });
  expect(ctx.onSessionRef).toHaveBeenCalledWith('session-id');
  expect(JSON.parse(sent[1]!).message).toContain('/mnt/e/项目/a b.png');
  child.stderr.write('wsl: localhost proxies are not supported in NAT mode.\nwarning\n');
  answer('你好');
  emit({ type: 'agent_settled' });
  await expect(result).resolves.toMatchObject({ replyText: '你好' });
  expect(ctx.onLog).toHaveBeenCalledWith('warning\n');
  expect(ctx.onLog).not.toHaveBeenCalledWith(expect.stringContaining('proxies'));
  expect(readdirSync(root)).toHaveLength(1);
});

it.each(['get_state', 'prompt'])('reports a rejected %s and removes its temporary file', async command => {
  const { emit, state, result } = await start(context());
  if (command === 'prompt') state();
  emit({ type: 'response', command, success: false, error: '模型不可用' });
  await expect(result).rejects.toThrow('模型不可用');
  expect(readdirSync(root)).toHaveLength(1);
});

it('does not send a prompt if the session cannot be reserved', async () => {
  const ctx = context();
  ctx.onSessionRef = () => { throw new Error('会话已被其他 Agent 绑定'); };
  const { sent, state, result } = await start(ctx);
  state();
  await expect(result).rejects.toThrow('会话已被其他 Agent 绑定');
  expect(sent).toHaveLength(1);
  expect(readdirSync(root)).toHaveLength(1);
});

it('rejects an unexpected exit during retry even when Pi returned a partial reply', async () => {
  const { state, child, answer, emit, result } = await start(context());
  state();
  answer('未完成的回复');
  emit({ type: 'agent_end', willRetry: true });
  child.stderr.write('连接失败\n');
  child.emit('close', 1);
  await expect(result).rejects.toThrow('连接失败');
});

it('reports the terminal retry failure even if a prior assistant message had text', async () => {
  const { state, answer, emit, result } = await start(context());
  state();
  answer('进行中');
  emit({ type: 'agent_end', willRetry: true });
  emit({ type: 'auto_retry_start', attempt: 1 });
  emit({ type: 'auto_retry_end', success: false, finalError: '重试次数耗尽' });
  emit({ type: 'agent_settled' });
  await expect(result).rejects.toThrow('重试次数耗尽');
});

it('does not suppress a late prompt rejection when shutdown has started', async () => {
  const { state, answer, emit, result } = await start(context());
  state();
  answer('进行中');
  emit({ type: 'agent_settled' });
  emit({ type: 'response', command: 'prompt', success: false, error: '会话写入失败' });
  await expect(result).rejects.toThrow('会话写入失败');
});

it('cancels during session reservation without sending the prompt', async () => {
  const ctx = context();
  const controller = new AbortController();
  ctx.signal = controller.signal;
  ctx.onSessionRef = () => controller.abort(new Error('停止运行'));
  const { state, sent, result } = await start(ctx);
  state();
  await expect(result).rejects.toThrow('停止运行');
  expect(sent).toEqual(['{"type":"get_state"}\n', '{"type":"abort"}\n']);
});

it('limits a silent startup and cleans up after an unresponsive get_state', async () => {
  vi.useFakeTimers();
  const { result, sent, kill } = await start(context());
  const check = expect(result).rejects.toThrow('超时');
  await vi.advanceTimersByTimeAsync(20_000);
  await check;
  expect(sent).toHaveLength(1);
  expect(kill).toHaveBeenCalledTimes(1);
  expect(readdirSync(root)).toHaveLength(1);
});

it('releases inherited pipes after an unexpected launcher exit without killing an exited PID', async () => {
  const { child, result, kill } = await start(context());
  vi.useFakeTimers();
  const check = expect(result).rejects.toThrow('意外退出');
  child.emit('exit', 3);
  await vi.advanceTimersByTimeAsync(2000);
  expect(child.stdout.destroyed).toBe(true);
  expect(child.stderr.destroyed).toBe(true);
  await check;
  expect(kill).not.toHaveBeenCalled();
});

it('fails on a final assistant error and ignores earlier intermediate text', async () => {
  const { state, answer, emit, result } = await start(context());
  state();
  answer('正在处理');
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '额度不足' } });
  emit({ type: 'agent_settled' });
  await expect(result).rejects.toThrow('额度不足');
});

it('aborts the RPC before killing the process tree and cleaning up', async () => {
  const ctx = context();
  const controller = new AbortController();
  ctx.signal = controller.signal;
  const { state, sent, result, kill } = await start(ctx);
  state();
  controller.abort(new Error('运行已取消'));
  await expect(result).rejects.toThrow('运行已取消');
  expect(sent.at(-1)).toBe('{"type":"abort"}\n');
  expect(kill).toHaveBeenCalledTimes(1);
  expect(readdirSync(root)).toHaveLength(1);
});

it('handles an older agent_end-only process that lingers after stdin closes', async () => {
  const ctx = context();
  ctx.agent.systemPrompt = '';
  const { state, answer, emit, result, args, kill } = await start(ctx, true);
  expect(args).not.toContain('--append-system-prompt');
  state();
  answer('完成');
  vi.useFakeTimers();
  emit({ type: 'agent_end' });
  await vi.advanceTimersByTimeAsync(5000);
  await expect(result).resolves.toMatchObject({ replyText: '完成' });
  expect(kill).toHaveBeenCalledTimes(1);
});
