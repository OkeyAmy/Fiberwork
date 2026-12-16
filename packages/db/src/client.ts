import { Pool, types, type CustomTypesConfig, type PoolClient, type PoolConfig } from 'pg';

export const DEFAULT_DATABASE_URL = 'postgres://fiberpay:fiberpay@127.0.0.1:5432/fiberpay';
export const MAX_UINT128 = (1n << 128n) - 1n;
export const MAX_INT64 = (1n << 63n) - 1n;
export const MIN_INT64 = -(1n << 63n);

const PG_OID_INT8 = 20;
const PG_OID_NUMERIC = 1700;
const INTEGER_STRING_RE = /^-?\d+$/;

export type QueryExecutor = Pick<Pool | PoolClient, 'query'>;

/**
 * Forces node-postgres to preserve BIGINT (int8) and NUMERIC columns as exact
 * decimal strings so uint128 and large kobo amounts never pass through JS Number.
 */
export const safePgTypes: CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') => {
    if ((!format || format === 'text') && (oid === PG_OID_INT8 || oid === PG_OID_NUMERIC)) {
      return (val: string) => val;
    }
    return types.getTypeParser(oid, format);
  }) as CustomTypesConfig['getTypeParser'],
};

export function resolveDatabaseUrl(connectionString?: string): string {
  return connectionString ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

export function createDbPool(config?: string | PoolConfig): Pool {
  const baseConfig: PoolConfig =
    typeof config === 'string'
      ? { connectionString: config }
      : { ...(config ?? {}) };

  if (!baseConfig.connectionString && !baseConfig.host) {
    baseConfig.connectionString = resolveDatabaseUrl();
  }

  const sslRequested =
    process.env.DATABASE_SSL === 'true' ||
    (typeof baseConfig.connectionString === 'string' &&
      /[?&]sslmode=(?:require|verify-ca|verify-full)/i.test(baseConfig.connectionString));

  const resolvedSsl =
    baseConfig.ssl !== undefined
      ? baseConfig.ssl
      : sslRequested
        ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'true' }
        : undefined;

  return new Pool({
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    ...baseConfig,
    ...(resolvedSsl !== undefined ? { ssl: resolvedSsl } : {}),
    types: baseConfig.types ?? safePgTypes,
  });
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore secondary rollback error so original failure propagates.
    }
    throw err;
  } finally {
    client.release();
  }
}

export function parseBigIntStrict(value: bigint | string | number, fieldName: string): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`${fieldName} must be a safe integer (received ${String(value)})`);
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!INTEGER_STRING_RE.test(trimmed)) {
      throw new RangeError(`${fieldName} must be an integer decimal string (received ${value})`);
    }
    return BigInt(trimmed);
  }
  throw new TypeError(`${fieldName} must be bigint or decimal integer string`);
}

export function parseUint128String(value: bigint | string | number, fieldName: string): string {
  const n = parseBigIntStrict(value, fieldName);
  if (n < 0n || n > MAX_UINT128) {
    throw new RangeError(`${fieldName} out of uint128 bounds [0, 2^128 - 1]`);
  }
  return n.toString(10);
}

export function parsePositiveUint128String(
  value: bigint | string | number,
  fieldName: string,
): string {
  const n = parseBigIntStrict(value, fieldName);
  if (n <= 0n || n > MAX_UINT128) {
    throw new RangeError(`${fieldName} must be in uint128 range [1, 2^128 - 1]`);
  }
  return n.toString(10);
}

export function parseInt64BigInt(value: bigint | string | number, fieldName: string): bigint {
  const n = parseBigIntStrict(value, fieldName);
  if (n < MIN_INT64 || n > MAX_INT64) {
    throw new RangeError(`${fieldName} out of signed int64 bounds`);
  }
  return n;
}

export function parsePositiveInt64(value: bigint | string | number, fieldName: string): bigint {
  const n = parseInt64BigInt(value, fieldName);
  if (n <= 0n) {
    throw new RangeError(`${fieldName} must be > 0`);
  }
  return n;
}

export function parseNonNegativeInt64(value: bigint | string | number, fieldName: string): bigint {
  const n = parseInt64BigInt(value, fieldName);
  if (n < 0n) {
    throw new RangeError(`${fieldName} must be >= 0`);
  }
  return n;
}

export function pgErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function isUniqueViolation(err: unknown): boolean {
  return pgErrorCode(err) === '23505';
}

export function isMutationBlockedError(err: unknown): boolean {
  const code = pgErrorCode(err);
  return code === '23001' || code === 'P0001';
}

export { Pool, type PoolClient, type PoolConfig } from 'pg';
