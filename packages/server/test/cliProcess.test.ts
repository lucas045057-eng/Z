import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cliEnvironment, killOrphans, resolveCommand } from '../src/utils/cliProcess.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(process.cwd(), '.test-commands-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function file(path: string, contents = '') {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, { mode: 0o755 });
  return target;
}

it('releases inherited pipes when a launcher crashes before its child exits', async () => {
  const startedAt = Date.now();
  const launcher = spawn(process.execPath, ['-e', `
    const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'],
      { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, detached: process.platform === 'win32' });
    process.stdout.write(String(helper.pid), () => process.exit(3));
  `], { detached: process.platform !== 'win32', windowsHide: true, shell: false });
  let closed = false;
  launcher.once('close', () => { closed = true; });
  let pid = 0;
  try {
    const [[data], [code]] = await Promise.all([once(launcher.stdout, 'data'), once(launcher, 'exit')]);
    pid = Number(data);
    expect(code).toBe(3);
    expect(pid).toBeGreaterThan(0);
    expect(closed).toBe(false);
    if (process.platform === 'win32') {
      // A child predating a later owner of the same parent PID must be left alone.
      await killOrphans(launcher, Date.now() + 1000);
    }
    expect(process.kill(pid, 0)).toBe(true);
    await killOrphans(launcher, startedAt);
    if (process.platform === 'win32') expect(() => process.kill(pid, 0)).toThrow();
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2000 });
  } finally {
    if (!closed && pid > 0) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* Already gone. */ }
    }
    launcher.kill();
  }
}, 14000);

it('runs explicit JS entry points with Node, preserving spaces and shell metacharacters as literal argv', () => {
  for (const ext of ['js', 'mjs', 'cjs']) {
    const entry = file('my cli/entry.' + ext, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
    const { file: exe, args } = resolveCommand(entry);
    const argv = ['hello world', '$(whoami) & echo bad', '"one"'];
    expect(exe).toBe(process.execPath);
    expect(JSON.parse(execFileSync(exe, [...args, ...argv], { encoding: 'utf8', windowsHide: true }))).toEqual(argv);
  }
  expect(resolveCommand(process.execPath)).toEqual({ file: process.execPath, args: [] });
});

it('resolves native PATH commands directly, without a shell fallback for unknown names', () => {
  const binary = file(process.platform === 'win32' ? 'agent.exe' : 'agent');
  expect(resolveCommand('agent', { PATH: root })).toEqual({ file: binary, args: [] });
  expect(resolveCommand('agent', { PATH: relative(process.cwd(), root) })).toEqual({ file: binary, args: [] });
  expect(() => resolveCommand('missing', { PATH: root })).toThrow();
});

it.runIf(process.platform === 'win32')('launches an extensionless npm Node entry with the current interpreter', () => {
  const script = file('node_modules/example/bin/agent', '#!/usr/bin/env node\nprocess.exit(0)');
  file('agent.cmd', 'node "%~dp0\\node_modules\\example\\bin\\agent" %*');
  expect(resolveCommand('agent', { PATH: root })).toEqual({ file: process.execPath, args: [script] });
});

it.runIf(process.platform === 'win32')('unwraps npm and pnpm shims and rejects arbitrary batch files', () => {
  const script = file('node_modules/example/agent.mjs');
  const cmd = file('agent.cmd', 'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n' +
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\example\\agent.mjs" %*\r\n');
  const ps1 = file('node_modules/.bin/agent.ps1', '& "$basedir/node$exe"  "$basedir/../example/agent.mjs" $args\n');
  for (const name of ['agent', 'agent.cmd', cmd, ps1]) {
    expect(resolveCommand(name, { Path: root })).toEqual({ file: process.execPath, args: [script] });
  }
  const binary = file('node_modules/example/native.exe');
  file('native.cmd', '@"%~dp0node_modules\\example\\native.exe" %*');
  expect(resolveCommand('native', { PATH: root })).toEqual({ file: binary, args: [] });
  const com = file('tool.com');
  expect(resolveCommand('tool', { PATH: root })).toEqual({ file: com, args: [] });
  const invalid = file('unknown.cmd', '@echo off\r\ncmd /c %*');
  expect(() => resolveCommand(invalid)).toThrow();
});

it.runIf(process.platform === 'win32')('chooses npx-cli.js beside the Windows npm launcher, skipping its prefix probe', () => {
  const npx = file('node_modules/npm/bin/npx-cli.js');
  file('node_modules/npm/bin/npm-prefix.js');
  const shim = file('npx.cmd', 'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"\r\n' +
    'SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"\r\n"%NODE_EXE%" "%NPX_CLI_JS%" %*');
  for (const name of ['npx', shim]) {
    expect(resolveCommand(name, { PATH: root })).toEqual({ file: process.execPath, args: [npx] });
  }
});

it('keeps the loopback MCP server off outbound proxies and strips stale credentials', () => {
  const base = { no_proxy: 'example.local', Z_MCP_TOKEN: 'old', BACKYARD_MCP_TOKEN: 'legacy' };
  const env = cliEnvironment(base, 'new', () => 'ProxyEnable REG_DWORD 0x1\nProxyServer REG_SZ 127.0.0.1:1234');
  expect(env).toMatchObject({
    Z_MCP_TOKEN: 'new', HTTPS_PROXY: 'http://127.0.0.1:1234', no_proxy: 'example.local,localhost,127.0.0.1,::1',
  });
  expect(cliEnvironment(base, undefined, () => '')).not.toHaveProperty('Z_MCP_TOKEN');
  expect(env).not.toHaveProperty('BACKYARD_MCP_TOKEN');
  expect(cliEnvironment({}, undefined, () => '').NO_PROXY).toBe('localhost,127.0.0.1,::1');
  expect(base).toEqual({ no_proxy: 'example.local', Z_MCP_TOKEN: 'old', BACKYARD_MCP_TOKEN: 'legacy' });
});
