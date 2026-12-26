import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { PermissionMode } from '@z/shared';
import { resolveManifestLaunch } from '../services/providerRegistry.js';
import { cliEnvironment, killTree, resolveCommand, type CliOptions } from '../utils/cliProcess.js';
import { resolveWslCommand, stripWslNotice, toWslPath, wslSpawnArgs } from '../utils/wsl.js';
import type { IsolatedRunRequest, IsolatedRunResult, AdapterRunContext, AdapterRunResult, AgentAdapter } from './agentAdapter.js';
import { cliInput, readEvent } from './cliInput.js';

function piArgs(mode: PermissionMode) {
  const { args } = resolveManifestLaunch('pi');
  // --approve controls project configuration. Tool availability is set separately.
  return mode === 'full_access' ? args.map(arg => arg === '--no-approve' ? '--approve' : arg) : args;
}

const state = z.object({ sessionFile: z.string().nullish(), sessionId: z.string().nullish() });
const handled = z.object({ disposition: z.literal('handled') });
const delta = z.object({ type: z.literal('text_delta'), delta: z.string() });
const assistant = z.object({
  role: z.literal('assistant'), stopReason: z.string().optional(), errorMessage: z.string().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).default([]),
});

type RpcContext = Pick<AdapterRunContext, 'signal' | 'onLog' | 'onStep'> & { wslDistro?: string } & (
  { isolated: true } | { isolated: false; onSessionRef?: AdapterRunContext['onSessionRef'] }
);

async function runRpc(child: ChildProcessWithoutNullStreams, ctx: RpcContext, message: string) {
  const { signal, onLog, onStep } = ctx;
  let exited = false;
  let drain: NodeJS.Timeout | undefined;
  const closed = new Promise<number | null>(done => {
    child.once('close', done);
    child.once('exit', code => {
      exited = true;
      // Drain the last records, but a descendant holding a pipe must not keep a dead launcher alive.
      drain = setTimeout(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        done(code);
      }, 1000);
    });
  });
  let ready = false;
  let sessionRef: string | undefined;
  let replyText = '';
  let assistantError = '';
  let stderr = '';
  let failure: Error | undefined;
  let stopping: Promise<void> | undefined;
  let settled = false;
  let grace: NodeJS.Timeout | undefined;
  let safeguard: NodeJS.Timeout | undefined;
  const send = (command: object) => child.stdin.write(JSON.stringify(command) + '\n');
  const stop = () => { if (!exited) stopping ??= killTree(child); };
  const fail = (error: Error) => { failure ??= error; stop(); };
  const abort = () => {
    if (!exited && child.stdin.writable) send({ type: 'abort' });
    stop();
  };
  const finish = () => {
    if (settled || stopping) return;
    settled = true;
    child.stdin.end();
    safeguard = setTimeout(stop, 1500);
  };
  const handshake = setTimeout(() => fail(new Error('Pi 获取会话状态超时')), 15_000);
  const receive = (event: Record<string, unknown>) => {
    if (stopping) return;
    if (event.type === 'response' && event.success === false) {
      throw new Error('Pi 请求失败：' + String(event.error || '未知错误'));
    }
    if (settled) return;
    if (event.type === 'response') {
      if (event.command === 'get_state' && !ready) {
        ready = true;
        clearTimeout(handshake);
        if (!ctx.isolated) {
          const parsed = state.safeParse(event.data);
          const ref = parsed.data?.sessionFile || parsed.data?.sessionId;
          if (!ref?.trim()) throw new Error('Pi 未返回会话标识');
          sessionRef = ref;
          ctx.onSessionRef?.(ref);
        }
        signal.throwIfAborted();
        send({ type: 'prompt', message });
      } else if (event.command === 'prompt' && handled.safeParse(event.data).success) {
        // A locally handled command has no agent run and will never emit agent_settled.
        finish();
      }
      return;
    }
    if (!ready) return;
    switch (event.type) {
      case 'message_update': {
        const parsed = delta.safeParse(event.assistantMessageEvent);
        if (parsed.success) onLog(parsed.data.delta);
        break;
      }
      case 'tool_execution_start':
      case 'tool_execution_end': {
        const status = event.type === 'tool_execution_start' ? '开始' : event.isError ? '失败' : '完成';
        const step = String(event.toolName || '工具调用') + ' · ' + status;
        onStep(step);
        onLog('[' + step + ']\n');
        break;
      }
      case 'message_end': {
        const parsed = assistant.safeParse(event.message);
        if (!parsed.success) break;
        const { content, stopReason, errorMessage } = parsed.data;
        replyText = content.filter(block => block.type === 'text').map(block => block.text).join('\n');
        assistantError = stopReason === 'error' ? errorMessage || 'Pi 运行失败' : '';
        if (stopReason === 'aborted') assistantError = 'Pi 已取消本次操作';
        break;
      }
      case 'auto_retry_end': {
        if (event.success === false) assistantError = String(event.finalError || assistantError || 'Pi 重试失败');
        break;
      }
      case 'agent_start':
      case 'auto_retry_start':
      case 'compaction_start':
        clearTimeout(grace);
        grace = undefined;
        break;
      case 'agent_end':
        // Older Pi versions have no settled event. A retry may take much longer than this grace period.
        clearTimeout(grace);
        grace = event.willRetry ? undefined : setTimeout(finish, 500);
        break;
      case 'agent_settled':
        if (event.aborted) throw new Error('Pi 已取消本次操作');
        finish();
        break;
    }
  };

  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  // Pi records end at LF only. Unicode line separators are legal inside JSON string values.
  let pending = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    try {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      for (const line of lines) receive(readEvent(line, onLog));
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
  const diagnostics = createInterface({ input: child.stderr, crlfDelay: Infinity });
  diagnostics.on('error', fail);
  diagnostics.on('line', (line: string) => {
    const text = ctx.wslDistro ? stripWslNotice(line) : line;
    if (!text) return;
    stderr = (stderr + text + '\n').slice(-2048);
    try { onLog(text + '\n'); }
    catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
  });
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    else send({ type: 'get_state' });
    const code = await closed;
    await stopping;
    signal.throwIfAborted();
    if (failure) throw failure;
    if (assistantError) throw new Error(assistantError);
    if ((!settled && !grace) || (code !== 0 && !stopping)) {
      throw new Error(stderr.trim() || 'Pi 进程意外退出 (' + code + ')');
    }
    return { replyText, sessionRef };
  } finally {
    signal.removeEventListener('abort', abort);
    clearTimeout(handshake);
    clearTimeout(grace);
    clearTimeout(safeguard);
    clearTimeout(drain);
  }
}

export class PiRpcAdapter implements AgentAdapter {
  constructor(private readonly options: CliOptions = {}) {}

  private async launch(cwd: string, signal: AbortSignal, args: string[], wslDistro?: string) {
    const manifest = resolveManifestLaunch('pi');
    const env = cliEnvironment(this.options.env, undefined, this.options.readProxy);
    const launch = wslDistro
      ? wslSpawnArgs(wslDistro, cwd, ...await resolveWslCommand(wslDistro, manifest.command, args))
      : resolveCommand(this.options.executable ?? manifest.command, env);
    signal.throwIfAborted();
    return spawn(launch.file, wslDistro ? launch.args : [...launch.args, ...args], {
      cwd: wslDistro ? undefined : cwd, env: wslDistro ? { ...env, WSL_UTF8: '1' } : env,
      shell: false, windowsHide: true, detached: process.platform !== 'win32',
    });
  }

  async runIsolated({ agent, signal, prompt, cwd, permissionMode = 'safe_approval' }: IsolatedRunRequest): Promise<IsolatedRunResult> {
    signal.throwIfAborted();
    const { model, reasoningEffort, wslDistro } = agent.adapterConfig;
    const args = [...piArgs(permissionMode), '--no-session'];
    if (permissionMode === 'safe_approval') {
      args.push('--no-tools', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files');
    }
    if (model) args.push('--model', model);
    if (reasoningEffort) args.push('--thinking', ['low', 'medium', 'high'].includes(reasoningEffort) ? reasoningEffort : 'xhigh');
    const child = await this.launch(cwd, signal, args, wslDistro);
    const { replyText } = await runRpc(child, { signal, wslDistro, onLog: () => {}, onStep: () => {}, isolated: true }, prompt);
    return { replyText };
  }

  async run(ctx: AdapterRunContext): Promise<AdapterRunResult> {
    const { agent, signal } = ctx;
    signal.throwIfAborted();
    const { model, reasoningEffort, wslDistro } = agent.adapterConfig;
    const { cwd, stdin } = cliInput({ ...ctx, mcp: undefined, agent: { ...agent, systemPrompt: '' } });
    const args = piArgs(ctx.permissionMode);
    if (model) args.push('--model', model);
    if (reasoningEffort) {
      args.push('--thinking', ['low', 'medium', 'high'].includes(reasoningEffort) ? reasoningEffort : 'xhigh');
    }
    if (agent.sessionRef) args.push('--session', wslDistro ? toWslPath(agent.sessionRef) : agent.sessionRef);
    if (ctx.permissionMode === 'safe_approval') args.push('--tools', 'read,grep,find,ls', '--no-mcp');
    let dir: string | undefined;
    try {
      if (agent.systemPrompt.trim()) {
        dir = await mkdtemp(join(this.options.tempDir ?? tmpdir(), 'z-pi-'));
        const path = join(dir, 'system.md');
        await writeFile(path, agent.systemPrompt, { mode: 0o600, flag: 'wx' });
        args.push('--append-system-prompt', wslDistro ? toWslPath(path) : path);
      }
      const child = await this.launch(cwd, signal, args, wslDistro);
      return await runRpc(child, { ...ctx, wslDistro, isolated: false }, stdin);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
