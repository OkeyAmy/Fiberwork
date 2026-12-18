import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CkbPayoutNetwork, Currency, HexString } from '@fiberpay/fiber-client';
import { z } from 'zod';

const HTTP_URL_RE = /^https?:\/\/.+$/i;
const POSTGRES_URL_RE = /^postgres(?:ql)?:\/\/.+$/i;
const BYTES32_HEX_RE = /^0x[0-9a-fA-F]{64}$/;

export interface ApiConfig {
  host: string;
  port: number;
  appOrigin?: string;
  trustProxy: boolean;
  databaseUrl: string;
  ckbRpcUrl: string;
  ckbNetwork: CkbPayoutNetwork;
  ckbPayoutPrivateKey?: HexString;
  fiberRpcUrl: string;
  fiberPayerRpcUrl?: string;
  fiberRpcToken?: string;
  fiberPayerRpcToken?: string;
  fiberCurrency: Currency;
  lndHubRestUrl?: string;
  lndCustomerRestUrl?: string;
  lndMacaroonHex?: string;
  lndCustomerMacaroonHex?: string;
  lightningSwapSpreadBps: number;
  swapPreimageSecret: string;
  vaspApiUrl?: string;
  vaspApiKey?: string;
  adminApiKey?: string;
  pollerIntervalMs: number;
  enableDevnetCustomerWallet: boolean;
  serveLegacyUi: boolean;
  envFilePath: string | null;
}

function findDotEnvPath(explicitPath?: string): string | null {
  if (explicitPath) {
    return existsSync(explicitPath) ? explicitPath : null;
  }

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '..', '.env'),
    path.resolve(process.cwd(), '..', '..', '.env'),
    path.resolve(moduleDir, '..', '..', '.env'),
    path.resolve(moduleDir, '..', '..', '..', '.env'),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Loads `.env` into target env only for keys that are not already defined.
 * Existing process.env keys always take precedence.
 */
export function loadDotEnvIfPresent(
  env: Record<string, string | undefined> = process.env,
  explicitPath?: string,
): string | null {
  const envPath = findDotEnvPath(explicitPath);
  if (!envPath) {
    return null;
  }

  const raw = readFileSync(envPath, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    if (env[key] !== undefined) {
      continue;
    }
    env[key] = stripQuotes(line.slice(eqIdx + 1));
  }

  return envPath;
}

function optionalNonEmpty(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

const configSchema = z.object({
  host: z.string().trim().min(1),
  port: z.coerce.number().int().min(0).max(65535),
  appOrigin: z
    .string()
    .trim()
    .regex(HTTP_URL_RE, 'APP_ORIGIN must be an http(s) URL')
    .transform((v) => v.replace(/\/+$/, ''))
    .optional(),
  trustProxy: z.boolean(),
  databaseUrl: z.string().trim().regex(POSTGRES_URL_RE, 'DATABASE_URL must be a postgres:// URL'),
  ckbRpcUrl: z.string().trim().regex(HTTP_URL_RE, 'CKB_RPC_URL must be an http(s) URL'),
  ckbNetwork: z.enum(['devnet', 'testnet', 'mainnet']),
  ckbPayoutPrivateKey: z
    .string()
    .regex(BYTES32_HEX_RE, 'CKB_PAYOUT_PRIVATE_KEY must be a 32-byte 0x hex string')
    .transform((v) => v.toLowerCase() as HexString)
    .optional(),
  fiberRpcUrl: z.string().trim().regex(HTTP_URL_RE, 'FIBER_RPC_URL must be an http(s) URL'),
  fiberPayerRpcUrl: z
    .string()
    .trim()
    .regex(HTTP_URL_RE, 'FIBER_PAYER_RPC_URL must be an http(s) URL')
    .optional(),
  fiberRpcToken: z.string().trim().min(1).optional(),
  fiberPayerRpcToken: z.string().trim().min(1).optional(),
  fiberCurrency: z.enum(['Fibd', 'Fibt', 'Fibb']),
  lndHubRestUrl: z
    .string()
    .trim()
    .regex(HTTP_URL_RE, 'LND_HUB_REST_URL must be an http(s) URL')
    .optional(),
  lndCustomerRestUrl: z
    .string()
    .trim()
    .regex(HTTP_URL_RE, 'LND_CUSTOMER_REST_URL must be an http(s) URL')
    .optional(),
  lndMacaroonHex: z.string().trim().min(1).optional(),
  lndCustomerMacaroonHex: z.string().trim().min(1).optional(),
  lightningSwapSpreadBps: z.coerce
    .number()
    .int()
    .min(30, 'LIGHTNING_SWAP_SPREAD_BPS must be between 30 and 50')
    .max(50, 'LIGHTNING_SWAP_SPREAD_BPS must be between 30 and 50'),
  swapPreimageSecret: z.string().trim(),
  vaspApiUrl: z.string().trim().regex(HTTP_URL_RE, 'VASP_API_URL must be an http(s) URL').optional(),
  vaspApiKey: z.string().trim().min(1).optional(),
  adminApiKey: z.string().trim().min(16, 'ADMIN_API_KEY must be at least 16 characters').optional(),
  pollerIntervalMs: z.coerce.number().int().min(200).max(60_000),
  enableDevnetCustomerWallet: z.boolean(),
  serveLegacyUi: z.boolean(),
});

function parseBooleanEnv(raw: string | undefined, defaultValue: boolean): boolean {
  const val = optionalNonEmpty(raw)?.toLowerCase();
  if (!val) {
    return defaultValue;
  }
  if (val === 'true' || val === '1' || val === 'yes') {
    return true;
  }
  if (val === 'false' || val === '0' || val === 'no') {
    return false;
  }
  throw new Error(`Invalid boolean env value: ${raw}`);
}

export function loadApiConfig(options?: {
  env?: Record<string, string | undefined>;
  envFilePath?: string;
}): ApiConfig {
  const env = options?.env ?? process.env;
  const envFilePath = loadDotEnvIfPresent(env, options?.envFilePath);

  const ckbNetwork = optionalNonEmpty(env.CKB_NETWORK) ?? optionalNonEmpty(env.FIBER_NETWORK) ?? 'devnet';
  const isDevnet = ckbNetwork === 'devnet';

  const parsed = configSchema.parse({
    host: optionalNonEmpty(env.HOST) ?? '::',
    port: optionalNonEmpty(env.PORT) ?? '3001',
    appOrigin: optionalNonEmpty(env.APP_ORIGIN),
    trustProxy: parseBooleanEnv(env.TRUST_PROXY, true),
    databaseUrl:
      optionalNonEmpty(env.DATABASE_URL) ?? 'postgres://fiberpay:fiberpay@127.0.0.1:5432/fiberpay',
    ckbRpcUrl: optionalNonEmpty(env.CKB_RPC_URL) ?? 'http://127.0.0.1:8114',
    ckbNetwork,
    ckbPayoutPrivateKey: optionalNonEmpty(env.CKB_PAYOUT_PRIVATE_KEY),
    fiberRpcUrl: optionalNonEmpty(env.FIBER_RPC_URL) ?? 'http://127.0.0.1:8227',
    fiberPayerRpcUrl:
      optionalNonEmpty(env.FIBER_PAYER_RPC_URL) ?? (isDevnet ? 'http://127.0.0.1:8237' : undefined),
    fiberRpcToken: optionalNonEmpty(env.FIBER_RPC_TOKEN),
    fiberPayerRpcToken: optionalNonEmpty(env.FIBER_PAYER_RPC_TOKEN),
    fiberCurrency:
      optionalNonEmpty(env.FIBER_CURRENCY) ??
      (ckbNetwork === 'mainnet' ? 'Fibb' : ckbNetwork === 'testnet' ? 'Fibt' : 'Fibd'),
    lndHubRestUrl:
      optionalNonEmpty(env.LND_HUB_REST_URL) ??
      optionalNonEmpty(env.LND_REST_URL) ??
      (isDevnet ? 'http://127.0.0.1:18080' : undefined),
    lndCustomerRestUrl:
      optionalNonEmpty(env.LND_CUSTOMER_REST_URL) ??
      (isDevnet ? 'http://127.0.0.1:18082' : undefined),
    lndMacaroonHex: optionalNonEmpty(env.LND_MACAROON_HEX),
    lndCustomerMacaroonHex: optionalNonEmpty(env.LND_CUSTOMER_MACAROON_HEX),
    lightningSwapSpreadBps: optionalNonEmpty(env.LIGHTNING_SWAP_SPREAD_BPS) ?? '40',
    swapPreimageSecret: env.SWAP_PREIMAGE_SECRET ?? '',
    vaspApiUrl: optionalNonEmpty(env.VASP_API_URL),
    vaspApiKey: optionalNonEmpty(env.VASP_API_KEY),
    adminApiKey: optionalNonEmpty(env.ADMIN_API_KEY),
    pollerIntervalMs: optionalNonEmpty(env.ORDER_POLLER_INTERVAL_MS) ?? '1500',
    enableDevnetCustomerWallet: parseBooleanEnv(env.ENABLE_DEVNET_CUSTOMER_WALLET, isDevnet),
    serveLegacyUi: parseBooleanEnv(env.SERVE_LEGACY_UI, ckbNetwork !== 'mainnet'),
  });

  if (parsed.lndHubRestUrl && parsed.swapPreimageSecret.length < 8) {
    throw new Error(
      'SWAP_PREIMAGE_SECRET (at least 8 characters) is required when LND_HUB_REST_URL is configured',
    );
  }

  const effectiveSecret =
    parsed.swapPreimageSecret.length >= 8
      ? parsed.swapPreimageSecret
      : randomBytes(16).toString('hex');

  if (
    (parsed.vaspApiUrl && !parsed.vaspApiKey) ||
    (!parsed.vaspApiUrl && parsed.vaspApiKey)
  ) {
    throw new Error('Both VASP_API_URL and VASP_API_KEY must be set together for LIVE VASP mode');
  }

  return {
    ...parsed,
    swapPreimageSecret: effectiveSecret,
    envFilePath,
  };
}
