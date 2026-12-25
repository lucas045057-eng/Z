import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ModelCatalogSchema } from '@z/shared';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/server.js';
import { parseLiveModels } from '../src/services/modelCatalog.js';
import { ProviderRegistry } from '../src/services/providerRegistry.js';

let home: string;
let server: Awaited<ReturnType<typeof createApp>>;

beforeEach(async () => {
  home = await mkdtemp(join(process.cwd(), '.test-models-'));
  server = await createApp({ dbPath: ':memory:', dataDir: home, cliHome: home, enableCron: false });
});
afterEach(async () => {
  try { await server?.close(); }
  finally { await rm(home, { recursive: true, force: true, maxRetries: 3 }); }
});

const catalog = (id: string) => server.app.inject('/api/models?providerId=' + id);

it('uses file-based catalogs without resolving native executables and falls back to the older Kimi config', async () => {
  const lookup = vi.fn(() => { throw new Error('missing'); });
  const providers = new ProviderRegistry({
    home, resolveCommand: lookup,
    readText: async path => path.includes('.kimi-code') ? '[providers]\n' :
      path.includes('.kimi') ? '[models."local/kimi"]\nmodel = "kimi-alias"' : '',
  });
  expect((await providers.catalog('kimi_code')).models.map(m => m.id)).toContain('local/kimi');
  expect((await providers.catalog('codex')).source).toBe('builtin');
  expect((await providers.catalog('claude_code')).models).toHaveLength(4);
  expect(lookup).not.toHaveBeenCalled();
});

it.each(['Currently supported', 'Currently\r\n                    supported'])('reads only CodeBuddy --model IDs after %s', label => {
  const help = [
    '  --model-provider <provider>  Currently supported: (provider-only)',
    '  --model <model>  Model for the current session. ' + label + ': (hy4-preview, hy3, custom-local:example/glm-5.3)',
    '  --text-to-image-model <model>  Currently supported: (image-only)',
  ].join('\r\n');
  expect(parseLiveModels('codebuddy', help).map(m => m.id)).toEqual(['hy4-preview', 'hy3', 'custom-local:example/glm-5.3']);
});

it('handles line-wrapped CodeBuddy help without borrowing unrelated flag choices', async () => {
  const providers = new ProviderRegistry({
    resolveCommand: () => ({ file: 'node', args: ['codebuddy.js'] }),
    runNative: async (_file, args) => ({
      exitCode: 0, stdout: '', stderr: args.join(' ') === 'codebuddy.js --help' ? [
        '  --mode <name>      Mode (choices: "debug", "trace")',
        '  --model <model>    Supported models:',
        '                     alpha-v1, beta/latest,',
        '                     gamma-2 (default: "alpha-v1")',
        '  --format <format>  Output format (choices: "json", "text")',
      ].join('\r\n') : '',
    }),
  });
  expect((await providers.catalog('codebuddy')).models.map(m => m.id)).toEqual(['alpha-v1', 'beta/latest', 'gamma-2']);
});

it('reads each provider in its own home, parses CLI output and shares live probes by distro', async () => {
  const files = vi.fn(async (path: string) => {
    const wsl = path.startsWith('\\\\wsl.localhost\\Ubuntu\\home\\linux\\');
    const model = wsl ? 'linux' : 'native';
    if (path.endsWith('models_cache.json')) return JSON.stringify({ models: [{ slug: model, visibility: 'list' }] });
    if (path.endsWith('config.toml') && path.includes('.codex')) return 'model = "' + model + '"';
    if (path.endsWith('settings.json')) return JSON.stringify({ model: wsl ? 'haiku' : 'opus' });
    if (path.endsWith('config.toml') && path.includes('.kimi-code')) return [
      'default_model = "' + model + '"', '[models.' + model + ']', 'model = "moonshot/test"', 'api_key = "private"',
    ].join('\n');
    return '';
  });
  const run = vi.fn(async (file: string, args: string[], _timeout?: number) => {
    const suffix = file.startsWith('/') ? 'linux' : 'native';
    const output = args[0] === 'models' ? 'id\tname\nagy-' + suffix + '\tModel A\ntwo\tModel B\n'
      : args[0] === '--list-models' ? [
        'provider  model  context  max-out  thinking  images',
        'openai    ' + suffix + '    128k     16k      yes       yes',
        'other     plain     32k      8k       no        no',
      ].join('\n') : '  --model <model>  Model to use (choices: "first", "second", "' + suffix + '")\n  --verbose';
    return { stdout: output, stderr: '', exitCode: 0 };
  });
  const probe = vi.fn(async () => ({
    home: '/home/linux', auth: {},
    binaries: Object.fromEntries(['agy', 'pi', 'codebuddy'].map(bin => [bin, { path: '/bin/' + bin, version: 'v1' }])),
  }));
  const other = await createApp({
    dbPath: ':memory:', dataDir: home, enableCron: false, providerOptions: {
      home, readText: files, resolveCommand: bin => ({ file: bin, args: [] }), runNative: run,
      probeWslDistro: probe, runInWsl: (_distro, file, args, timeout) => run(file, args, timeout),
      listWslDistros: async () => ['Ubuntu'],
    },
  });
  onTestFinished(() => other.close());
  for (const wslDistro of [undefined, 'Ubuntu']) {
    const model = wslDistro ? 'linux' : 'native';
    const get = async (providerId: string) => {
      const url = '/api/models?providerId=' + providerId + (wslDistro ? '&wslDistro=Ubuntu' : '');
      const response = await other.app.inject(url);
      expect(response.statusCode).toBe(200);
      const parsed = ModelCatalogSchema.parse(response.json());
      expect(parsed.providerId).toBe(providerId);
      expect(parsed.wslDistro).toBe(wslDistro);
      expect(response.body).not.toContain('private');
      return parsed;
    };
    expect(await get('codex')).toMatchObject({ source: 'local_cache', defaultModel: model, models: [{ id: model }] });
    expect(await get('claude_code')).toMatchObject({ source: 'builtin', defaultModel: wslDistro ? 'haiku' : 'opus' });
    expect(await get('antigravity')).toMatchObject({
      source: 'live_probe', models: [{ id: 'agy-' + model, name: 'Model A' }, { id: 'two', name: 'Model B' }],
    });
    const pi = await get('pi');
    expect(pi.source).toBe('live_probe');
    expect(pi.models).toMatchObject([
      { id: 'openai/' + model, efforts: ['low', 'medium', 'high', 'xhigh'] }, { id: 'other/plain' },
    ]);
    expect(pi.models[1]?.efforts?.length ?? 0).toBe(0);
    expect((await get('kimi_code')).models.map(m => m.id)).toEqual(expect.arrayContaining([model, 'moonshot/test']));
    expect((await get('codebuddy')).models.map(m => m.id)).toEqual(['first', 'second', model]);
    await get('antigravity');
  }
  expect(run).toHaveBeenCalledTimes(6);
  expect(probe).toHaveBeenCalledTimes(1);
  expect((await other.app.inject('/api/models?providerId=codex&wslDistro=..%2Fx')).statusCode).toBe(400);
  expect((await other.app.inject('/api/models?providerId=unknown')).statusCode).toBe(400);
});

it('lists visible Codex models, filters efforts and reads only top-level CLI defaults', async () => {
  const dir = join(home, '.codex');
  await mkdir(dir);
  await writeFile(join(dir, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'alpha', display_name: 'Alpha', description: '主力', visibility: 'list',
      supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'unknown' }, { effort: 'persistent' }],
      service_tiers: [{ id: 'priority' }] },
    { slug: 'beta', display_name: 'Beta', visibility: 'list', additional_speed_tiers: ['fast'] },
    { slug: 'hidden', visibility: 'hide' },
  ] }));
  await writeFile(join(dir, 'config.toml'), [
    '# model = "comment"', "model = 'alpha' # default", 'model_reasoning_effort = "persistent"',
    'service_tier = "fast"', '[profiles.other]', 'model = "private"', 'service_tier = "default"',
  ].join('\r\n'));
  const response = await catalog('codex');
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    adapterType: 'codex_cli', source: 'local_cache', defaultModel: 'alpha',
    defaultEffort: 'persistent', defaultServiceTier: 'fast',
    models: [
      { id: 'alpha', name: 'Alpha', description: '主力', efforts: ['medium', 'persistent'], supportsFast: true },
      { id: 'beta', name: 'Beta', supportsFast: true },
    ],
  });
});

it('falls back to builtins when Codex cache is missing or unreadable', async () => {
  const missing = await catalog('codex');
  expect(missing.statusCode).toBe(200);
  expect(missing.json().source).toBe('builtin');
  expect(missing.json().models.length).toBeGreaterThan(0);
  await mkdir(join(home, '.codex'));
  await writeFile(join(home, '.codex', 'models_cache.json'), '{malformed');
  expect((await catalog('codex')).json()).toEqual(missing.json());
  await writeFile(join(home, '.codex', 'models_cache.json'), '{"models":[{"visibility":"hide","slug":"hidden"}]}');
  expect((await catalog('codex')).json()).toEqual(missing.json());
});

it('reads the configured Claude alias and advertises the supported efforts', async () => {
  await mkdir(join(home, '.claude'));
  await writeFile(join(home, '.claude', 'settings.json'), '{"model":"sonnet","env":{"UNRELATED":"private"}}');
  const response = await catalog('claude_code');
  expect(response.statusCode).toBe(200);
  const claude = response.json();
  expect(claude.defaultModel).toBe('sonnet');
  expect(claude.models.map((m: { id: string }) => m.id)).toEqual(['opus', 'sonnet', 'haiku', 'fable']);
  for (const model of claude.models) {
    expect(model.description).toMatch(/[\u3400-\u9fff]/);
    expect(model.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  }
  expect(response.body).not.toContain('private');
});

it('keeps unambiguous local adapter aliases and rejects missing or obsolete selectors', async () => {
  const codex = await server.app.inject('/api/models?adapterType=codex_cli');
  expect(codex.json()).toEqual((await catalog('codex')).json());
  for (const query of ['', '?providerId=openai_compat', '?adapterType=openai_compat', '?adapterType=acp']) {
    expect((await server.app.inject('/api/models' + query)).statusCode).toBe(400);
  }
});
