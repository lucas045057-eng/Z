import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import {
  inferProviderId, ModelNameSchema, ProviderIdSchema, WslDistroSchema,
  type AdapterConfig, type AdapterType, type DetectedProvider, type ModelCatalog, type ModelOption, type ProviderId,
} from '@z/shared';
import { z } from 'zod';
import { stripAnsi } from '../utils/ansi.js';
import { nativeCliEnvironment, resolveCli, resolveCommand } from '../utils/cliProcess.js';
import { isValidWslDistro, listWslDistros, probeWslDistro, runInWsl, stripWslNotice, wslProgram, type WslProbe } from '../utils/wsl.js';
import { localModels, parseLiveModels } from './modelCatalog.js';

interface Manifest {
  name: string;
  avatar: string;
  description: string;
  adapterType: AdapterType;
  bin: string;
  args: string[];
  modelFlag?: string;
  installCommand: string;
  loginCommand: string;
  modelProbe?: { args: string[]; timeout: number };
}

export const providerManifests: Record<ProviderId, Manifest> = {
  claude_code: {
    name: 'Claude Code', avatar: '/icons/claude_code.svg', description: 'Anthropic 的本地编程助手',
    adapterType: 'claude_code', bin: 'claude', args: [],
    installCommand: 'npm install -g @anthropic-ai/claude-code', loginCommand: 'claude auth login',
  },
  codex: {
    name: 'Codex', avatar: '/icons/codex.svg', description: 'OpenAI 的本地编程助手',
    adapterType: 'codex_cli', bin: 'codex', args: [],
    installCommand: 'npm install -g @openai/codex', loginCommand: 'codex login',
  },
  antigravity: {
    name: 'Antigravity', avatar: '/icons/antigravity.svg', description: '通过官方 agy CLI 接入 Antigravity',
    adapterType: 'acp', bin: 'agy', args: ['acp'], modelFlag: '--model',
    installCommand: 'irm https://antigravity.google/cli/install.ps1 | iex', loginCommand: 'agy acp --login',
    modelProbe: { args: ['models'], timeout: 15_000 },
  },
  kimi_code: {
    name: 'Kimi Code', avatar: '/icons/kimi_code.svg', description: '通过 ACP 接入 Kimi Code',
    adapterType: 'acp', bin: 'kimi', args: ['acp'], modelFlag: '-m',
    installCommand: 'npm install -g @moonshot-ai/kimi-code', loginCommand: 'kimi acp --login',
  },
  codebuddy: {
    name: 'CodeBuddy', avatar: '/icons/codebuddy.svg', description: '通过 ACP 接入腾讯 CodeBuddy',
    adapterType: 'acp', bin: 'codebuddy', args: ['--acp'], modelFlag: '--model',
    installCommand: 'npm install -g @tencent-ai/codebuddy-code', loginCommand: 'codebuddy',
    modelProbe: { args: ['--help'], timeout: 5000 },
  },
  pi: {
    name: 'Pi', avatar: '/icons/pi.svg', description: '通过 RPC 接入 Pi 编程助手',
    adapterType: 'pi_rpc', bin: 'pi', args: ['--mode', 'rpc', '--no-approve'],
    installCommand: 'npm install -g @earendil-works/pi-coding-agent', loginCommand: 'pi auth login <provider>',
    modelProbe: { args: ['--list-models'], timeout: 8000 },
  },
};

export function resolveManifestLaunch(providerId: ProviderId, model?: string, wslDistro?: string) {
  if (wslDistro !== undefined) WslDistroSchema.parse(wslDistro);
  const { adapterType, bin: command, args, modelFlag } = providerManifests[providerId];
  const flags = modelFlag && model ? [modelFlag, ModelNameSchema.parse(model)] : [];
  return { adapterType, command, args: [...flags, ...args] };
}

type Binding = { adapterType: AdapterType; adapterConfig?: AdapterConfig };
export function applyProviderDefaults<T extends Binding>(input: T): Omit<T, keyof Binding> & Required<Binding> {
  const config = input.adapterConfig ?? {};
  const wslDistro = WslDistroSchema.optional().parse(config.wslDistro);
  const providerId = inferProviderId(input);
  if (!providerId) return { ...input, adapterConfig: config };
  // Preserve legacy custom ACP launches, except agy which always uses the official invocation.
  if (input.adapterType === 'acp' && !config.providerId && providerId !== 'antigravity') {
    const manifest = providerManifests[providerId];
    const customArgs = config.args?.length && JSON.stringify(config.args) !== JSON.stringify(manifest.args);
    if (/[\\/]/.test(config.command ?? '') || customArgs) return { ...input, adapterConfig: config };
  }
  const { adapterType, command, args } = resolveManifestLaunch(providerId, config.model, wslDistro);
  return { ...input, adapterType, adapterConfig: { ...config, providerId, command, args, wslDistro } };
}

export function resolveProviderCommand(command: string, env: NodeJS.ProcessEnv = process.env, lookup = resolveCommand) {
  try { return lookup(command, env); }
  catch (error) {
    if (command === 'agy') {
      const paths = [
        env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'),
        env.USERPROFILE && join(env.USERPROFILE, '.local', 'bin', 'agy.exe'),
      ];
      for (const path of paths) {
        if (!path) continue;
        try { return lookup(path, env); } catch {}
      }
    }
    throw error;
  }
}

type ProbeResult = Awaited<ReturnType<typeof runInWsl>>;
type Run = (args: string[], timeout: number) => Promise<ProbeResult>;
interface Runtime {
  distro?: string;
  home?: string;
  auth?: WslProbe['auth'];
  version?: string;
  binaryPath?: string;
  run: Run;
}

export interface ProviderRegistryOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  cacheTtlMs?: number;
  resolveCommand?: typeof resolveCommand;
  runNative?: (file: string, args: string[], timeout: number) => Promise<ProbeResult>;
  readText?: (path: string) => Promise<string>;
  exists?: (path: string) => Promise<boolean>;
  listWslDistros?: typeof listWslDistros;
  probeWslDistro?: typeof probeWslDistro;
  runInWsl?: typeof runInWsl;
}

function runNative(file: string, args: string[], timeout: number, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<ProbeResult> {
  return new Promise(resolve => {
    execFile(file, args, { env, shell: false, windowsHide: true, timeout, signal }, (error, stdout, stderr) => {
      resolve({ stdout, stderr, exitCode: !error ? 0 : typeof error.code === 'number' ? error.code : null });
    }).stdin?.end();
  });
}

const empty: ProbeResult = { stdout: '', stderr: '', exitCode: null };
const clean = (output: string) => stripAnsi(stripWslNotice(output)).trim();
const claudeStatus = z.object({ loggedIn: z.boolean(), subscriptionType: z.string().nullish() });
type Cached<T> = { expires: number; promise: Promise<T> };
type Live = { models: ModelOption[]; ready: boolean };
type Readiness = Pick<DetectedProvider, 'status' | 'summary' | 'modelCount'>;

function readiness(ready: boolean, detail?: string, modelCount?: number): Readiness {
  if (!ready) return { status: 'needs_login', summary: '需要登录', modelCount };
  return { status: 'ready', summary: detail ? '已就绪 · ' + detail : '已就绪', modelCount };
}

class ProviderDiscovery {
  private readonly now: () => number;
  private readonly distros = new Map<string, Cached<WslProbe>>();
  private readonly live = new Map<string, Cached<Live>>();
  private readonly listing = new Map<string, Cached<DetectedProvider[]>>();

  constructor(private readonly options: ProviderRegistryOptions, private readonly signal: AbortSignal) {
    this.now = options.now ?? Date.now;
  }

  private cached<T>(cache: Map<string, Cached<T>>, key: string, load: () => Promise<T>) {
    const now = this.now();
    for (const [name, entry] of cache) if (entry.expires <= now) cache.delete(name);
    const found = cache.get(key);
    if (found) return found.promise;
    const promise = load();
    cache.set(key, { expires: now + (this.options.cacheTtlMs ?? Infinity), promise });
    void promise.catch(() => {
      if (cache.get(key)?.promise === promise) cache.delete(key);
    });
    return promise;
  }

  private async runtime(id: ProviderId, distro?: string): Promise<Runtime> {
    this.signal.throwIfAborted();
    const { bin } = providerManifests[id];
    const options = this.options;
    if (distro) {
      const probe = await this.cached(this.distros, distro, () =>
        options.probeWslDistro?.(distro) ?? probeWslDistro(distro, this.signal))
        .catch((): WslProbe => ({ home: '', binaries: {}, auth: {} }));
      const binary = probe.binaries[bin];
      const home = probe.home.startsWith('/') && !/[\\:]/.test(probe.home) && !probe.home.split('/').includes('..')
        ? win32.join('\\\\wsl.localhost', distro, probe.home) : undefined;
      return {
        distro, home, auth: probe.auth, binaryPath: binary?.path, version: binary?.version,
        run: async (args, timeout) => {
          if (!binary) return empty;
          const program = wslProgram(binary, args);
          return options.runInWsl?.(distro, ...program, timeout) ?? runInWsl(distro, ...program, timeout, this.signal);
        },
      };
    }
    const home = options.home ?? homedir();
    const env = nativeCliEnvironment(bin, options.env ?? process.env);
    try {
      const launch = !options.resolveCommand && (bin === 'claude' || bin === 'codex')
        ? resolveCli(bin, env) : resolveProviderCommand(bin, env, options.resolveCommand);
      return {
        home, binaryPath: launch.args[0] ?? launch.file,
        run: (args, timeout) => {
          const argv = [...launch.args, ...args];
          return options.runNative ? options.runNative(launch.file, argv, timeout)
            : runNative(launch.file, argv, timeout, env, this.signal);
        },
      };
    } catch {
      return { home, run: async () => empty };
    }
  }

  private local(id: ProviderId, runtime: Pick<Runtime, 'home' | 'distro'>) {
    return localModels(id, async relative => {
      if (!runtime.home) return '';
      const path = (runtime.distro ? win32.join : join)(runtime.home, relative);
      return (this.options.readText?.(path) ?? readFile(path, 'utf8')).catch(() => '');
    });
  }

  private probeModels(id: ProviderId, runtime: Runtime): Promise<Live> {
    const probe = providerManifests[id].modelProbe;
    if (!probe || !runtime.binaryPath) return Promise.resolve({ ready: false, models: [] });
    return this.cached(this.live, id + ':' + (runtime.distro ?? ''), async () => {
      const result = await runtime.run(probe.args, probe.timeout);
      const stdout = clean(result.stdout);
      const stderr = clean(result.stderr);
      const all = stdout + '\n' + stderr;
      // agy can finish its table and hang on shutdown. Preserve that stdout on timeout,
      // but never treat progress on stderr or an explicit sign-in response as model data.
      if (id === 'antigravity') {
        const progressOnly = stderr.split(/\r?\n/).every(line => !line.trim() || /^Fetching available models[.…]*$/i.test(line.trim()));
        if (/please sign in/i.test(all) || (result.exitCode !== 0 && !(result.exitCode === null && progressOnly))) {
          return { ready: false, models: [] };
        }
      }
      const models = parseLiveModels(id, id === 'codebuddy' ? all : stdout);
      return { models, ready: models.length > 0 || (id === 'antigravity' && result.exitCode === 0) };
    }).catch(() => ({ ready: false, models: [] }));
  }

  async catalog(providerId: ProviderId, wslDistro?: string): Promise<ModelCatalog> {
    const distro = WslDistroSchema.optional().parse(wslDistro);
    const manifest = providerManifests[providerId];
    const base = { providerId, adapterType: manifest.adapterType, wslDistro: distro };
    if (!distro && !manifest.modelProbe) {
      return { ...base, ...await this.local(providerId, { home: this.options.home ?? homedir() }) };
    }
    const runtime = await this.runtime(providerId, distro);
    this.signal.throwIfAborted();
    if (manifest.modelProbe) {
      const { models, ready } = await this.probeModels(providerId, runtime);
      if (ready) return { ...base, models, source: 'live_probe' };
    }
    return { ...base, ...await this.local(providerId, runtime) };
  }

  private async status(id: ProviderId, runtime: Runtime, version: Promise<string | undefined>): Promise<Readiness> {
    const marker = async (...files: string[]) => {
      if (runtime.auth) return !!runtime.auth[providerManifests[id].bin];
      const exists = this.options.exists ?? (async (path: string) => access(path).then(() => true, () => false));
      for (const file of files) if (runtime.home && await exists(join(runtime.home, file)).catch(() => false)) return true;
      return false;
    };
    switch (id) {
      case 'claude_code': {
        const result = await runtime.run(['auth', 'status'], 5000).catch(() => empty);
        try {
          const { loggedIn, subscriptionType } = claudeStatus.parse(JSON.parse(clean(result.stdout)));
          return readiness(loggedIn, subscriptionType ?? undefined);
        } catch {
          return readiness(runtime.auth ? !!runtime.auth.claude : !!await version);
        }
      }
      case 'codex': {
        const [catalog, loggedIn] = await Promise.all([this.local(id, runtime), marker('.codex/auth.json')]);
        const count = catalog.source === 'local_cache' ? catalog.models.length : undefined;
        return readiness(loggedIn, count ? count + ' 个本地模型' : undefined, count);
      }
      case 'kimi_code':
        return readiness(await marker('.kimi-code/config.toml', '.kimi/config.toml'), '本地配置');
      case 'antigravity':
      case 'pi':
      case 'codebuddy': {
        const { models, ready } = await this.probeModels(id, runtime);
        const configured = id === 'codebuddy' && !ready && !!await version && await marker('.codebuddy');
        const count = models.length;
        return readiness(ready || configured, configured ? '本地配置' : count + ' 个模型', count);
      }
    }
  }

  private async detect(id: ProviderId, distro?: string): Promise<DetectedProvider | undefined> {
    const manifest = providerManifests[id];
    const runtime = await this.runtime(id, distro);
    this.signal.throwIfAborted();
    if (distro && !runtime.binaryPath) return;
    const { adapterType, avatar, description, installCommand, loginCommand } = manifest;
    const base: DetectedProvider = {
      key: id + (distro ? ':wsl:' + distro : ':native'), providerId: id, adapterType,
      name: manifest.name + (distro ? ' · WSL ' + distro : ''), avatar, description,
      runtimeEnv: distro ? 'wsl' : 'native', wslDistro: distro, installCommand, loginCommand,
      binaryPath: runtime.binaryPath, status: 'not_installed', summary: '未安装',
      supportsWorktree: true, supportsSessionImport: !distro && (id === 'claude_code' || id === 'codex'),
      supportsReasoningEffort: id === 'claude_code' || id === 'codex' || id === 'pi',
      supportsServiceTier: id === 'codex',
    };
    if (!runtime.binaryPath) return base;
    const version = distro ? Promise.resolve(runtime.version) : runtime.run(['--version'], 5000)
      .catch(() => empty)
      .then(result => result.exitCode === 0 ? clean(result.stdout || result.stderr).split(/\r?\n/)[0] || undefined : undefined);
    const status = await this.status(id, runtime, version).catch(() => readiness(false));
    return { ...base, ...status, version: await version };
  }

  private async discover(): Promise<DetectedProvider[]> {
    this.signal.throwIfAborted();
    const inventory = (distro?: string) => Promise.all(ProviderIdSchema.options.map(id => this.detect(id, distro)));
    const [native, wsl] = await Promise.all([
      inventory(),
      (this.options.listWslDistros?.() ?? listWslDistros(this.signal))
        .then(distros => Promise.all(distros.filter(isValidWslDistro).map(inventory))),
    ]);
    const rank = { ready: 0, needs_login: 2, not_installed: 4 };
    const order = (entry: DetectedProvider) => rank[entry.status] + Number(entry.runtimeEnv === 'wsl');
    return [...native, ...wsl.flat()].filter((p): p is DetectedProvider => !!p).sort((a, b) => order(a) - order(b));
  }

  listProviders() {
    return this.cached(this.listing, 'all', () => this.discover());
  }
}

export class ProviderRegistry {
  private readonly shutdown = new AbortController();
  private discovery: ProviderDiscovery;

  constructor(private readonly options: ProviderRegistryOptions = {}) {
    this.discovery = new ProviderDiscovery(options, this.shutdown.signal);
  }

  close() {
    this.shutdown.abort();
  }

  catalog(providerId: ProviderId, wslDistro?: string) {
    return this.discovery.catalog(providerId, wslDistro);
  }

  listProviders({ refresh = false } = {}) {
    if (refresh) this.discovery = new ProviderDiscovery(this.options, this.shutdown.signal);
    return this.discovery.listProviders();
  }
}
