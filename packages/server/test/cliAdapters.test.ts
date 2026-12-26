import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defaultAutonomousAgentConfig } from '@z/shared';
import type { AdapterRunContext } from '../src/adapters/agentAdapter.js';
import { ClaudeCodeAdapter } from '../src/adapters/claudeCodeAdapter.js';
import { CodexCliAdapter } from '../src/adapters/codexCliAdapter.js';
import { parseWindowsProxy, resolveCli, withWindowsProxy } from '../src/utils/cliProcess.js';
import * as wsl from '../src/utils/wsl.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(process.cwd(), '.test-cli-')); });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const registry = (server: string, enabled = 1) =>
  `    ProxyEnable    REG_DWORD    0x${enabled}\r\n    ProxyServer    REG_SZ    ${server}\r\n`;

it('parses enabled single and per-scheme proxy entries and tolerates missing or disabled settings', () => {
  expect(parseWindowsProxy(registry('localhost:7897'))).toEqual({
    HTTP_PROXY: 'http://localhost:7897', HTTPS_PROXY: 'http://localhost:7897',
  });
  expect(parseWindowsProxy(registry('http=a:8080; https=https://b:8081; socks=c:8082'))).toEqual({
    HTTP_PROXY: 'http://a:8080', HTTPS_PROXY: 'https://b:8081',
  });
  expect(parseWindowsProxy(registry('example.com:8000', 0))).toEqual({});
  expect(parseWindowsProxy('')).toEqual({});
  expect(parseWindowsProxy(registry('socks=localhost:9876'))).toEqual({});
});

it('leaves explicit proxies alone regardless of case and survives a failed registry query', () => {
  const read = vi.fn(() => { throw new Error('unavailable'); });
  const env = { hTTp_PrOxY: 'http://chosen:8888' };
  expect(withWindowsProxy(env, read)).toEqual(env);
  expect(read).not.toHaveBeenCalled();
  expect(withWindowsProxy({}, read)).toEqual({});
});

it('resolves npm shims to real native/JS paths without interpreting shim contents', () => {
  const script = join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const binary = join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  for (const file of [script, binary]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  writeFileSync(join(root, 'claude.cmd'), 'not executable');
  writeFileSync(join(root, 'codex.ps1'), 'not executable');
  expect(resolveCli('claude', { PATH: root })).toEqual({ file: binary, args: [] });
  expect(resolveCli('codex', { PATH: root })).toEqual({ file: process.execPath, args: [script] });
});

it.runIf(process.platform === 'win32')('resolves custom npm PATH shims consistently with discovery and keeps explicit overrides', () => {
  const script = join(root, 'store', 'entry.mjs');
  const shim = join(root, 'codex.cmd');
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, '');
  writeFileSync(shim, '@node "%~dp0\\store\\entry.mjs" %*');
  const target = { file: process.execPath, args: [script] };
  expect(resolveCli('codex', { PATH: root })).toEqual(target);
  expect(resolveCli('codex', { PATH: '', Z_CODEX_PATH: shim })).toEqual(target);
  expect(resolveCli('codex', { PATH: '', BACKYARD_CODEX_PATH: shim })).toEqual(target);
  expect(resolveCli('codex', { PATH: '', Z_CODEX_PATH: shim, BACKYARD_CODEX_PATH: 'missing.js' })).toEqual(target);
  expect(resolveCli('codex', { PATH: root }, process.execPath)).toEqual({ file: process.execPath, args: [] });
});

function context(): AdapterRunContext {
  const now = new Date().toISOString();
  return {
    agent: {
      id: 'agent', displayName: 'Test', handle: 'test', avatar: '🤖', bio: '', category: 'work',
      adapterType: 'claude_code', workspacePath: root, permissionMode: 'safe_approval',
      worktreeEnabled: false, worktreePath: null, worktreeBranch: null, worktreeBaseRef: null,
      systemPrompt: '系统要求', rolloverSummary: '已完成第一步', segmentIndex: 2, sessionRef: null,
      runtimeStatus: 'running', lifecycleStatus: 'active', cronEnabled: false, cronCatchUpEnabled: true,
      cronPrompt: null, cronExpr: null, lastScheduledSlot: null,
      adapterConfig: {}, skillIds: [], autonomous: defaultAutonomousAgentConfig(), createdAt: now, updatedAt: now,
    },
    run: {
      id: 'run', agentId: 'agent', triggerType: 'progress_report', status: 'running', postId: null,
      triggerCommentId: null, promptText: '', logTail: '', currentStep: '', errorMessage: null,
      permissionOverride: null, startedAt: now, finishedAt: null, createdAt: now,
    },
    prompt: '审阅 & echo unsafe > injected.txt\n"$(whoami)"',
    skills: [{ id: 's', name: '审阅', slug: 'review', content: '先检查边界条件' }],
    attachments: [{
      id: 'upload', ownerType: 'post', ownerId: 'p', originalName: '图片.png', storedRelPath: 'image.png',
      localSourcePath: join(root, 'example image.png'), mimeType: 'image/png', isImage: true,
      sizeBytes: 42, url: '/api/uploads/upload', createdAt: now,
    }],
    permissionMode: 'safe_approval', turns: [], signal: new AbortController().signal,
    onLog: vi.fn(), onStep: vi.fn(), onSessionRef: vi.fn(),
    mcp: { url: 'http://127.0.0.1:4310/mcp', token: 'scoped-secret' },
  };
}

// The child observes real argv, cwd, stdin, and the on-disk MCP config while it exists.
function fixture(code: string): string {
  const path = join(root, 'mock cli.cjs');
  writeFileSync(path, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const option = key => args[args.indexOf(key) + 1];
    const config = args.includes('--mcp-config') ? option('--mcp-config') : null;
    const stdin = fs.readFileSync(0, 'utf8');
    const emit = x => console.log(JSON.stringify(x));
    fs.writeFileSync(require('node:path').join(__dirname, 'capture.json'), JSON.stringify({ args, stdin, config,
      mcp: config && JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers.z,
      proxy: process.env.HTTPS_PROXY, token: process.env.Z_MCP_TOKEN }));
    ${code}
  `);
  return path;
}
function capture() {
  return JSON.parse(readFileSync(join(root, 'capture.json'), 'utf8'));
}

it.each(['codex', 'claude'] as const)('launches %s in WSL with Linux paths, no loopback MCP and clean logs', async name => {
  const ctx = context();
  ctx.agent.adapterType = name === 'codex' ? 'codex_cli' : 'claude_code';
  ctx.agent.adapterConfig = { wslDistro: 'Ubuntu-24.04' };
  ctx.agent.workspacePath = name === 'codex' ? 'E:\\花园\\repo with spaces' : '/home/me/garden';
  ctx.attachments[0]!.localSourcePath = 'D:\\uploaded\\image 1.png';
  ctx.documents = [{ name: '表格.docx', text: '课程设计\t中文段落\n下一行' }];
  const executable = fixture(String.raw`
    console.error('wsl: localhost proxies are not supported in NAT mode.');
    console.error('real diagnostic');
    emit({ type: 'result', result: 'ok' });
    emit({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } });
  `);
  const launch = wsl.wslSpawnArgs;
  vi.spyOn(wsl, 'resolveWslCommand').mockImplementation(async (_distro, bin, args) => ['/opt/bin/' + bin, args]);
  vi.spyOn(wsl, 'wslSpawnArgs').mockImplementation((...args) => ({
    file: process.execPath, args: [executable, ...launch(...args).args],
  }));
  const Adapter = name === 'codex' ? CodexCliAdapter : ClaudeCodeAdapter;
  const logs: string[] = [];
  const result = await new Adapter({ executable, tempDir: root }).run({ ...ctx, onLog: s => logs.push(s) });
  expect(result.replyText).toBe('ok');
  const { args, stdin, token } = capture();
  const cwd = name === 'codex' ? '/mnt/e/花园/repo with spaces' : '/home/me/garden';
  expect(args.slice(0, 6)).toEqual(['-d', 'Ubuntu-24.04', '--cd', cwd, '--exec', '/opt/bin/' + name]);
  if (name === 'codex') {
    expect(args[args.indexOf('-C') + 1]).toBe(cwd);
    expect(args[args.indexOf('-i') + 1]).toBe('/mnt/d/uploaded/image 1.png');
  }
  expect(stdin).toContain('/mnt/d/uploaded/image 1.png');
  expect(stdin).toContain(JSON.stringify(ctx.documents[0]));
  expect(stdin.endsWith(ctx.prompt)).toBe(true);
  expect(args.join(' ')).not.toContain('中文段落');
  expect(logs.join('')).not.toContain('中文段落');
  expect(token).toBeUndefined();
  expect(args.join(' ')).not.toMatch(/mcp|127\.0\.0\.1|unsafe/);
  expect(logs.join('')).toContain('real diagnostic');
  expect(logs.join('')).not.toContain('wsl:');
});

it.each([
  ['safe_approval', 'read-only'],
  ['trust_workspace', 'workspace-write'],
  ['full_access', 'danger-full-access'],
] as const)('sets the Codex exec sandbox before resume for %s', async (permissionMode, sandbox) => {
  const ctx = context();
  ctx.agent.adapterType = 'codex_cli';
  ctx.agent.sessionRef = 'existing-thread';
  await new CodexCliAdapter({ executable: fixture('') }).run({ ...ctx, permissionMode });
  const args: string[] = capture().args;
  expect(args.slice(args.indexOf('-s'), args.indexOf('resume') + 2)).toEqual([
    '-s', sandbox, '-C', root, 'resume', 'existing-thread',
  ]);
  expect(args.filter(arg => arg === '-s')).toHaveLength(1);
});

it.each([
  ['safe_approval', 'plan'],
  ['trust_workspace', 'acceptEdits'],
  ['full_access', 'bypassPermissions'],
] as const)('sets Claude tools for %s with and without MCP', async (permissionMode, mode) => {
  const ctx = context();
  const cli = new ClaudeCodeAdapter({ executable: fixture(''), tempDir: root });
  for (const mcp of [ctx.mcp, undefined]) {
    await cli.run({ ...ctx, permissionMode, mcp });
    const { args, config } = capture() as { args: string[]; config: string | null };
    expect(args[args.indexOf('--permission-mode') + 1]).toBe(mode);
    if (mode === 'plan') {
      expect(args[args.indexOf('--tools') + 1]).toBe('Read,Glob,Grep,WebSearch,WebFetch,ExitPlanMode');
    } else expect(args).not.toContain('--tools');
    const allowed = mode === 'acceptEdits' ? ['Bash,PowerShell,Read,Edit,Write,Glob,Grep,WebSearch,WebFetch'] : [];
    if (mcp && mode !== 'bypassPermissions') {
      allowed.push('mcp__z__post_feed_update', 'mcp__z__attach_evidence', 'mcp__z__request_human_approval');
    }
    expect(args.filter(arg => arg === '--allowedTools')).toHaveLength(allowed.length ? 1 : 0);
    if (allowed.length) {
      const start = args.indexOf('--allowedTools') + 1;
      expect(args.slice(start, start + allowed.length)).toEqual(allowed);
    }
    expect(args.includes('--strict-mcp-config')).toBe(Boolean(mcp) && mode !== 'bypassPermissions');
    expect(args.includes('--mcp-config')).toBe(Boolean(mcp));
    expect(Boolean(config)).toBe(Boolean(mcp));
    if (config) expect(existsSync(config)).toBe(false);
  }
});

it.each([null, 'existing-thread'])('passes Codex model overrides to exec with session %s', async sessionRef => {
  const ctx = context();
  ctx.agent.adapterConfig = { model: 'custom/"model"', reasoningEffort: 'ultra', serviceTier: 'fast' };
  ctx.agent.sessionRef = sessionRef;
  const executable = fixture("emit({ type: 'turn.completed' });");
  await new CodexCliAdapter({ executable }).run(ctx);
  const args: string[] = capture().args;
  expect(args.slice(0, 7)).toEqual(['exec', '-c', 'model="custom/\\"model\\""',
    '-c', 'model_reasoning_effort="ultra"', '-c', 'service_tier="fast"']);
  if (sessionRef) expect(args.indexOf('resume')).toBeGreaterThan(6);
});

it.each([
  "console.error('thread already has an active writer'); process.exitCode = 1;",
  "emit({ type: 'turn.failed', error: { message: 'thread already has an active writer' } });",
  "emit({ type: 'error', message: 'thread already has an active writer' }); process.exitCode = 1;",
])('explains a locked Codex session and preserves its diagnostic', async code => {
  const ctx = context();
  ctx.agent.sessionRef = 'locked-thread';
  await expect(new CodexCliAdapter({ executable: fixture(code) }).run(ctx)).rejects.toThrow(
    '该 Codex 会话正被 Codex 桌面端或其他终端占用，请先关闭原窗口，或在设置里点「压缩总结并开启新对话段」。原始信息：thread already has an active writer',
  );
});

it('passes the selected Claude model and only supported reasoning efforts', async () => {
  const ctx = context();
  const cli = new ClaudeCodeAdapter({ executable: fixture("emit({ type: 'result', result: 'ok' });"), tempDir: root });
  ctx.agent.adapterConfig = { model: 'sonnet', reasoningEffort: 'xhigh' };
  await cli.run(ctx);
  const args: string[] = capture().args;
  expect(args[args.indexOf('--model') + 1]).toBe('sonnet');
  expect(args[args.indexOf('--effort') + 1]).toBe('xhigh');
  ctx.agent.adapterConfig.reasoningEffort = 'ultra';
  await cli.run(ctx);
  expect(capture().args).not.toContain('--effort');
});

it('starts Claude in plan mode, streams tools, cleans the config and resumes with the one-run override', async () => {
  const executable = fixture(`
    const session_id = option(args.includes('--resume') ? '--resume' : '--session-id');
    emit({ type: 'system', subtype: 'init', session_id });
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } });
    emit({ type: 'assistant', message: { content: [{ type: 'text', text: '答复' }] } });
    process.stdout.write(JSON.stringify({ type: 'result', result: '答复', session_id }));
  `);
  const cli = new ClaudeCodeAdapter({ executable, tempDir: root });
  const ctx = context();
  const result = await cli.run(ctx);
  const { args, stdin, config, mcp, token } = capture();
  expect(args).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'plan']));
  expect(args[args.indexOf('--session-id') + 1]).toBe(result.sessionRef);
  expect(result.sessionRef).toMatch(/^[a-f0-9-]{36}$/);
  expect(ctx.onSessionRef).toHaveBeenCalledWith(result.sessionRef);
  expect(ctx.onStep).toHaveBeenCalledWith('Read');
  expect(ctx.onLog).toHaveBeenCalled();
  expect(result.replyText).toBe('答复');
  expect(args.join(' ')).not.toContain('unsafe');
  expect(stdin).toContain(ctx.prompt);
  expect(stdin).toContain('系统要求');
  expect(stdin).toContain('已完成第一步');
  expect(stdin).toMatch(/已完成第一步[\s\S]*先检查边界条件[\s\S]*本次仅允许只读分析/);
  expect(stdin).toContain(ctx.attachments[0]!.localSourcePath);
  expect(args).toContain('mcp__z__request_human_approval');
  expect(mcp).toEqual({ type: 'http', url: ctx.mcp!.url, headers: { Authorization: 'Bearer ${Z_MCP_TOKEN}' } });
  expect(token).toBe('scoped-secret');
  expect(JSON.stringify(mcp)).not.toContain(token);
  expect(existsSync(config)).toBe(false);
  ctx.agent.sessionRef = result.sessionRef!;
  await cli.run({ ...ctx, permissionMode: 'trust_workspace' });
  expect(capture().args).toEqual(expect.arrayContaining(['--resume', result.sessionRef, '--permission-mode', 'acceptEdits']));
  expect(capture().args).not.toContain('--dangerously-skip-permissions');
  expect(capture().args).not.toContain('--session-id');
  expect(existsSync(capture().config)).toBe(false);
});

it('starts and resumes Codex without inheriting the desktop runtime registration', async () => {
  const executable = fixture(`
    if (Object.keys(process.env).some(key => key.toUpperCase() === 'CODEX_WINDOWS_REGISTERED_CORE'))
      throw new Error('app runtime provisioning service is unavailable');
    if (process.env.CODEX_HOME !== 'custom-home' || process.env.CODEX_PERMISSION_PROFILE !== 'existing')
      throw new Error('unexpected change to the Codex environment');
    emit({ type: 'thread.started', thread_id: 'reusable' });
    emit({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } });
  `);
  const env = { ...process.env, CODEX_WINDOWS_REGISTERED_CORE: 'desktop', Codex_Windows_Registered_Core: 'mixed',
    CODEX_HOME: 'custom-home', CODEX_PERMISSION_PROFILE: 'existing' };
  const cli = new CodexCliAdapter({ executable, env });
  const ctx = context();
  ctx.agent.adapterType = 'codex_cli';
  const first = await cli.run(ctx);
  expect(capture().args).toEqual(expect.arrayContaining(['-s', 'read-only', '-C', root]));
  ctx.agent.sessionRef = first.sessionRef!;
  expect((await cli.run({ ...ctx, permissionMode: 'trust_workspace' })).replyText).toBe('ok');
  expect(capture().args).toEqual(expect.arrayContaining(['-s', 'workspace-write', '-C', root, 'resume', 'reusable']));
  expect(env.CODEX_WINDOWS_REGISTERED_CORE).toBe('desktop');
  expect(env.Codex_Windows_Registered_Core).toBe('mixed');
});

it('uses the Codex 0.172 parent options on resume, streams JSONL and sends images, MCP and proxy configuration', async () => {
  const executable = fixture(`
    emit({ type: 'thread.started', thread_id: 'thread-123' });
    emit({ type: 'item.started', item: { type: 'command_execution', command: 'git diff' } });
    emit({ type: 'item.completed', item: { type: 'agent_message', text: 'first' } });
    emit({ type: 'item.completed', item: { type: 'agent_message', text: 'final' } });
    emit({ type: 'turn.completed', usage: {} });
  `);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^https?_proxy$/i.test(key)));
  const cli = new CodexCliAdapter({ executable, env, readProxy: () => registry('127.0.0.1:1234') });
  const ctx = context();
  ctx.agent.adapterType = 'codex_cli';
  const result = await cli.run(ctx);
  expect(result).toMatchObject({ replyText: 'final', sessionRef: 'thread-123' });
  expect(ctx.onSessionRef).toHaveBeenCalledWith('thread-123');
  expect(ctx.onStep).toHaveBeenCalledWith(expect.stringContaining('git diff'));
  expect(ctx.onLog).toHaveBeenCalled();
  const { args, stdin, proxy, token } = capture();
  expect(args[0]).toBe('exec');
  expect(args).toEqual(expect.arrayContaining(['--json', '--skip-git-repo-check', '-C', root, '-s', 'read-only']));
  expect(args.at(-1)).toBe('-');
  expect(args[args.indexOf('-i') + 1]).toBe(ctx.attachments[0]!.localSourcePath);
  expect(args.join(' ')).not.toMatch(/unsafe|scoped-secret/);
  expect(args).toContain('mcp_servers.z.url="http://127.0.0.1:4310/mcp"');
  expect(args).toContain('mcp_servers.z.bearer_token_env_var="Z_MCP_TOKEN"');
  expect(token).toBe('scoped-secret');
  expect(proxy).toBe('http://127.0.0.1:1234');
  expect(stdin).toContain('先检查边界条件');
  expect(stdin).toContain(ctx.prompt);
  expect(stdin).toContain(ctx.attachments[0]!.localSourcePath);
  ctx.agent.sessionRef = result.sessionRef!;
  await cli.run({ ...ctx, permissionMode: 'trust_workspace' });
  const resumed = capture().args;
  expect(resumed.slice(0, resumed.indexOf('resume'))).toEqual(expect.arrayContaining(['-s', 'workspace-write', '-C', root]));
  expect(resumed.slice(resumed.indexOf('resume'), resumed.indexOf('resume') + 2)).toEqual(['resume', 'thread-123']);
  expect(resumed.at(-1)).toBe('-');
});

it('fails on provider errors even with exit code zero and removes the temporary bearer file', async () => {
  const executable = fixture("emit({ type: 'result', is_error: true, result: 'provider failed' });");
  await expect(new ClaudeCodeAdapter({ executable, tempDir: root }).run(context())).rejects.toThrow('provider failed');
  expect(existsSync(capture().config)).toBe(false);
});

it('treats Claude ExitPlanMode as a pending change plan, even without an assistant text block', async () => {
  const executable = fixture(`
    emit({ type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'ExitPlanMode', input: { plan: 'change readme' } },
    ] } });
  `);
  const result = await new ClaudeCodeAdapter({ executable, tempDir: root }).run(context());
  expect(result.needsApproval?.planSummary).toBe('change readme');
  expect(result.replyText).toContain('change readme');
});

it('does not allow an imported Codex session ID to inject options', async () => {
  const ctx = context();
  ctx.agent.sessionRef = '--dangerously-bypass-approvals-and-sandbox';
  const executable = fixture("emit({ type: 'turn.completed' });");
  await expect(new CodexCliAdapter({ executable }).run(ctx)).rejects.toThrow('会话');
  expect(existsSync(join(root, 'capture.json'))).toBe(false);
});

it('redacts scoped credentials in diagnostics and preserves command output in streamed logs', async () => {
  const executable = fixture(`
    console.error('secret in stderr: ' + process.env.Z_MCP_TOKEN);
    emit({ type: 'item.completed', item: { type: 'command_execution', command: 'git status',
      aggregated_output: 'tree clean ' + process.env.Z_MCP_TOKEN } });
    emit({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } });
  `);
  const logs: string[] = [];
  await new CodexCliAdapter({ executable }).run({ ...context(), onLog: line => logs.push(line) });
  expect(logs.join('')).toContain('tree clean');
  expect(logs.join('')).toContain('secret in stderr');
  expect(logs.join('')).not.toContain('scoped-secret');
});

it('aborts a real CLI process and its grandchild, then cleans up the temporary config', async () => {
  const executable = fixture(`
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {stdio:'ignore'});
    fs.writeFileSync('pids', JSON.stringify([process.pid, child.pid]));
    setTimeout(() => {}, 15000);
  `);
  const controller = new AbortController();
  const pending = new ClaudeCodeAdapter({ executable, tempDir: root }).run({ ...context(), signal: controller.signal });
  const file = join(root, 'pids');
  try {
    await vi.waitFor(() => expect(existsSync(file)).toBe(true), { timeout: 4000 });
  } finally {
    controller.abort();
  }
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  for (const pid of JSON.parse(readFileSync(file, 'utf8'))) {
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2000 });
  }
  expect(existsSync(capture().config)).toBe(false);
}, 10000);
