import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const configuredDataDir = process.env.Z_DATA_DIR || process.env.BACKYARD_DATA_DIR || undefined;

export function databasePath(dataDir: string) {
  const current = join(dataDir, 'z.sqlite');
  const legacy = join(dataDir, 'backyard.sqlite');
  // Keep an existing database and its WAL/SHM files together under their original names.
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}
