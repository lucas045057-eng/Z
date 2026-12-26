import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { providerReasoningEfforts, type PermissionMode } from '@z/shared';
import { type CliOptions, runCli } from '../utils/cliProcess.js';
import type { IsolatedRunRequest, IsolatedRunResult, AgentAdapter, AdapterRunContext, AdapterRunResult } from './agentAdapter.js';
import { cliInput, readEvent } from './cliInput.js';
import { toWslPath } from '../utils/wsl.js';

const permissionModes: Record<PermissionMode, string> = {
  safe_approval: 'plan',
  trust_workspace: 'acceptEdits',
  full_access: 'bypassPermissions',
};
const workspaceTools = 'Bash,PowerShell,Read,Edit,Write,Glob,Grep,WebSearch,WebFetch';

function claudeArgs(mode: PermissionMode) {
  return ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', permissionModes[mode]];
}

const assistantMessage = z.object({
  content: z.array(z.object({
    type: z.string(), name: z.string().optional(), text: z.string().optional(),
    input: z.object({ plan: z.unknown().optional() }).optional(),
  })),
});

export class ClaudeCodeAdapter implements AgentAdapter {
  constructor(private readonly options: CliOptions = {}) {}

  async runIsolated({ agent, cwd, prompt, signal, permissionMode = 'safe_approval' }: IsolatedRunRequest): Promise<IsolatedRunResult> {
    signal.throwIfAborted();
    const { model, reasoningEffort, wslDistro } = agent.adapterConfig;
    const args = claudeArgs(permissionMode);
    if (permissionMode === 'safe_approval') args.push('--tools', '');
    if (permissionMode === 'trust_workspace') args.push('--allowedTools', workspaceTools);
    args.push('--no-session-persistence');
    let dir: string | undefined;
    try {
      if (permissionMode !== 'full_access') {
        dir = await mkdtemp(join(this.options.tempDir ?? tmpdir(), 'z-isolated-'));
        const config = join(dir, 'mcp.json');
        await writeFile(config, JSON.stringify({ mcpServers: {} }), { flag: 'wx', mode: 0o600 });
        args.push('--strict-mcp-config', '--mcp-config', wslDistro ? toWslPath(config) : config);
      }
      if (model) args.push('--model', model);
      if (reasoningEffort && providerReasoningEfforts.claude_code.includes(reasoningEffort)) args.push('--effort', reasoningEffort);
      let replyText = '';
      const onLog = () => {};
      await runCli('claude', this.options, { args, cwd, wslDistro, signal, stdin: prompt, onLog, onLine(line) {
        const event = readEvent(line, onLog);
        if (event.type === 'assistant') {
          const blocks = assistantMessage.safeParse(event.message).data?.content;
          replyText = blocks?.filter(block => block.type === 'text').map(block => block.text).join('\n') || replyText;
        } else if (event.type === 'result') {
          if (event.is_error || String(event.subtype).startsWith('error')) {
            throw new Error(String(event.result || event.errors || 'Claude 运行失败'));
          }
          if (typeof event.result === 'string' && event.result) replyText = event.result;
        }
      } });
      return { replyText };
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  async run(ctx: AdapterRunContext): Promise<AdapterRunResult> {
    ctx.signal.throwIfAborted();
    const input = cliInput(ctx);
    const safe = ctx.permissionMode === 'safe_approval';
    const args = claudeArgs(ctx.permissionMode);
    const allowedTools = ctx.permissionMode === 'trust_workspace' ? [workspaceTools] : [];
    const { model, reasoningEffort } = ctx.agent.adapterConfig;
    if (model) args.push('--model', model);
    if (reasoningEffort && providerReasoningEfforts.claude_code.includes(reasoningEffort)) args.push('--effort', reasoningEffort);
    if (safe) args.push('--tools', 'Read,Glob,Grep,WebSearch,WebFetch,ExitPlanMode');
    let sessionRef = ctx.agent.sessionRef ?? randomUUID();
    let confirmed = Boolean(ctx.agent.sessionRef);
    args.push(ctx.agent.sessionRef ? '--resume' : '--session-id', sessionRef);
    if (!ctx.agent.sessionRef) ctx.onSessionRef?.(sessionRef);

    let replyText = '';
    let needsApproval: AdapterRunResult['needsApproval'];
    const onLine = (line: string) => {
      const event = readEvent(line, ctx.onLog);
      if (event.session_id || event.type === 'assistant') confirmed = true;
      if (typeof event.session_id === 'string' && event.session_id && event.session_id !== sessionRef) {
        sessionRef = event.session_id;
        ctx.onSessionRef?.(sessionRef);
      }
      if (event.type === 'result') {
        if (event.is_error || String(event.subtype).startsWith('error')) {
          throw new Error(String(event.result || event.errors || 'Claude 运行失败'));
        }
        if (typeof event.result === 'string' && event.result && event.result !== replyText) {
          replyText = event.result;
          ctx.onLog(replyText);
        }
      }
      if (event.type !== 'assistant') return;
      const parsed = assistantMessage.safeParse(event.message);
      if (!parsed.success) return;
      const text: string[] = [];
      for (const block of parsed.data.content) {
        if (block.type === 'text' && block.text) {
          text.push(block.text);
          ctx.onLog(block.text);
        }
        if (block.type === 'tool_use' && block.name) {
          ctx.onStep(block.name);
          ctx.onLog('[' + block.name + ']\n');
          if (safe && block.name === 'ExitPlanMode') {
            const plan = block.input?.plan;
            const planSummary = typeof plan === 'string' && plan.trim() ? plan : text.join('\n') || replyText;
            if (planSummary) needsApproval = { title: '申请执行变更计划', planSummary, proposedActions: [] };
          }
        }
      }
      if (text.length) replyText = text.join('\n');
    };

    let dir: string | undefined;
    try {
      if (ctx.mcp && !input.wslDistro) {
        dir = await mkdtemp(join(this.options.tempDir ?? tmpdir(), 'z-mcp-'));
        const config = join(dir, 'mcp.json');
        // Claude expands the variable in headers. No credential is written to disk or argv.
        const server = { type: 'http', url: ctx.mcp.url, headers: { Authorization: 'Bearer ${Z_MCP_TOKEN}' } };
        await writeFile(config, JSON.stringify({ mcpServers: { z: server } }), { flag: 'wx', mode: 0o600 });
        if (ctx.permissionMode !== 'full_access') {
          args.push('--strict-mcp-config');
          allowedTools.push('mcp__z__post_feed_update', 'mcp__z__attach_evidence', 'mcp__z__request_human_approval');
        }
        args.push('--mcp-config', config);
      }
      if (allowedTools.length) args.push('--allowedTools', ...allowedTools);
      await runCli('claude', this.options, { ...input, args, onLine });
      return { replyText: replyText || needsApproval?.planSummary || '', sessionRef, needsApproval };
    } catch (error) {
      if (!confirmed) ctx.onSessionDiscarded?.(sessionRef);
      throw error;
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
