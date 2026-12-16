import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { createDbPool, resolveDatabaseUrl } from './client.js';

const MIGRATION_ADVISORY_LOCK_ID = 72839104;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export function resolveMigrationsDir(): string {
  const candidates = [
    fileURLToPath(new URL('../migrations', import.meta.url)),
    fileURLToPath(new URL('../../migrations', import.meta.url)),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) {
      return dir;
    }
  }
  throw new Error(`Unable to locate migrations directory from ${import.meta.url}`);
}

export async function runMigrations(poolOrUrl?: Pool | string): Promise<MigrationResult> {
  const ownedPool =
    typeof poolOrUrl === 'string' || poolOrUrl === undefined
      ? createDbPool(resolveDatabaseUrl(typeof poolOrUrl === 'string' ? poolOrUrl : undefined))
      : undefined;
  const pool = ownedPool ?? (poolOrUrl as Pool);

  const migrationsDir = resolveMigrationsDir();
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  const applied: string[] = [];
  const skipped: string[] = [];
  const client = await pool.connect();

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_ID]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    for (const filename of files) {
      const fullPath = path.join(migrationsDir, filename);
      const sql = readFileSync(fullPath, 'utf8');
      const checksum = createHash('sha256').update(sql, 'utf8').digest('hex');

      const existing = await client.query<{ sha256: string }>(
        'SELECT sha256 FROM schema_migrations WHERE filename = $1',
        [filename],
      );

      if (existing.rows.length > 0) {
        const recorded = existing.rows[0].sha256;
        if (recorded !== checksum) {
          throw new Error(
            `Migration checksum mismatch for ${filename}: expected ${recorded}, got ${checksum}`,
          );
        }
        skipped.push(filename);
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2)',
          [filename, checksum],
        );
        await client.query('COMMIT');
        applied.push(filename);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    return { applied, skipped };
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_ID]);
    } catch {
      // Ignore unlock error during connection teardown.
    }
    client.release();
    if (ownedPool) {
      await ownedPool.end();
    }
  }
}

function isMainModule(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const argvPath = realpathSync(path.resolve(process.argv[1]));
    const modulePath = realpathSync(fileURLToPath(import.meta.url));
    return argvPath === modulePath;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runMigrations()
    .then((res) => {
      console.log(
        `[migrate] applied=${res.applied.length} (${res.applied.join(',') || 'none'}) skipped=${res.skipped.length}`,
      );
    })
    .catch((err) => {
      console.error('[migrate] failed:', err);
      process.exitCode = 1;
    });
}
