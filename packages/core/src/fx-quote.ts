import { MAX_UINT128, parsePositiveInt64, type OrderChannel, type OrderRail } from '@fiberpay/db';

export const DEFAULT_NGN_PER_USD = 1600n;
export const DEFAULT_CKB_USD_MICRO = 10_000n; // $0.01 per CKB
export const DEFAULT_RUSD_USD_MICRO = 1_000_000n; // $1.00 per RUSD
export const DEFAULT_BTC_USD = 95_000n; // $95,000 per BTC

export const DEFAULT_LIGHTNING_SPREAD_BPS = 40;
export const MIN_LIGHTNING_SPREAD_BPS = 30;
export const MAX_LIGHTNING_SPREAD_BPS = 50;

export const QR_EXPIRY_SECONDS = 15 * 60;
export const LINK_EXPIRY_SECONDS = 30 * 60;

const MICRO_USD_PER_USD = 1_000_000n;
const KOBO_PER_NGN = 100n;
const SATS_PER_BTC = 100_000_000n;
const BPS_DENOMINATOR = 10_000n;
const POSITIVE_INT_RE = /^\d+$/;

export interface FxRatesConfig {
  ngnPerUsd: bigint;
  ckbUsdMicro: bigint;
  rusdUsdMicro: bigint;
  btcUsd: bigint;
  /** Optional per-symbol USD price in micro-USD (1 USD = 1_000_000) for custom whitelisted UDTs. */
  assetUsdMicroMap?: Record<string, bigint>;
}

const USD_STABLECOIN_SYMBOLS = new Set(['RUSD', 'USDI', 'USDT', 'USDC']);

export interface QuoteOrderInput {
  amountNgnKobo: bigint | string;
  assetSymbol: string;
  rail: OrderRail;
  swapSpreadBps?: number;
  channel: OrderChannel;
  decimals?: number;
  rates?: FxRatesConfig;
  now?: Date;
}

export interface OrderQuote {
  amountNgnKobo: bigint;
  assetSymbol: string;
  rail: OrderRail;
  channel: OrderChannel;
  swapSpreadBps: number;
  expectedAmountAsset: bigint;
  amountSats: bigint;
  feeSats: bigint;
  swapFeeAsset: bigint;
  fxRateNgnPerUnit: string;
  expirySeconds: number;
  expiresAt: Date;
}

function parsePositiveEnvBigInt(raw: string | undefined, fallback: bigint, name: string): bigint {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) {
    throw new RangeError(`${name} must be a positive integer string (received ${raw})`);
  }
  const parsed = BigInt(trimmed);
  if (parsed <= 0n) {
    throw new RangeError(`${name} must be greater than zero`);
  }
  return parsed;
}

function assertPositiveBigInt(value: bigint, name: string): bigint {
  if (typeof value !== 'bigint' || value <= 0n) {
    throw new RangeError(`${name} must be a positive bigint`);
  }
  return value;
}

function validateRates(rates: FxRatesConfig): FxRatesConfig {
  assertPositiveBigInt(rates.ngnPerUsd, 'rates.ngnPerUsd');
  assertPositiveBigInt(rates.ckbUsdMicro, 'rates.ckbUsdMicro');
  assertPositiveBigInt(rates.rusdUsdMicro, 'rates.rusdUsdMicro');
  assertPositiveBigInt(rates.btcUsd, 'rates.btcUsd');
  return rates;
}

function validateDecimals(decimals: number): number {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new RangeError(`decimals must be an integer in [0, 18] (received ${decimals})`);
  }
  return decimals;
}

export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new RangeError('denominator must be > 0');
  }
  if (numerator < 0n) {
    throw new RangeError('numerator must be >= 0');
  }
  if (numerator === 0n) {
    return 0n;
  }
  return (numerator + denominator - 1n) / denominator;
}

function parseAssetUsdMicroJson(raw: string | undefined): Record<string, bigint> | undefined {
  if (!raw || !raw.trim()) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RangeError('ASSET_USD_MICRO_JSON must be valid JSON object mapping symbol -> positive integer micro-USD');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RangeError('ASSET_USD_MICRO_JSON must be a JSON object');
  }
  const out: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    const sym = k.trim().toUpperCase();
    if (!sym) continue;
    const strVal = typeof v === 'number' && Number.isInteger(v) ? String(v) : typeof v === 'string' ? v.trim() : '';
    if (!POSITIVE_INT_RE.test(strVal)) {
      throw new RangeError(`ASSET_USD_MICRO_JSON[${sym}] must be a positive integer string`);
    }
    const big = BigInt(strVal);
    if (big <= 0n) {
      throw new RangeError(`ASSET_USD_MICRO_JSON[${sym}] must be greater than zero`);
    }
    out[sym] = big;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function loadFxRatesConfig(
  env: Record<string, string | undefined> = process.env,
): FxRatesConfig {
  const assetUsdMicroMap = parseAssetUsdMicroJson(env.ASSET_USD_MICRO_JSON);
  if (env.USDI_USD_MICRO && env.USDI_USD_MICRO.trim() !== '') {
    const usdiVal = parsePositiveEnvBigInt(env.USDI_USD_MICRO, DEFAULT_RUSD_USD_MICRO, 'USDI_USD_MICRO');
    return {
      ngnPerUsd: parsePositiveEnvBigInt(env.NGN_PER_USD, DEFAULT_NGN_PER_USD, 'NGN_PER_USD'),
      ckbUsdMicro: parsePositiveEnvBigInt(env.CKB_USD_MICRO, DEFAULT_CKB_USD_MICRO, 'CKB_USD_MICRO'),
      rusdUsdMicro: parsePositiveEnvBigInt(
        env.RUSD_USD_MICRO,
        DEFAULT_RUSD_USD_MICRO,
        'RUSD_USD_MICRO',
      ),
      btcUsd: parsePositiveEnvBigInt(env.BTC_USD, DEFAULT_BTC_USD, 'BTC_USD'),
      assetUsdMicroMap: { ...assetUsdMicroMap, USDI: usdiVal },
    };
  }
  return {
    ngnPerUsd: parsePositiveEnvBigInt(env.NGN_PER_USD, DEFAULT_NGN_PER_USD, 'NGN_PER_USD'),
    ckbUsdMicro: parsePositiveEnvBigInt(env.CKB_USD_MICRO, DEFAULT_CKB_USD_MICRO, 'CKB_USD_MICRO'),
    rusdUsdMicro: parsePositiveEnvBigInt(
      env.RUSD_USD_MICRO,
      DEFAULT_RUSD_USD_MICRO,
      'RUSD_USD_MICRO',
    ),
    btcUsd: parsePositiveEnvBigInt(env.BTC_USD, DEFAULT_BTC_USD, 'BTC_USD'),
    ...(assetUsdMicroMap ? { assetUsdMicroMap } : {}),
  };
}

export function assertValidLightningSpreadBps(swapSpreadBps: number): number {
  if (
    !Number.isInteger(swapSpreadBps) ||
    swapSpreadBps < MIN_LIGHTNING_SPREAD_BPS ||
    swapSpreadBps > MAX_LIGHTNING_SPREAD_BPS
  ) {
    throw new RangeError(
      `Lightning swapSpreadBps must be an integer in [${MIN_LIGHTNING_SPREAD_BPS}, ${MAX_LIGHTNING_SPREAD_BPS}] (received ${swapSpreadBps})`,
    );
  }
  return swapSpreadBps;
}

export function resolveDefaultLightningSpreadBps(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.LIGHTNING_SWAP_SPREAD_BPS;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_LIGHTNING_SPREAD_BPS;
  }
  const trimmed = raw.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) {
    throw new RangeError(`LIGHTNING_SWAP_SPREAD_BPS must be an integer in [30, 50] (received ${raw})`);
  }
  return assertValidLightningSpreadBps(Number(trimmed));
}

export function getAssetUsdMicro(assetSymbol: string, rates: FxRatesConfig): bigint {
  const symbol = assetSymbol.trim().toUpperCase();
  const custom = rates.assetUsdMicroMap?.[symbol];
  if (custom !== undefined) {
    return assertPositiveBigInt(custom, `rates.assetUsdMicroMap.${symbol}`);
  }
  if (symbol === 'CKB') {
    return assertPositiveBigInt(rates.ckbUsdMicro, 'rates.ckbUsdMicro');
  }
  if (USD_STABLECOIN_SYMBOLS.has(symbol)) {
    return assertPositiveBigInt(rates.rusdUsdMicro, 'rates.rusdUsdMicro');
  }
  throw new Error(`Unsupported asset symbol for FX quote: ${assetSymbol}`);
}

export function isAssetQuotable(assetSymbol: string, rates: FxRatesConfig): boolean {
  try {
    getAssetUsdMicro(assetSymbol, rates);
    return true;
  } catch {
    return false;
  }
}

/**
 * Formats NGN per 1 whole asset unit to 8 decimal places (NUMERIC(24,8)) using pure BigInt math.
 * 1 whole asset unit = assetUsdMicro / 10^6 USD = (assetUsdMicro * ngnPerUsd) / 10^6 NGN.
 * Scaled by 10^8: assetUsdMicro * ngnPerUsd * 100.
 */
export function formatFxRateNgnPerUnit(assetUsdMicro: bigint, ngnPerUsd: bigint): string {
  assertPositiveBigInt(assetUsdMicro, 'assetUsdMicro');
  assertPositiveBigInt(ngnPerUsd, 'ngnPerUsd');
  const scaled8 = assetUsdMicro * ngnPerUsd * 100n;
  const scale = 100_000_000n;
  const whole = scaled8 / scale;
  const frac = scaled8 % scale;
  return `${whole.toString(10)}.${frac.toString(10).padStart(8, '0')}`;
}

export function computeSwapFeeAsset(
  expectedAmountAsset: bigint,
  rail: OrderRail,
  swapSpreadBps: number,
): bigint {
  assertPositiveBigInt(expectedAmountAsset, 'expectedAmountAsset');
  if (rail === 'FIBER') {
    if (swapSpreadBps !== 0) {
      throw new RangeError(`FIBER rail requires swapSpreadBps = 0 (received ${swapSpreadBps})`);
    }
    return 0n;
  }
  assertValidLightningSpreadBps(swapSpreadBps);
  return ceilDiv(expectedAmountAsset * BigInt(swapSpreadBps), BPS_DENOMINATOR);
}

export function quoteOrder(input: QuoteOrderInput): OrderQuote {
  const amountNgnKobo = parsePositiveInt64(input.amountNgnKobo, 'amountNgnKobo');
  const symbol = input.assetSymbol.trim().toUpperCase();
  const decimals = validateDecimals(input.decimals ?? 8);
  const rates = validateRates(input.rates ?? loadFxRatesConfig());
  const now = input.now ?? new Date();
  if (Number.isNaN(now.getTime())) {
    throw new RangeError('now must be a valid Date');
  }

  let swapSpreadBps: number;
  if (input.rail === 'FIBER') {
    if (input.swapSpreadBps !== undefined && input.swapSpreadBps !== 0) {
      throw new RangeError(
        `FIBER rail enforces strict 0% collection fee (swapSpreadBps must be 0, received ${input.swapSpreadBps})`,
      );
    }
    swapSpreadBps = 0;
  } else if (input.rail === 'LIGHTNING') {
    swapSpreadBps =
      input.swapSpreadBps !== undefined
        ? assertValidLightningSpreadBps(input.swapSpreadBps)
        : resolveDefaultLightningSpreadBps();
  } else {
    throw new RangeError(`Unsupported order rail: ${String(input.rail)}`);
  }

  const assetUsdMicro = getAssetUsdMicro(symbol, rates);
  const baseUnitScale = 10n ** BigInt(decimals);
  // amountNgnKobo / (KOBO_PER_NGN * ngnPerUsd) USD = amountNgnKobo * MICRO_USD_PER_USD / (KOBO_PER_NGN * ngnPerUsd) micro-USD
  // expectedAmountAsset = ceil(amountMicroUsd * baseUnitScale / assetUsdMicro)
  // Using MICRO_USD_PER_USD / KOBO_PER_NGN = 10_000n avoids premature truncation.
  const koboToMicroRatio = MICRO_USD_PER_USD / KOBO_PER_NGN;
  const expectedAmountAsset = ceilDiv(
    amountNgnKobo * baseUnitScale * koboToMicroRatio,
    rates.ngnPerUsd * assetUsdMicro,
  );
  if (expectedAmountAsset <= 0n || expectedAmountAsset > MAX_UINT128) {
    throw new RangeError(`Quoted expectedAmountAsset out of uint128 bounds: ${expectedAmountAsset}`);
  }

  const swapFeeAsset = computeSwapFeeAsset(expectedAmountAsset, input.rail, swapSpreadBps);

  let amountSats = 0n;
  let feeSats = 0n;
  if (input.rail === 'LIGHTNING') {
    // baseSats = ceil(amountNgnKobo * SATS_PER_BTC / (btcUsd * ngnPerUsd * KOBO_PER_NGN))
    const satsScale = SATS_PER_BTC / KOBO_PER_NGN;
    const baseSats = ceilDiv(amountNgnKobo * satsScale, rates.btcUsd * rates.ngnPerUsd);
    feeSats = ceilDiv(baseSats * BigInt(swapSpreadBps), BPS_DENOMINATOR);
    amountSats = baseSats + feeSats;
  }

  const expirySeconds =
    input.channel === 'QR'
      ? QR_EXPIRY_SECONDS
      : input.channel === 'LINK'
        ? LINK_EXPIRY_SECONDS
        : (() => {
            throw new RangeError(`Unsupported order channel: ${String(input.channel)}`);
          })();

  return {
    amountNgnKobo,
    assetSymbol: symbol,
    rail: input.rail,
    channel: input.channel,
    swapSpreadBps,
    expectedAmountAsset,
    amountSats,
    feeSats,
    swapFeeAsset,
    fxRateNgnPerUnit: formatFxRateNgnPerUnit(assetUsdMicro, rates.ngnPerUsd),
    expirySeconds,
    expiresAt: new Date(now.getTime() + expirySeconds * 1000),
  };
}

/**
 * Converts an integer base-unit asset amount into integer Naira kobo using floor division.
 */
export function convertAssetToNgnKobo(
  assetSymbol: string,
  amountAsset: bigint,
  rates: FxRatesConfig = loadFxRatesConfig(),
  decimals = 8,
): bigint {
  assertPositiveBigInt(amountAsset, 'amountAsset');
  validateRates(rates);
  const validDecimals = validateDecimals(decimals);
  const assetUsdMicro = getAssetUsdMicro(assetSymbol, rates);
  const baseUnitScale = 10n ** BigInt(validDecimals);
  const koboToMicroRatio = MICRO_USD_PER_USD / KOBO_PER_NGN;

  return (amountAsset * assetUsdMicro * rates.ngnPerUsd) / (baseUnitScale * koboToMicroRatio);
}
