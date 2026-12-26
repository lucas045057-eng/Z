import { z } from 'zod';
import type { PermissionMode } from '@z/shared';
import { type CliOptions, runCli } from '../utils/cliProcess.js';
import { toWslPath } from '../utils/wsl.js';
import type { IsolatedRunRequest, IsolatedRunResult, AgentAdapter, AdapterRunContext, AdapterRunResult } from './agentAdapter.js';
import { cliInput, readEvent } from './cliInput.js';

const sandbox: Record<PermissionMode, string> = {
  safe_approval: 'read-only',
  trust_workspace: 'workspace-write',
  full_access: 'danger-full-access',
};

const itemSchema = z.object({
  type: z.string(), text: z.string().optional(), command: z.string().optional(),
  server: z.string().optional(), tool: z.string().optional(), aggregated_output: z.string().nullish(),
});

export class CodexCliAdapter implements AgentAdapter {
  constructor(private readonly options: CliOptions = {}) {}

  async runIsolated({ agent, cwd, prompt, signal, permissionMode = 'safe_approval' }: IsolatedRunRequest): Promise<IsolatedRunResult> {
    const { model, reasoningEffort, serviceTier, wslDistro } = agent.adapterConfig;
    const args = ['exec'];
    if (model) args.push('-c', 'model=' + JSON.stringify(model));
    if (reasoningEffort) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(reasoningEffort));
    if (serviceTier) args.push('-c', 'service_tier=' + JSON.stringify(serviceTier));
    args.push('--ephemeral');
    if (permissionMode === 'safe_approval') args.push('--ignore-rules');
    args.push('-s', sandbox[permissionMode], '-C', wslDistro ? toWslPath(cwd) : cwd,
      '--json', '--skip-git-repo-check', '-');
    let replyText = '';
    let failure = '';
    const onLog = () => {};
    await runCli('codex', this.options, { cwd, wslDistro, stdin: prompt, signal, args, onLog, onLine(line) {
      const event = readEvent(line, onLog);
      if (event.type === 'error' || event.type === 'turn.failed') {
        const error = z.object({ message: z.string() }).safeParse(event.error ?? event);
        failure = error.data?.message || failure || 'Codex 运行失败';
        if (event.type === 'turn.failed') throw new Error(failure);
      }
      if (event.type !== 'item.completed') return;
      const item = itemSchema.safeParse(event.item).data;
      if (item?.type === 'agent_message' && item.text) replyText = item.text;
    } });
    if (failure && !replyText) throw new Error(failure);
    return { replyText };
  }

  async run(ctx: AdapterRunContext): Promise<AdapterRunResult> {
    const input = cliInput(ctx);
    // Codex 0.172: keep configuration and workspace flags on the exec parent.
    const args = ['exec'];
    const { model, reasoningEffort, serviceTier } = ctx.agent.adapterConfig;
    if (model) args.push('-c', 'model=' + JSON.stringify(model));
    if (reasoningEffort) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(reasoningEffort));
    if (serviceTier) args.push('-c', 'service_tier=' + JSON.stringify(serviceTier));
    if (ctx.mcp && !input.wslDistro) {
      args.push('-c', 'mcp_servers.z.url=' + JSON.stringify(ctx.mcp.url),
        '-c', 'mcp_servers.z.bearer_token_env_var="Z_MCP_TOKEN"');
    }
    args.push('-s', sandbox[ctx.permissionMode], '-C', input.wslDistro ? toWslPath(input.cwd) : input.cwd);
    let sessionRef = ctx.agent.sessionRef;
    if (sessionRef) args.push('resume', sessionRef);
    args.push('--json', '--skip-git-repo-check');
    for (const file of ctx.attachments) {
      if (file.isImage && file.localSourcePath) {
        args.push('-i', input.wslDistro ? toWslPath(file.localSourcePath) : file.localSourcePath);
      }
    }
    // On a new turn -i accepts multiple values, so delimit the positional stdin marker.
    if (!sessionRef && args.includes('-i')) args.push('--');
    args.push('-');

    let replyText = '';
    let errorMessage = '';
    const onLine = (line: string) => {
      const event = readEvent(line, ctx.onLog);
      if (event.type === 'thread.started' && typeof event.thread_id === 'string' && event.thread_id) {
        sessionRef = event.thread_id;
        ctx.onSessionRef?.(sessionRef);
      }
      if (event.type === 'error' || event.type === 'turn.failed') {
        const error = z.object({ message: z.string() }).safeParse(event.error ?? event);
        errorMessage = error.success ? error.data.message : 'Codex 运行失败';
        ctx.onLog(errorMessage + '\n');
        if (event.type === 'turn.failed') throw new Error(errorMessage);
      }
      if (event.type !== 'item.started' && event.type !== 'item.completed') return;
      const parsed = itemSchema.safeParse(event.item);
      if (!parsed.success) return;
      const item = parsed.data;
      if (item.type === 'agent_message') {
        if (item.text && event.type === 'item.completed') {
          replyText = item.text;
          ctx.onLog(replyText);
        }
      } else {
        const step = item.command || (item.tool && [item.server, item.tool].filter(Boolean).join('.')) || item.type;
        ctx.onStep(step);
        ctx.onLog('[' + step + ']\n');
        if (item.aggregated_output) ctx.onLog(item.aggregated_output.slice(-32768));
      }
    };
    try {
      await runCli('codex', this.options, { ...input, args, onLine });
      if (errorMessage && !replyText) throw new Error(errorMessage);
    } catch (error) {
      ctx.signal.throwIfAborted();
      const diagnostic = [error instanceof Error ? error.message : '', errorMessage]
        .find(message => /already has an active writer/i.test(message));
      if (diagnostic) {
        throw new Error('该 Codex 会话正被 Codex 桌面端或其他终端占用，请先关闭原窗口，或在设置里点「压缩总结并开启新对话段」。原始信息：' + diagnostic);
      }
      throw error;
    }
    return { replyText, sessionRef };
  }
}
