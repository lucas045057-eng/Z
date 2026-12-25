import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { resolveWslCommand, stripWslNotice, wslSpawnArgs } from './wsl.js';

type Cli = 'claude' | 'codex';
export interface CliOptions {
  executable?: string;
  env?: NodeJS.ProcessEnv;
  tempDir?: string;
  readProxy?: () => string;
}

const isFile = (file: string) => statSync(file, { throwIfNoEntry: false })?.isFile();
const asCommand = (file: string) => /\.[cm]?js$/i.test(file)
  ? { file: process.execPath, args: [file] } : { file, args: [] as string[] };

// Recognize the literal target receiving %* or $args. Never evaluate shim code,
// interpolate arguments, or mistake a node.exe existence probe for the target.
function shimCommand(file: string) {
  const script = readFileSync(file, 'utf8');
  const entry = /"(?:%~dp0|%dp0%|\$basedir|\$PSScriptRoot)[\\/]?([^"%$\r\n]+)"[ \t]+(?:%\*|\$args)[ \t]*$/gim;
  for (const match of script.matchAll(entry)) {
    const target = join(dirname(file), match[1]!);
    if (!isFile(target)) continue;
    if (/\.(?:[cm]?js|exe|com)$/i.test(target)) return asCommand(target);
    // Some npm packages install extensionless Node scripts under bin/.
    if (!extname(target)) return { file: process.execPath, args: [target] };
  }
}

export function resolveCommand(command: string, env: NodeJS.ProcessEnv = process.env): { file: string; args: string[] } {
  const windows = process.platform === 'win32';
  const explicit = isAbsolute(command) || basename(command) !== command;
  const name = basename(command);
  const dirs = explicit ? [dirname(resolve(command))] : (env.PATH ?? env.Path ?? env.path ?? '').split(delimiter);
  const candidates = windows && !/\.(?:exe|com|cmd|ps1|[cm]?js)$/i.test(name)
    ? ['.exe', '.com', '.cmd', '.ps1'].map(ext => name + ext) : [name];
  const npx = windows && /^npx(?:\.cmd|\.ps1)?$/i.test(name);
  const npxEntry = (dir: string) => join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
  for (const path of dirs) {
    const directory = path.replace(/^"(.*)"$/, '$1');
    if (!directory) continue;
    const dir = resolve(directory);
    for (const candidate of candidates) {
      const file = join(dir, candidate);
      if (!isFile(file)) continue;
      if (/\.(?:cmd|ps1)$/i.test(file)) {
        // Node's own npx launcher uses variables and a prefix probe, unlike npm bin shims.
        if (npx && isFile(npxEntry(dir))) return asCommand(npxEntry(dir));
        const target = shimCommand(file);
        if (target) return target;
      } else {
        return asCommand(file);
      }
    }
  }
  if (npx && !explicit) {
    const entry = npxEntry(dirname(process.execPath));
    if (isFile(entry)) return asCommand(entry);
  }
  throw new Error('找不到可直接启动的命令 ' + command + '，请检查安装及 PATH');
}

export function resolveCli(name: Cli, env: NodeJS.ProcessEnv = process.env, override?: string) {
  const key = name.toUpperCase() + '_PATH';
  const requested = override ?? env['Z_' + key] ?? env['BACKYARD_' + key];
  if (requested && !/\.(cmd|bat|ps1)$/i.test(requested)) {
    if (process.platform === 'win32' && !/\.(exe|[cm]?js)$/i.test(requested)) {
      throw new Error('CLI 必须指向可执行文件或 JavaScript 入口');
    }
    const file = resolve(requested);
    if (!isFile(file)) throw new Error('找不到 ' + name + ' CLI，请检查指定的文件路径');
    return asCommand(file);
  }
  const searchPath = env.PATH ?? env.Path ?? env.path ?? '';
  const dirs = requested ? [dirname(resolve(requested))] : searchPath.split(delimiter);
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    const modules = basename(dir) === '.bin' ? dirname(dir) : join(dir, 'node_modules');
    const pkg = join(modules, name === 'claude' ? '@anthropic-ai/claude-code' : '@openai/codex');
    const candidates = [
      join(dir, name + (process.platform === 'win32' ? '.exe' : '')),
      join(pkg, 'bin', name + '.exe'), join(pkg, 'bin', name + '.js'),
      join(pkg, name + '.js'), join(pkg, 'cli.js'),
    ];
    for (const file of candidates) {
      if (isFile(file)) return asCommand(file);
    }
  }
  if (process.platform === 'win32' && !requested?.toLowerCase().endsWith('.bat')) {
    return resolveCommand(requested || name, env);
  }
  throw new Error('找不到 ' + name + ' CLI，请检查安装及 PATH');
}

function proxyUrl(raw: string): string | undefined {
  const url = raw.includes('://') ? raw : 'http://' + raw;
  return /^https?:\/\//i.test(url) && URL.canParse(url) ? url : undefined;
}

export function parseWindowsProxy(text: string): NodeJS.ProcessEnv {
  if (!/^\s*ProxyEnable\s+REG_DWORD\s+(?:0x)?0*1\s*$/im.test(text)) return {};
  const value = text.match(/^\s*ProxyServer\s+REG_SZ\s+(.+)$/im)?.[1]?.trim();
  if (!value) return {};
  if (!value.includes('=')) {
    const url = proxyUrl(value);
    return url ? { HTTP_PROXY: url, HTTPS_PROXY: url } : {};
  }
  const proxies: NodeJS.ProcessEnv = {};
  for (const item of value.split(';')) {
    const pair = item.trim().match(/^(https?)\s*=\s*(.+)$/i);
    if (!pair) continue;
    const url = proxyUrl(pair[2]!);
    if (url) proxies[pair[1]!.toUpperCase() + '_PROXY'] = url;
  }
  return proxies;
}

const systemExe = (name: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name + '.exe');
function readProxyRegistry(): string {
  return execFileSync(systemExe('reg'), [
    'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
  ], { encoding: 'utf8', timeout: 1000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
}

export function withWindowsProxy(env: NodeJS.ProcessEnv, read?: () => string): NodeJS.ProcessEnv {
  if ((!read && process.platform !== 'win32') ||
    Object.keys(env).some(key => /^https?_proxy$/i.test(key) && env[key])) return env;
  try {
    return { ...env, ...parseWindowsProxy((read ?? readProxyRegistry)()) };
  } catch {
    return env;
  }
}

export function nativeCliEnvironment(bin: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (bin !== 'codex') return base;
  // The desktop app's registered core belongs to its own process. A standalone
  // Codex CLI needs to provision its own sandbox, including when resuming a thread.
  return Object.fromEntries(Object.entries(base).filter(([key]) => key.toUpperCase() !== 'CODEX_WINDOWS_REGISTERED_CORE'));
}

export function cliEnvironment(base: NodeJS.ProcessEnv = process.env, token?: string, readProxy?: () => string): NodeJS.ProcessEnv {
  const env = { ...withWindowsProxy(base, readProxy) };
  for (const key of Object.keys(env)) {
    if (/^(Z|BACKYARD)_MCP_TOKEN$/i.test(key)) delete env[key];
  }
  if (token) env.Z_MCP_TOKEN = token;
  // Keep local MCP requests off outbound proxies, even when both casings exist.
  const keys = Object.keys(env).filter(k => k.toLowerCase() === 'no_proxy');
  for (const key of keys.length ? keys : ['NO_PROXY']) {
    env[key] = [env[key], 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(',');
  }
  return env;
}

export async function killTree(child: { readonly pid?: number; kill(): void }): Promise<void> {
  if (!child.pid || child.pid <= 0) return;
  if (process.platform === 'win32') {
    // Killing the shim first orphans its native CLI. Let taskkill enumerate the live tree first.
    await new Promise<void>(done => execFile(systemExe('taskkill'), ['/PID', String(child.pid), '/T', '/F'],
      { timeout: 5000, windowsHide: true }, () => done()));
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
  child.kill();
}

// taskkill /T cannot enumerate an exited launcher. Query only its direct children,
// then pin each candidate's handle and check its creation time before using its PID.
// The script is constant. No command, CLI argument or user path is evaluated here.
const orphanCleanup = `
  $ErrorActionPreference = 'Stop'
  $parentId = [uint32]$env:Z_PARENT_PID
  $taskkill = [IO.Path]::Combine([Environment]::SystemDirectory, 'taskkill.exe')
  $children = Get-CimInstance Win32_Process -Filter ('ParentProcessId=' + $parentId) -Property ProcessId,CreationDate -OperationTimeoutSec 3
  foreach ($row in $children) {
    $created = ([DateTimeOffset]$row.CreationDate).ToUnixTimeMilliseconds()
    if ($created -lt [long]$env:Z_STARTED_MS -or $created -gt [long]$env:Z_EXITED_MS) { continue }
    $target = Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
    if (!$target) { continue }
    try {
      [void]$target.Handle
      if (Get-Process -Id $parentId -ErrorAction SilentlyContinue) { break }
      if ([Math]::Abs($target.StartTime.ToUniversalTime().Ticks - $row.CreationDate.ToUniversalTime().Ticks) -ge 10) { continue }
      if (!$target.HasExited) { & $taskkill /PID $target.Id /T /F }
    } catch { continue } finally { $target.Dispose() }
  }
`;

export async function killOrphans(child: ChildProcess, startedAt = Math.floor(performance.timeOrigin)): Promise<void> {
  if (!child.pid || (child.exitCode === null && child.signalCode === null)) return;
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    return;
  }
  const env = {
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    PATHEXT: '.EXE',
    Z_PARENT_PID: String(child.pid),
    Z_STARTED_MS: String(startedAt),
    Z_EXITED_MS: String(Date.now()),
  };
  await new Promise<void>(done => execFile(systemExe('WindowsPowerShell/v1.0/powershell'),
    ['-NoProfile', '-NonInteractive', '-Command', orphanCleanup],
    { env, timeout: 5000, windowsHide: true, shell: false }, () => done()));
}

interface Invocation {
  args: string[];
  cwd: string;
  wslDistro?: string;
  stdin: string;
  signal: AbortSignal;
  token?: string;
  onLine: (line: string) => void;
  onLog: (chunk: string) => void;
}

export async function runCli(name: Cli, options: CliOptions, call: Invocation): Promise<void> {
  const { signal, token, wslDistro } = call;
  signal.throwIfAborted();
  const base = options.env ?? process.env;
  const command = wslDistro
    ? wslSpawnArgs(wslDistro, call.cwd, ...await resolveWslCommand(wslDistro, name, call.args))
    : resolveCli(name, base, options.executable);
  signal.throwIfAborted();
  const env = cliEnvironment(wslDistro ? base : nativeCliEnvironment(name, base), token, options.readProxy);
  if (wslDistro) env.WSL_UTF8 = '1';
  const child = spawn(command.file, wslDistro ? command.args : [...command.args, ...call.args], {
    cwd: wslDistro ? undefined : call.cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
  });
  let stopping: Promise<void> | undefined;
  let failure: Error | undefined;
  let stderr = '';
  const stop = () => { stopping ??= killTree(child); };
  const fail = (error: Error) => { failure ??= error; stop(); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const closed = new Promise<number | null>(done => child.once('close', done));
    child.on('error', fail);
    child.stdin.on('error', fail);
    for (const stream of [child.stdout, child.stderr]) {
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      lines.on('error', fail);
      lines.on('line', (line: string) => {
        if (stopping) return;
        if (wslDistro && !stripWslNotice(line)) return;
        const safe = token ? line.replaceAll(token, '[redacted]') : line;
        try {
          if (stream === child.stdout) {
            call.onLine(safe);
          } else {
            stderr = (stderr + safe + '\n').slice(-2048);
            call.onLog(safe + '\n');
          }
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      });
    }
    child.stdin.end(call.stdin);
    const code = await closed;
    await stopping;
    signal.throwIfAborted();
    if (failure) throw failure;
    if (code !== 0) throw new Error(stderr.trim() || name + ' CLI 异常退出 (' + code + ')');
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
