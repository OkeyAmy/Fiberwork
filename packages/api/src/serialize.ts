import {
  AuthError,
  ConflictError,
  ForbiddenError,
  IdempotencyConflictError,
  InsufficientBalanceError,
  LndRestError,
  MerchantNotFoundError,
  OrderNotFoundError,
  OrderStateError,
  PaymentLinkNotFoundError,
  UnsupportedAssetError,
  ValidationError,
} from '@fiberpay/core';
import type { LndChannel } from '@fiberpay/core';
import {
  isUniqueViolation,
  parsePositiveInt64,
  type MerchantRecord,
  type OrderRecord,
  type SwapOrderRecord,
} from '@fiberpay/db';
import {
  type AssetRegistry,
  type Channel,
  decodeU128Hex,
  FiberRpcError,
} from '@fiberpay/fiber-client';
import QRCode from 'qrcode';
import { ZodError } from 'zod';

const NAIRA_DECIMAL_RE = /^\d+(?:\.\d{1,2})?$/;

export class HttpNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HttpNotFoundError';
  }
}

export function jsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString(10);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map(jsonSafe);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) {
        continue;
      }
      out[k] = jsonSafe(v);
    }
    return out;
  }
  return value;
}

export function sanitizeSwapOrder(
  swapOrder: SwapOrderRecord | null | undefined,
): Record<string, unknown> | null {
  if (!swapOrder) {
    return null;
  }
  const { encryptedPreimage: _redacted, ...rest } = swapOrder;
  return jsonSafe(rest) as Record<string, unknown>;
}

export function sanitizeMerchant(
  merchant: MerchantRecord | null | undefined,
): Omit<MerchantRecord, 'storeKeyHash'> | null {
  if (!merchant) {
    return null;
  }
  const { storeKeyHash: _redacted, ...rest } = merchant;
  return rest;
}

export function sanitizePublicMerchant(
  merchant: MerchantRecord | null | undefined,
): { id: string; slug: string | null; businessName: string; category: string } | null {
  if (!merchant) {
    return null;
  }
  return {
    id: merchant.id,
    slug: merchant.slug,
    businessName: merchant.businessName,
    category: merchant.category,
  };
}

export function validateSafeRedirectUrl(rawUrl: string | null | undefined): string | null {
  if (rawUrl === undefined || rawUrl === null) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError('successUrl must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ValidationError('successUrl must use http:// or https:// protocol');
  }
  return parsed.toString();
}

/**
 * Parses Naira kobo directly or integer/2-decimal-place Naira string/number into integer kobo BigInt.
 * Rejects floating-point rounding ambiguity (>2 decimal places or non-finite values).
 */
export function resolveOrderAmountNgnKobo(input: {
  amountNgnKobo?: string | number | bigint;
  amountNgn?: string | number;
}): bigint {
  if (input.amountNgnKobo !== undefined && input.amountNgnKobo !== null && input.amountNgnKobo !== '') {
    return parsePositiveInt64(input.amountNgnKobo, 'amountNgnKobo');
  }

  if (input.amountNgn !== undefined && input.amountNgn !== null && input.amountNgn !== '') {
    const raw =
      typeof input.amountNgn === 'number'
        ? Number.isFinite(input.amountNgn)
          ? String(input.amountNgn)
          : (() => {
              throw new ValidationError('amountNgn must be a finite positive number');
            })()
        : String(input.amountNgn).trim();

    if (!NAIRA_DECIMAL_RE.test(raw)) {
      throw new ValidationError(
        `amountNgn must be a positive Naira amount with at most 2 decimal places (received ${raw})`,
      );
    }
    const [wholeStr, fracStr = ''] = raw.split('.');
    const kobo = BigInt(wholeStr) * 100n + BigInt(fracStr.padEnd(2, '0'));
    if (kobo <= 0n) {
      throw new ValidationError('amountNgn must be greater than zero');
    }
    return parsePositiveInt64(kobo, 'amountNgnKobo');
  }

  throw new ValidationError('Either amountNgnKobo or amountNgn is required');
}

export async function renderQrPngDataUrl(payload: string | null | undefined): Promise<string | null> {
  const text = payload?.trim();
  if (!text) {
    return null;
  }
  return QRCode.toDataURL(text, {
    width: 320,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#0B1220',
      light: '#FFFFFF',
    },
  });
}

export async function buildOrderQrFields(order: OrderRecord): Promise<{
  qrDataUrl: string | null;
  fiberQrDataUrl: string | null;
  lightningQrDataUrl: string | null;
  checkoutUrl: string;
}> {
  const [fiberQrDataUrl, lightningQrDataUrl] = await Promise.all([
    renderQrPngDataUrl(order.invoiceAddress),
    order.rail === 'LIGHTNING' ? renderQrPngDataUrl(order.lightningInvoice) : Promise.resolve(null),
  ]);
  const qrDataUrl = order.rail === 'LIGHTNING' ? lightningQrDataUrl : fiberQrDataUrl;
  return {
    qrDataUrl,
    fiberQrDataUrl,
    lightningQrDataUrl,
    checkoutUrl: `/pay/${order.id}`,
  };
}

export function formatAssetUnits(amountRaw: string | bigint, decimals = 8): string {
  const amount = typeof amountRaw === 'bigint' ? amountRaw : BigInt(amountRaw);
  const scale = 10n ** BigInt(decimals);
  const whole = amount / scale;
  const frac = amount % scale;
  if (decimals === 0 || frac === 0n) {
    return whole.toString(10);
  }
  const fracStr = frac.toString(10).padStart(decimals, '0').replace(/0+$/, '');
  return `${whole.toString(10)}.${fracStr}`;
}

export function formatKoboAsNaira(koboRaw: string | bigint): string {
  const kobo = typeof koboRaw === 'bigint' ? koboRaw : BigInt(koboRaw);
  const whole = kobo / 100n;
  const rem = (kobo < 0n ? -kobo : kobo) % 100n;
  return `${whole.toString(10)}.${rem.toString(10).padStart(2, '0')}`;
}

export function formatFiberChannel(channel: Channel, assetRegistry: AssetRegistry) {
  const matchedAsset = channel.funding_udt_type_script
    ? assetRegistry.resolveByScript(channel.funding_udt_type_script)
    : assetRegistry.get('CKB');
  const symbol = matchedAsset?.symbol ?? (channel.funding_udt_type_script ? 'UDT' : 'CKB');
  const decimals = matchedAsset?.decimals ?? 8;
  const localBalance = decodeU128Hex(channel.local_balance);
  const remoteBalance = decodeU128Hex(channel.remote_balance);
  const offeredTlcBalance = decodeU128Hex(channel.offered_tlc_balance);
  const receivedTlcBalance = decodeU128Hex(channel.received_tlc_balance);

  return {
    channelId: channel.channel_id,
    channelOutpoint: channel.channel_outpoint,
    peerPubkey: channel.pubkey,
    isPublic: channel.is_public,
    enabled: channel.enabled,
    stateName: channel.state.state_name,
    assetSymbol: symbol,
    decimals,
    localBalance: localBalance.toString(10),
    localBalanceFormatted: formatAssetUnits(localBalance, decimals),
    remoteBalance: remoteBalance.toString(10),
    remoteBalanceFormatted: formatAssetUnits(remoteBalance, decimals),
    offeredTlcBalance: offeredTlcBalance.toString(10),
    receivedTlcBalance: receivedTlcBalance.toString(10),
    fundingUdtTypeScript: channel.funding_udt_type_script ?? null,
  };
}

export function formatLndChannel(channel: LndChannel) {
  return {
    channelPoint: channel.channel_point,
    chanId: channel.chan_id,
    remotePubkey: channel.remote_pubkey,
    active: channel.active,
    capacitySats: channel.capacity,
    localBalanceSats: channel.local_balance,
    remoteBalanceSats: channel.remote_balance,
    unsettledBalanceSats: channel.unsettled_balance ?? '0',
  };
}

export function mapErrorToHttpResponse(err: unknown): {
  statusCode: number;
  body: Record<string, unknown>;
} {
  if (err instanceof ZodError) {
    return {
      statusCode: 400,
      body: {
        error: 'VALIDATION_ERROR',
        message: err.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
        issues: err.issues,
      },
    };
  }

  if (
    err instanceof MerchantNotFoundError ||
    err instanceof OrderNotFoundError ||
    err instanceof PaymentLinkNotFoundError ||
    err instanceof HttpNotFoundError
  ) {
    return {
      statusCode: 404,
      body: {
        error: 'NOT_FOUND',
        message: err.message,
      },
    };
  }

  if (err instanceof AuthError) {
    return {
      statusCode: 401,
      body: {
        error: 'UNAUTHORIZED',
        message: err.message,
      },
    };
  }

  if (err instanceof ForbiddenError) {
    return {
      statusCode: 403,
      body: {
        error: 'FORBIDDEN',
        message: err.message,
      },
    };
  }

  if (err instanceof ConflictError || err instanceof IdempotencyConflictError) {
    return {
      statusCode: 409,
      body: {
        error: 'CONFLICT',
        message: err.message,
      },
    };
  }

  if (err instanceof UnsupportedAssetError) {
    return {
      statusCode: 400,
      body: {
        error: 'UNSUPPORTED_ASSET',
        message: err.message,
      },
    };
  }

  if (err instanceof InsufficientBalanceError) {
    return {
      statusCode: 409,
      body: {
        error: 'INSUFFICIENT_BALANCE',
        message: err.message,
        merchantId: err.merchantId,
        assetSymbol: err.assetSymbol,
        availableBalance: err.availableBalance.toString(10),
        requestedAmount: err.requestedAmount.toString(10),
      },
    };
  }

  if (err instanceof OrderStateError) {
    return {
      statusCode: 409,
      body: {
        error: 'INVALID_ORDER_STATE',
        message: err.message,
      },
    };
  }

  if (err instanceof ValidationError || err instanceof RangeError || err instanceof TypeError) {
    return {
      statusCode: 400,
      body: {
        error: 'VALIDATION_ERROR',
        message: err.message,
      },
    };
  }

  if (err instanceof FiberRpcError || err instanceof LndRestError) {
    return {
      statusCode: 502,
      body: {
        error: 'UPSTREAM_NODE_ERROR',
        message: err.message,
      },
    };
  }

  if (isUniqueViolation(err)) {
    return {
      statusCode: 409,
      body: {
        error: 'CONFLICT',
        message: err instanceof Error ? err.message : 'Unique constraint conflict',
      },
    };
  }

  const msg = err instanceof Error ? err.message : String(err);
  return {
    statusCode: 500,
    body: {
      error: 'INTERNAL_ERROR',
      message: msg,
    },
  };
}
