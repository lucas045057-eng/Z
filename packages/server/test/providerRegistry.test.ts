import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DetectedProviderSchema, type DetectedProvider } from '@z/shared';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/server.js';
import {
  applyProviderDefaults, providerManifests, ProviderRegistry, resolveManifestLaunch, type ProviderRegistryOptions,
} from '../src/services/providerRegistry.js';

const distro = 'Ubuntu-24.04';
const bins = ['claude', 'codex', 'agy', 'kimi', 'codebuddy', 'pi'];
const result = (stdout: string, exitCode: number | null = 0, stderr = '') => ({ stdout, stderr, exitCode });
const models = 'a\tAlpha\r\nb\tBeta\r\n';
const piModels = 'provider  model  context  max-out  thinking  images\np  alpha  256k  16k  yes  no\n';
const distroProbe = (names = bins) => ({
  home: '/home/test',
  binaries: Object.fromEntries(names.map(bin => [bin, { path: '/opt/' + bin, version: bin + ' 2.1' }])),
  auth: { claude: true, codex: true, kimi: true, pi: true, codebuddy: false },
});

function probes() {
  const native = vi.fn(async (file: string, args: string[], _timeout: number) => {
    if (args[0] === '--version') return result('loading\x1b[2K\x1b[32m' + file + ' 1.0\x1b[0m\nextra');
    if (file === 'claude') return result('{"loggedIn":true,"subscriptionType":"pro"}');
    if (file === 'agy') return result(models, null, 'Fetching available models...');
    if (file === 'pi') return result(piModels);
    if (file === 'codebuddy') return result('  --model <name>  Supported models: alpha, beta');
    return result('', 1);
  });
  const wsl = vi.fn(async (_distro: string, file: string, args: string[], _timeout?: number) => {
    if (file === '/opt/agy') return result('Please sign in', 1);
    return native(file.slice(5), args, _timeout ?? 0);
  });
  return {
    home: 'test-home', env: {},
    resolveCommand: (name: string) => ({ file: name, args: [] as string[] }),
    readText: vi.fn(async (path: string) => path.endsWith('models_cache.json')
      ? '{"models":[{"visibility":"list","slug":"visible"},{"visibility":"hide","slug":"hidden"}]}' : ''),
    exists: vi.fn(async (path: string) => path.endsWith('auth.json')),
    listWslDistros: async () => [distro], probeWslDistro: vi.fn(async () => distroProbe()),
    runNative: native, runInWsl: wsl,
  } satisfies ProviderRegistryOptions;
}

it('uses a local brand icon for each of the six providers', () => {
  expect(Object.keys(providerManifests)).toHaveLength(6);
  for (const [id, manifest] of Object.entries(providerManifests)) {
    expect(manifest.avatar).toBe('/icons/' + id + '.svg');
  }
});

it('prewarms provider discovery once when a disk-backed runtime starts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'z providers '));
  const options = probes();
  const listWslDistros = vi.fn(options.listWslDistros);
  const server = await createApp({
    dbPath: join(dir, 'test.sqlite'), deferStart: true, providerOptions: { ...options, listWslDistros },
  });
  onTestFinished(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  expect(listWslDistros).not.toHaveBeenCalled();
  server.startRuntime();
  server.startRuntime();
  expect(listWslDistros).toHaveBeenCalledTimes(1);
  expect((await server.app.inject('/api/providers')).json()).toHaveLength(12);
  expect(listWslDistros).toHaveBeenCalledTimes(1);
});

it('stops a running native prewarm and skips late WSL probes when the app closes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'z slow probe '));
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const script = join(dir, 'slow.mjs');
  await writeFile(script, `
    import { writeFileSync } from 'node:fs';
    writeFileSync(new URL('./pid', import.meta.url), String(process.pid));
    setTimeout(() => {}, 30_000);
  `);
  let finishListing!: (distros: string[]) => void;
  const listing = new Promise<string[]>(resolve => { finishListing = resolve; });
  const probeWslDistro = vi.fn(async () => distroProbe());
  const server = await createApp({
    dbPath: join(dir, 'test.sqlite'),
    providerOptions: {
      home: dir, env: { PATH: '', Z_CODEX_PATH: script },
      listWslDistros: () => listing, probeWslDistro, runInWsl: async () => result(''),
    },
  });
  let pid: number;
  try {
    pid = await vi.waitFor(async () => {
      const value = Number(await readFile(join(dir, 'pid'), 'utf8'));
      expect(value).toBeGreaterThan(0);
      return value;
    }, { timeout: 3000 });
    expect(process.kill(pid, 0)).toBe(true);
  } finally {
    await server.close();
    finishListing([distro]);
  }
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 1500 });
  expect(probeWslDistro).not.toHaveBeenCalled();
}, 8000);

it('discovers the six native and six installed WSL providers, groups by status, and retains timed-out model output', async () => {
  const options = probes();
  const server = await createApp({ dbPath: ':memory:', enableCron: false, providerOptions: options });
  onTestFinished(() => server.close());
  expect(options.runNative).not.toHaveBeenCalled();
  const response = await server.app.inject('/api/providers');
  expect(response.statusCode).toBe(200);
  const providers = DetectedProviderSchema.array().parse(response.json());
  expect(providers.map(p => p.name)).toEqual([
    'Claude Code', 'Codex', 'Antigravity', 'CodeBuddy', 'Pi',
    'Claude Code · WSL Ubuntu-24.04', 'Codex · WSL Ubuntu-24.04', 'Kimi Code · WSL Ubuntu-24.04',
    'CodeBuddy · WSL Ubuntu-24.04', 'Pi · WSL Ubuntu-24.04', 'Kimi Code', 'Antigravity · WSL Ubuntu-24.04',
  ]);
  expect(new Set(providers.map(p => p.key)).size).toBe(12);
  expect(providers[0]).toMatchObject({ version: 'claude 1.0', supportsReasoningEffort: true });
  expect(providers[0]?.summary).toContain('pro');
  expect(providers[1]).toMatchObject({ modelCount: 1, supportsServiceTier: true });
  expect(providers[2]).toMatchObject({ status: 'ready', modelCount: 2, binaryPath: 'agy' });
  expect(providers[3]).toMatchObject({ modelCount: 2, status: 'ready' });
  expect(providers[4]).toMatchObject({ adapterType: 'pi_rpc', modelCount: 1 });
  expect(providers[6]).toMatchObject({ runtimeEnv: 'wsl', wslDistro: distro, version: 'codex 2.1', modelCount: 1 });
  expect(providers[11]).toMatchObject({ providerId: 'antigravity', status: 'needs_login' });
  expect(options.runNative).toHaveBeenCalledWith('agy', ['--version'], 5000);
  expect(options.runNative).toHaveBeenCalledWith('agy', ['models'], 15000);
  expect(options.runNative).toHaveBeenCalledWith('pi', ['--list-models'], 8000);
  expect(options.runInWsl).toHaveBeenCalledWith(distro, '/opt/agy', ['models'], 15000);
  expect((await server.app.inject('/api/providers')).json()).toEqual(response.json());
  expect(options.probeWslDistro).toHaveBeenCalledTimes(1);
  expect((await server.app.inject('/api/models?providerId=antigravity')).json().models).toHaveLength(2);
  expect(options.runNative.mock.calls.filter(([file]) => file === 'agy')).toHaveLength(2);
  await server.app.inject('/api/providers?refresh=1');
  expect(options.probeWslDistro).toHaveBeenCalledTimes(2);
  expect(options.runNative.mock.calls.filter(([file]) => file === 'agy')).toHaveLength(4);
});

it('discovers native CLI overrides without PATH while WSL keeps its own binaries', async () => {
  const home = await mkdtemp(join(tmpdir(), 'z cli '));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const script = join(home, 'claude entry.mjs');
  await writeFile(script, `console.log(process.argv[2] === '--version' ? 'Claude 2.0' : '{"loggedIn":true,"subscriptionType":"team"}');`);
  const codex = join(home, 'codex entry.mjs');
  await writeFile(codex, `
    if (Object.keys(process.env).some(key => key.toUpperCase() === 'CODEX_WINDOWS_REGISTERED_CORE')) process.exit(1);
    if (process.argv[2] === '--version') console.log('codex-cli 0.172.0');
  `);
  const registry = new ProviderRegistry({
    home, env: { PATH: '', Z_CLAUDE_PATH: script, Z_CODEX_PATH: codex, Codex_Windows_Registered_Core: 'desktop' },
    exists: async path => path.endsWith('auth.json'),
    listWslDistros: async () => [distro], probeWslDistro: async () => distroProbe(['claude', 'codex']),
    runInWsl: async () => result('{"loggedIn":false}'),
  });
  const entries = await registry.listProviders();
  const get = (key: string) => entries.find(entry => entry.key === key);
  expect(get('claude_code:native')).toMatchObject({
    status: 'ready', version: 'Claude 2.0', binaryPath: script, summary: expect.stringContaining('team'),
  });
  expect(get('codex:native')).toMatchObject({ status: 'ready', binaryPath: codex, version: 'codex-cli 0.172.0' });
  expect(get('claude_code:wsl:' + distro)).toMatchObject({ status: 'needs_login', binaryPath: '/opt/claude' });
  expect(get('codex:wsl:' + distro)).toMatchObject({ status: 'ready', binaryPath: '/opt/codex' });
});

it('does not treat a configured but missing executable as installed just because auth exists', async () => {
  const registry = new ProviderRegistry({
    home: import.meta.dirname, env: { PATH: '', Z_CODEX_PATH: join(import.meta.dirname, 'does-not-exist.mjs') },
    exists: async () => true, listWslDistros: async () => [],
  });
  const entries = await registry.listProviders();
  expect(entries.find(entry => entry.providerId === 'codex')?.status).toBe('not_installed');
});

it('uses only version and models for Antigravity and never opens credential files for it', async () => {
  const options = probes();
  const registry = new ProviderRegistry({
    ...options,
    resolveCommand(name) {
      if (name !== 'agy') throw new Error('missing');
      return { file: name, args: [] };
    },
    probeWslDistro: async () => distroProbe(['agy']),
  });
  const entries = await registry.listProviders();
  expect(entries[0]).toMatchObject({ providerId: 'antigravity', status: 'ready' });
  expect(entries[1]).toMatchObject({ providerId: 'antigravity', runtimeEnv: 'wsl', status: 'needs_login' });
  expect(entries.slice(2).map(p => p.status)).toEqual(Array(5).fill('not_installed'));
  expect(options.exists).not.toHaveBeenCalled();
  expect(options.readText).not.toHaveBeenCalled();
  expect(options.runNative.mock.calls.map(([, args]) => args)).toEqual([['--version'], ['models']]);
  expect(options.runInWsl.mock.calls).toEqual([[distro, '/opt/agy', ['models'], 15000]]);
});

it('shares probes across simultaneous requests and keeps them until explicit refresh by default', async () => {
  let now = 0;
  const options = probes();
  options.probeWslDistro.mockResolvedValue(distroProbe(['codex']));
  const registry = new ProviderRegistry({ ...options, now: () => now });
  const [first, second] = await Promise.all([registry.listProviders(), registry.listProviders()]);
  expect(first).toBe(second);
  expect(first.filter(p => p.runtimeEnv === 'wsl').map(p => p.providerId)).toEqual(['codex']);
  now = 86_400_000;
  expect(await registry.listProviders()).toBe(first);
  await registry.catalog('codex', distro);
  await registry.catalog('antigravity');
  expect(options.probeWslDistro).toHaveBeenCalledTimes(1);
  expect(options.runNative.mock.calls.filter(([, args]) => args[0] === 'models')).toHaveLength(1);
  options.probeWslDistro.mockResolvedValue(distroProbe(['pi']));
  const refreshed = await registry.listProviders({ refresh: true });
  expect(refreshed.filter(p => p.runtimeEnv === 'wsl').map(p => p.providerId)).toEqual(['pi']);
  expect(await registry.listProviders()).toBe(refreshed);
  expect(options.probeWslDistro).toHaveBeenCalledTimes(2);
  expect(options.runNative.mock.calls.filter(([, args]) => args[0] === 'models')).toHaveLength(2);
});

it('expires the listing, distro and live probes together when a finite TTL is configured', async () => {
  let now = 0;
  const options = probes();
  const registry = new ProviderRegistry({ ...options, now: () => now, cacheTtlMs: 100 });
  const first = await registry.listProviders();
  now = 99;
  expect(await registry.listProviders()).toBe(first);
  now++;
  expect(await registry.listProviders()).not.toBe(first);
  expect(options.probeWslDistro).toHaveBeenCalledTimes(2);
  expect(options.runNative.mock.calls.filter(([, args]) => args[0] === 'models')).toHaveLength(2);
});

it('retries an unexpectedly rejected listing without requiring a refresh', async () => {
  const options = probes();
  const listWslDistros = vi.fn(options.listWslDistros).mockRejectedValueOnce(new Error('discovery failed'));
  const registry = new ProviderRegistry({ ...options, listWslDistros });
  await expect(registry.listProviders()).rejects.toThrow('discovery failed');
  await expect(registry.listProviders()).resolves.toHaveLength(12);
});

it.each(['refresh', 'expiry'])('does not let a failing older listing evict its replacement after %s', async trigger => {
  let now = 0;
  const options = probes();
  const listWslDistros = vi.fn(options.listWslDistros).mockImplementationOnce(() => { throw new Error('discovery failed'); });
  const registry = new ProviderRegistry({ ...options, listWslDistros, now: () => now, cacheTtlMs: 100 });
  const old = registry.listProviders();
  if (trigger === 'expiry') now = 100;
  const current = registry.listProviders({ refresh: trigger === 'refresh' });
  await expect(old).rejects.toThrow('discovery failed');
  expect(await registry.listProviders()).toBe(await current);
  expect(listWslDistros).toHaveBeenCalledTimes(2);
});

it('isolates refreshed probes from an earlier inventory still in flight', async () => {
  const options = probes();
  options.probeWslDistro.mockResolvedValueOnce(distroProbe(['codex'])).mockResolvedValueOnce(distroProbe(['pi']));
  const registry = new ProviderRegistry(options);
  const [old, fresh] = await Promise.all([registry.listProviders(), registry.listProviders({ refresh: true })]);
  expect(old.filter(p => p.runtimeEnv === 'wsl').map(p => p.providerId)).toEqual(['codex']);
  expect(fresh.filter(p => p.runtimeEnv === 'wsl').map(p => p.providerId)).toEqual(['pi']);
  expect(options.runNative.mock.calls.filter(([, args]) => args[0] === 'models')).toHaveLength(2);
});

it('retries failed WSL and live model probes after serving their normal fallbacks', async () => {
  const options = probes();
  options.probeWslDistro.mockRejectedValueOnce(new Error('offline'));
  options.runInWsl.mockRejectedValueOnce(new Error('busy'));
  const registry = new ProviderRegistry(options);
  expect((await registry.catalog('pi', distro)).source).toBe('builtin');
  expect((await registry.catalog('pi', distro)).source).toBe('builtin');
  expect((await registry.catalog('pi', distro)).source).toBe('live_probe');
  expect(options.probeWslDistro).toHaveBeenCalledTimes(2);
  expect(options.runInWsl).toHaveBeenCalledTimes(2);
});

it('falls back to known native install locations and distinguishes logout from an inconclusive status', async () => {
  const options = probes();
  const path = join('local', 'agy', 'bin', 'agy.exe');
  const registry = new ProviderRegistry({
    ...options, env: { LOCALAPPDATA: 'local' }, listWslDistros: async () => [],
    resolveCommand(name) {
      if (name === 'agy') throw new Error('missing');
      return { file: name, args: [] };
    },
    runNative: async (file, args) => {
      if (args[0] === '--version') return result('v1');
      if (file === 'claude') return result('', 1);
      return result('Please sign in', 0);
    },
  });
  const list = await registry.listProviders();
  const find = (providerId: string): DetectedProvider | undefined => list.find(p => p.providerId === providerId);
  expect(find('antigravity')).toMatchObject({ status: 'needs_login', binaryPath: path });
  expect(find('claude_code')).toMatchObject({ status: 'ready' });
  expect(find('pi')).toMatchObject({ status: 'needs_login' });
  expect(find('codebuddy')).toMatchObject({ status: 'needs_login' });
  options.runNative.mockImplementation(async (_file, args) =>
    args[0] === '--version' ? result('v1') : result('{"loggedIn":false}', 1));
  const signedOut = await new ProviderRegistry(options).listProviders();
  expect(signedOut.find(p => p.name === 'Claude Code')?.status).toBe('needs_login');
});

it('normalizes a bound manifest, preserves unrelated config and legacy custom ACP commands, and rejects invalid distros', () => {
  const pi = applyProviderDefaults({ adapterType: 'pi_rpc' });
  expect(pi.adapterConfig).toMatchObject({ providerId: 'pi', command: 'pi', args: ['--mode', 'rpc', '--no-approve'] });
  expect(applyProviderDefaults({ adapterType: 'acp', adapterConfig: {
    command: 'codebuddy.cmd', args: ['--acp'], model: 'x',
  } }).adapterConfig).toMatchObject({ providerId: 'codebuddy', command: 'codebuddy', args: ['--model', 'x', '--acp'] });
  expect(applyProviderDefaults({ adapterType: 'acp', adapterConfig: {
    command: 'C:\\other\\agy.exe', args: ['--test'], model: 'x',
  } }).adapterConfig).toMatchObject({ providerId: 'antigravity', command: 'agy', args: ['--model', 'x', 'acp'] });
  expect(applyProviderDefaults({ adapterType: 'acp', adapterConfig: {
    command: 'kimi', args: ['acp'], model: 'x',
  } }).adapterConfig).toMatchObject({ providerId: 'kimi_code', command: 'kimi', args: ['-m', 'x', 'acp'] });
  expect(applyProviderDefaults({
    adapterType: 'acp', adapterConfig: { providerId: 'antigravity', model: 'test', command: 'other', args: ['x'] },
  })).toEqual({
    adapterType: 'acp', adapterConfig: { providerId: 'antigravity', model: 'test', command: 'agy', args: ['--model', 'test', 'acp'] },
  });
  expect(applyProviderDefaults({ adapterType: 'codex_cli', adapterConfig: { providerId: 'pi', wslDistro: distro } }))
    .toEqual({ adapterType: 'pi_rpc', adapterConfig: {
      providerId: 'pi', wslDistro: distro, command: 'pi', args: ['--mode', 'rpc', '--no-approve'],
    } });
  const custom = { adapterType: 'acp' as const, adapterConfig: { command: '/opt/local/kimi', args: ['--custom'] } };
  expect(applyProviderDefaults(custom)).toEqual(custom);
  expect(() => resolveManifestLaunch('codex', undefined, '../other')).toThrow();
});

it('ignores broken distro probes and marks an inaccessible local config without suppressing other providers', async () => {
  const options = probes();
  const probe = vi.fn(async (name: string) => {
    if (name === 'offline') throw new Error('unavailable');
    return distroProbe(['pi']);
  });
  const registry = new ProviderRegistry({
    ...options, listWslDistros: async () => ['offline', '-unsafe', distro], probeWslDistro: probe,
    exists: async () => { throw new Error('permission denied'); },
  });
  const providers = await registry.listProviders();
  expect(providers.find(p => p.name === 'Codex')?.status).toBe('needs_login');
  expect(providers.filter(p => p.runtimeEnv === 'wsl').map(p => p.name)).toEqual(['Pi · WSL Ubuntu-24.04']);
  expect(probe.mock.calls.map(([name]) => name)).toEqual(['offline', distro]);
});

it('accepts a complete WSL model table on timeout only with ordinary fetch progress', async () => {
  const options = probes();
  options.probeWslDistro.mockResolvedValue(distroProbe(['agy']));
  options.runInWsl.mockResolvedValueOnce(result(models, null,
    'wsl: localhost proxies are not supported in NAT mode\r\nFetching available models...'));
  options.runInWsl.mockResolvedValueOnce(result(models, null, 'Fetching available models...\nError: failed to login'));
  const registry = new ProviderRegistry(options);
  const get = async () => (await registry.listProviders({ refresh: true })).find(p => p.runtimeEnv === 'wsl');
  expect(await get()).toMatchObject({ status: 'ready', modelCount: 2 });
  expect(await get()).toMatchObject({ status: 'needs_login', modelCount: 0 });
});
