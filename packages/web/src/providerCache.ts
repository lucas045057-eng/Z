import type { DetectedProvider, ModelCatalog, ProviderId } from '@z/shared';
import { api } from './api';

let providers: DetectedProvider[] | undefined;
let pendingProviders: Promise<DetectedProvider[]> | undefined;
const models = new Map<string, ModelCatalog>();
let modelsVersion = 0;

export function getProvidersCache() { return providers; }
export function getPendingProviders() { return pendingProviders; }

// Discovery can outlive the modal. Reopening joins the same request, including a manual refresh.
export function requestProviders(refresh = false) {
  if (pendingProviders) return pendingProviders;
  if (refresh) clearModelsCache();
  const request = api<DetectedProvider[]>(refresh ? '/api/providers?refresh=1' : '/api/providers')
    .then(rows => {
      if (pendingProviders === request) providers = rows;
      return rows;
    })
    .finally(() => { if (pendingProviders === request) pendingProviders = undefined; });
  pendingProviders = request;
  return request;
}

export function modelsCacheKey(providerId: ProviderId, wslDistro?: string) {
  return providerId + ':' + (wslDistro ?? '');
}

export function getModelsCache(key: string) { return models.get(key); }
export function setModelsCache(key: string, catalog: ModelCatalog) { models.set(key, catalog); }
export function getModelsVersion() { return modelsVersion; }
export function clearModelsCache() {
  modelsVersion++;
  models.clear();
}

export function clearProviderCaches() {
  providers = undefined;
  pendingProviders = undefined;
  clearModelsCache();
}
