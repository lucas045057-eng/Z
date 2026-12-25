import type { EvidenceBundle } from '@z/shared';

export function mergeEvidence(base: EvidenceBundle = {}, extra: EvidenceBundle = {}): EvidenceBundle {
  const merged = { ...base, ...extra };
  for (const key of ['links', 'filesChanged', 'artifacts', 'toolCalls'] as const) {
    if (base[key] && extra[key]) merged[key] = [...new Set([...base[key], ...extra[key]])];
  }
  if (base.gitDiff && extra.gitDiff) merged.gitDiff = base.gitDiff + '\n' + extra.gitDiff;
  if (base.logs && extra.logs) {
    merged.logs = typeof base.logs === 'string' && typeof extra.logs === 'string'
      ? base.logs + '\n' + extra.logs : [base.logs, extra.logs].flat();
  }
  return merged;
}
