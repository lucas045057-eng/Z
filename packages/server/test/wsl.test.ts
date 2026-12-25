import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import {
  fromWslPath, isPosixPath, isValidWslDistro, isWindowsDrivePath, listWslDistros,
  probeWslDistro, resolveWslCommand, runInWsl, stripWslNotice, toWslPath, wslSpawnArgs,
} from '../src/utils/wsl.js';

const exec = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile: exec }));
afterEach(() => {
  exec.mockReset();
  vi.restoreAllMocks();
});

function reply(stdout: string | Buffer, stderr = '', error: object | null = null) {
  const stdin = new PassThrough();
  exec.mockImplementationOnce((_file, _args, _options, callback) => {
    callback(error, stdout, stderr);
    return { stdin };
  });
  return stdin;
}

it('converts drive paths and leaves Linux paths alone without mapping the Linux home onto Windows', () => {
  expect(isWindowsDrivePath('e:')).toBe(true);
  expect(isWindowsDrivePath('E:project')).toBe(false);
  expect(isPosixPath('/home/garden')).toBe(true);
  expect(toWslPath('E:\\项目Z\\demo name')).toBe('/mnt/e/项目Z/demo name');
  expect(toWslPath('E:/foo/bar')).toBe('/mnt/e/foo/bar');
  expect(toWslPath('/home/garden')).toBe('/home/garden');
  expect(fromWslPath('/mnt/e/项目Z/demo name')).toBe('E:\\项目Z\\demo name');
  expect(fromWslPath('/mnt/X')).toBe('X:\\');
  expect(fromWslPath('/mnt/share/project')).toBeNull();
  expect(fromWslPath('/MNT/e/proj')).toBeNull();
  expect(fromWslPath('/home/agent/proj')).toBeNull();
});

it('rejects invalid distros and unsafe binary names, keeping paths, model IDs and prompts in individual argv slots', () => {
  for (const name of ['', ' ', '-d', 'a..b', 'a/b', 'a\\b', '\nabc', 'a\0b', 'x'.repeat(121)]) {
    expect(isValidWslDistro(name)).toBe(false);
    expect(() => wslSpawnArgs(name, 'E:', 'pi', [])).toThrow();
  }
  for (const bin of ['bad command', '', '-e', '../tool', 'foo;bar', '/x\0y', 'a\nb']) {
    expect(() => wslSpawnArgs('Ubuntu', 'E:', bin, [])).toThrow();
  }
  const args = ['--model', '$(echo bad) ; &', 'acp'];
  expect(wslSpawnArgs('Ubuntu-24.04', 'E:\\项目Z\\a b\\$x', '/home/user name/bin/agy', args)).toEqual({
    file: 'wsl.exe', args: ['-d', 'Ubuntu-24.04', '--cd', '/mnt/e/项目Z/a b/$x', '--exec', '/home/user name/bin/agy', ...args],
  });
  expect(wslSpawnArgs('Ubuntu', '/home/user', 'pi', []).args.at(-1)).toBe('pi');
  expect(() => wslSpawnArgs('Ubuntu', '/home/user', '/bin/bash', ['-lc', 'echo $HOME'])).toThrow();
});

it('decodes UTF-16LE, BOMs and NUL-padded output, excluding Docker, invalid names and duplicates', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  reply(Buffer.from('\uFEFFUbuntu-24.04\r\nDocker-Desktop\r\ndocker-desktop-data\r\nUbuntu-24.04\r\n开发\r\n-bad\r\n', 'utf16le'));
  expect(await listWslDistros()).toEqual(['Ubuntu-24.04', '开发']);
  expect(exec).toHaveBeenCalledWith('wsl.exe', ['-l', '-q'], expect.objectContaining({
    env: expect.objectContaining({ WSL_UTF8: '1' }), timeout: 5000, windowsHide: true,
  }), expect.any(Function));
  reply('\uFEFFD\0e\0b\0i\0a\0n\0\r\0\n\0');
  expect(await listWslDistros()).toEqual(['Debian']);
  reply('Ubuntu', '', { code: 1 });
  expect(await listWslDistros()).toEqual([]);
});

it('does not try to enumerate WSL on other platforms', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  expect(await listWslDistros()).toEqual([]);
  expect(exec).not.toHaveBeenCalled();
});

it('removes only known localhost proxy notices from WSL diagnostics', () => {
  const text = 'wsl: 检测到 localhost 代理配置，但未镜像到 WSL。\r\n' +
    'wsl: localhost proxies are not supported in NAT mode.\nError: failed\nwsl: bad distro';
  expect(stripWslNotice(text)).toBe('Error: failed\nwsl: bad distro');
  expect(stripWslNotice('provider: localhost proxy down')).toBe('provider: localhost proxy down');
  expect(stripWslNotice('wsl: localhost proxy connection failed')).toBe('wsl: localhost proxy connection failed');
});

it('sends the constant probe only on stdin and reuses absolute Linux executable paths', async () => {
  const stdin = reply('HOME|/home/me\nBIN|agy|/home/me/.local/bin/agy|v4.0\nBIN|codex|/usr/bin/codex|v5\n' +
    'AUTH_MARKER|codex|1\nAUTH_MARKER|pi|0\nbad output\n');
  expect(await probeWslDistro('Ubuntu-24.04')).toMatchObject({
    home: '/home/me', binaries: { agy: { path: '/home/me/.local/bin/agy', version: 'v4.0' } },
    auth: { codex: true, pi: false },
  });
  expect(await resolveWslCommand('Ubuntu-24.04', 'agy', ['acp'])).toEqual(['/home/me/.local/bin/agy', ['acp']]);
  expect(await resolveWslCommand('Ubuntu-24.04', 'pi', [])).toEqual(['pi', []]);
  expect(await resolveWslCommand('Ubuntu-24.04', '/opt/bin/cli', [])).toEqual(['/opt/bin/cli', []]);
  expect(exec).toHaveBeenCalledTimes(1);
  expect(exec.mock.calls[0]![1]).toEqual(['-d', 'Ubuntu-24.04', '--exec', 'sh', '-s']);
  expect(stdin.writableEnded).toBe(true);
  const script = stdin.read().toString();
  expect(script).toContain('--version');
  expect(script).not.toContain('\r');
  expect(script).not.toMatch(/gemini|antigravity|AUTH_MARKER\|agy/i);
  expect(exec.mock.calls[0]![2]).toMatchObject({ timeout: 10_000, windowsHide: true });
  const other = reply('HOME|/root\n');
  await probeWslDistro('Other');
  expect(exec.mock.calls[1]![1]).toEqual(['-d', 'Other', '--exec', 'sh', '-s']);
  expect(other.read().toString()).toBe(script);
});

it('reuses the probed Node interpreter for npm scripts when NVM is absent from noninteractive PATH', async () => {
  const bin = '/home/me/.nvm/versions/node/v24.1.0/bin';
  reply('BIN|pi|' + bin + '/pi|v1\nNODE|pi|' + bin + '/node\nBIN|agy|/opt/agy|v2\nNODE|agy|/tmp/node\n');
  await probeWslDistro('Nvm');
  const args = ['--mode', 'rpc', '--model', 'A & B'];
  const launch = await resolveWslCommand('Nvm', 'pi', args);
  expect(launch).toEqual([bin + '/node', [bin + '/pi', ...args]]);
  expect(await resolveWslCommand('Nvm', 'agy', ['models'])).toEqual(['/opt/agy', ['models']]);
  expect(exec).toHaveBeenCalledTimes(1);
});

it('keeps completed WSL checks when another version probe times out', async () => {
  reply('HOME|/home/me\nAUTH_MARKER|claude|1\nBIN|pi|/opt/pi|1.5.0\n' +
    'BIN|agy|/opt/agy|1.5.24\nNODE|pi|/usr/bin/node\n', '', { code: null, killed: true });
  expect(await probeWslDistro('Slow')).toEqual({
    home: '/home/me', auth: { claude: true },
    binaries: {
      pi: { path: '/opt/pi', version: '1.5.0', node: '/usr/bin/node' },
      agy: { path: '/opt/agy', version: '1.5.24' },
    },
  });
});

it('passes literal dollar signs, quotes and spaces directly to a WSL executable', async () => {
  const args = ['%s\\n', '$HOME', 'a b', '"$name"', '$(pwd)', '项目Z'];
  const stdin = reply('');
  await runInWsl('Ubuntu', '/usr/bin/printf', args);
  expect(exec.mock.calls[0]![1]).toEqual(['-d', 'Ubuntu', '--exec', '/usr/bin/printf', ...args]);
  expect(stdin.read()).toBeNull();
});

it('keeps partial models on timeout and removes notices without losing genuine errors', async () => {
  reply('id\tModel\n', 'wsl: 检测到 localhost 代理配置...\nFetching available models...\n', { code: null, killed: true });
  expect(await runInWsl('Ubuntu', '/home/bin/agy', ['models'], 15_000)).toEqual({
    stdout: 'id\tModel\n', stderr: 'Fetching available models...\n', exitCode: null,
  });
  expect(exec.mock.calls[0]![1]).toEqual(['-d', 'Ubuntu', '--exec', '/home/bin/agy', 'models']);
  expect(exec.mock.calls[0]![2]).toMatchObject({ timeout: 15_000, windowsHide: true });
  await expect(runInWsl('-bad', 'agy', ['models'])).rejects.toThrow();
  expect(exec).toHaveBeenCalledTimes(1);
});
