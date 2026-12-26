import { z } from 'zod';

// Ordered from least to most permissive for session invalidation on downgrade.
export const PermissionModeSchema = z.enum(['safe_approval', 'trust_workspace', 'full_access']);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export function permissionRank(mode: PermissionMode): number {
  return PermissionModeSchema.options.indexOf(mode);
}
