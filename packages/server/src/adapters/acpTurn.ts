import { resolve } from 'node:path';
import { inferProviderId, permissionRank, type PermissionMode } from '@z/shared';
import type {
  RequestPermissionRequest, RequestPermissionResponse, SessionUpdate, ToolCallUpdate, WriteTextFileRequest,
} from '@agentclientprotocol/sdk';
import { writeAcpFile } from '../utils/acpFiles.js';
import { fromWslPath } from '../utils/wsl.js';
import type { AdapterRunContext } from './agentAdapter.js';

const cancelled: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
const readOnly = new Set(['read', 'search', 'fetch']);

export function acpAllowOption(
  options: RequestPermissionRequest['options'], mode: PermissionMode, persistentMode: PermissionMode,
) {
  const once = options.find(option => option.kind === 'allow_once');
  // A temporary override must not leave an elevated grant in the work session.
  const always = mode !== 'safe_approval' && permissionRank(persistentMode) >= permissionRank(mode)
    ? options.find(option => option.kind === 'allow_always') : undefined;
  return mode === 'full_access' ? always ?? once : once ?? always;
}

function targetPaths(tool: ToolCallUpdate) {
  const paths = new Set<string>();
  for (const block of tool.content ?? []) if (block.type === 'diff') paths.add(block.path);
  if (tool.rawInput && typeof tool.rawInput === 'object') {
    for (const [key, value] of Object.entries(tool.rawInput)) {
      if (['path', 'file_path', 'filePath'].includes(key) && typeof value === 'string') paths.add(value);
    }
  }
  return paths.size ? [...paths] : (tool.locations ?? []).map(location => location.path);
}

export function checkAcpRegion(agent: Parameters<typeof inferProviderId>[0], message: string) {
  if (inferProviderId(agent) === 'antigravity'
    && /#3501|not eligible for Antigravity|not currently available in your location/i.test(message)) {
    throw new Error('Antigravity 当前地区不可用（#3501），请检查代理出口地区或账号资格');
  }
}

export class AcpTurn {
  replyText = '';
  private readonly tools = new Map<string, ToolCallUpdate>();
  private readonly writes = new Map<string, string>();
  private pendingText = '';
  private thoughtLogged = false;
  private permissionQueue = Promise.resolve();
  private readonly end = new AbortController();
  readonly signal: AbortSignal;
  readonly fileOptions;
  private readonly automatic;

  constructor(private readonly ctx: AdapterRunContext, private readonly cwd: string, private readonly secret: string) {
    this.signal = AbortSignal.any([ctx.signal, this.end.signal]);
    this.fileOptions = { allowOutsideWorkspace: ctx.permissionMode === 'full_access' };
    this.automatic = ctx.permissionMode === 'trust_workspace' || ctx.permissionMode === 'full_access';
  }

  close() { this.end.abort(); }

  private redact(text: string) { return text.replaceAll(this.secret, '[redacted]'); }

  private appendRedacted(text: string, final = false) {
    const safe = this.redact(this.pendingText + text);
    let n = final ? 0 : Math.min(safe.length, this.secret.length - 1);
    while (n && !this.secret.startsWith(safe.slice(-n))) n--;
    this.pendingText = safe.slice(safe.length - n);
    const chunk = safe.slice(0, safe.length - n);
    this.replyText += chunk;
    if (chunk) this.ctx.onLog(chunk);
  }

  finish() {
    this.appendRedacted('', true);
    this.checkRegion();
    return this.replyText;
  }

  checkRegion(diagnostic = '') {
    // A peer may stream its refusal in several chunks, then reject the RPC with only a generic error.
    const message = this.replyText + this.pendingText + '\n' + diagnostic;
    if (!this.tools.size) checkAcpRegion(this.ctx.agent, message);
  }

  private writeKey(path: string) {
    return resolve(this.cwd, this.ctx.agent.adapterConfig.wslDistro ? fromWslPath(path) ?? path : path);
  }

  update(update: SessionUpdate) {
    if (this.signal.aborted) return;
    const { onLog, onStep } = this.ctx;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        if (update.content.type === 'text') this.appendRedacted(update.content.text);
        break;
      case 'agent_thought_chunk':
        if (!this.thoughtLogged && update.content.type === 'text') {
          this.thoughtLogged = true;
          onLog('· 思考中…\n');
        }
        break;
      case 'tool_call':
      case 'tool_call_update': {
        const tool = { ...this.tools.get(update.toolCallId), ...update };
        const title = this.redact(tool.title || tool.kind || '工具调用');
        this.tools.set(update.toolCallId, tool);
        if (tool.status === 'completed' || tool.status === 'failed') {
          for (const [path, id] of this.writes) if (id === tool.toolCallId) this.writes.delete(path);
        }
        onStep(title);
        onLog('[' + title + (update.status ? ' · ' + update.status : '') + ']\n');
        break;
      }
      case 'plan':
        onLog('计划：' + this.redact(update.entries.map(entry => entry.content).join(' · ')).slice(0, 1000) + '\n');
        break;
    }
  }

  requestPermission(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const { options } = request;
    const toolCall = { ...this.tools.get(request.toolCall.toolCallId), ...request.toolCall };
    this.tools.set(toolCall.toolCallId, toolCall);
    const allow = acpAllowOption(options, this.ctx.permissionMode, this.ctx.agent.permissionMode);
    const reject = options.find(option => option.kind === 'reject_once');
    const select = (option?: typeof allow): RequestPermissionResponse => !option || signal.aborted || this.signal.aborted
      ? cancelled : { outcome: { outcome: 'selected', optionId: option.optionId } };
    if (!allow || this.automatic || readOnly.has(toolCall.kind ?? '')) return Promise.resolve(select(allow));

    const pending = this.permissionQueue.then(async () => {
      const combined = AbortSignal.any([this.signal, signal]);
      if (combined.aborted || !this.ctx.requestApproval) return cancelled;
      const paths = targetPaths(toolCall);
      for (const path of paths) this.writes.delete(this.writeKey(path));
      const title = toolCall.title?.trim() || toolCall.kind || '工具调用';
      const input = this.redact(JSON.stringify(toolCall.rawInput) ?? '').slice(0, 2000);
      const decision = await this.ctx.requestApproval({
        title: '允许本次操作？',
        planSummary: this.redact(title),
        proposedActions: [toolCall.kind, ...paths, input].filter((s): s is string => !!s).map(s => this.redact(s)),
      }, combined);
      if (combined.aborted) return cancelled;
      if (decision !== 'approved') return select(reject);
      const status = this.tools.get(toolCall.toolCallId)?.status;
      if (toolCall.kind === 'edit' && status !== 'completed' && status !== 'failed') {
        for (const path of paths) this.writes.set(this.writeKey(path), toolCall.toolCallId);
      }
      return select(allow);
    });
    this.permissionQueue = pending.then(() => {}, () => {});
    return pending;
  }

  async write(request: WriteTextFileRequest, signal: AbortSignal) {
    if (!this.automatic && !this.writes.delete(this.writeKey(request.path))) {
      throw new Error('本次写入未经审批');
    }
    await writeAcpFile(this.cwd, request, AbortSignal.any([this.signal, signal]), this.fileOptions);
    return {};
  }
}
