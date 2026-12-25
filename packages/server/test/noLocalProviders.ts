import type { ProviderRegistryOptions } from '../src/services/providerRegistry.js';

// Disk-backed runtimes prewarm discovery. Keep these tests independent of the host's CLIs.
export const noLocalProviders = {
  env: {},
  listWslDistros: async () => [],
} satisfies ProviderRegistryOptions;
