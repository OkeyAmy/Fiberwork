import {
  convertAssetToNgnKobo,
  MerchantNotFoundError,
  UnsupportedAssetError,
  ValidationError,
} from '@fiberpay/core';
import {
  getAssetBySymbol,
  parsePositiveUint128String,
  withdrawalStatusSchema,
} from '@fiberpay/db';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { formatAssetUnits, formatKoboAsNaira } from '../serialize.js';

const quoteWithdrawalBodySchema = z.object({
  merchantId: z.string().uuid().optional(),
  destinationType: z.enum(['BANK', 'WALLET']).default('BANK'),
  assetSymbol: z
    .string()
    .trim()
    .min(1, 'assetSymbol is required')
    .transform((s) => s.toUpperCase()),
  amountAsset: z.union([z.string(), z.number().int()]),
});

const createWithdrawalBodySchema = z.object({
  merchantId: z.string().uuid('merchantId must be a valid UUID'),
  destinationType: z.enum(['BANK', 'WALLET']),
  assetSymbol: z
    .string()
    .trim()
    .min(1, 'assetSymbol is required')
    .transform((s) => s.toUpperCase()),
  amountAsset: z.union([z.string(), z.number().int()]),
  bankCode: z.string().trim().nullable().optional(),
  bankAccountNumber: z.string().trim().nullable().optional(),
  bankAccountName: z.string().trim().nullable().optional(),
  walletAddress: z.string().trim().nullable().optional(),
});

const listWithdrawalsQuerySchema = z.object({
  merchantId: z.string().uuid('merchantId query parameter must be a valid UUID'),
  status: withdrawalStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export async function registerWithdrawalRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.post('/api/withdrawals/quote', async (request) => {
    const body = quoteWithdrawalBodySchema.parse(request.body);
    const amountAssetStr = parsePositiveUint128String(body.amountAsset, 'amountAsset');
    const amountAsset = BigInt(amountAssetStr);

    const asset = await getAssetBySymbol(ctx.pool, body.assetSymbol);
    if (!asset || !asset.enabled) {
      throw new UnsupportedAssetError(body.assetSymbol);
    }

    if (body.destinationType === 'WALLET') {
      return {
        destinationType: 'WALLET',
        assetSymbol: asset.symbol,
        amountAsset: amountAssetStr,
        amountAssetFormatted: formatAssetUnits(amountAsset, asset.decimals),
        grossAmountNgnKobo: null,
        stampDutyNgnKobo: 0n,
        vatNgnKobo: 0n,
        netAmountNgnKobo: null,
        executionMode: ctx.config.ckbPayoutPrivateKey ? 'LIVE' : 'DRY_RUN',
        network: ctx.ckbPayoutClient.network,
      };
    }

    let grossKobo: bigint;
    try {
      grossKobo = convertAssetToNgnKobo(asset.symbol, amountAsset, ctx.rates, asset.decimals);
    } catch (err) {
      throw new ValidationError(err instanceof Error ? err.message : String(err));
    }
    if (grossKobo <= 0n) {
      throw new ValidationError('Withdrawal amount is too small to quote at least 1 kobo');
    }

    const quote = await ctx.offRampGateway.quoteNairaPayout({
      amountNgnKobo: grossKobo,
      assetSymbol: asset.symbol,
      amountAsset,
    });

    return {
      destinationType: 'BANK',
      assetSymbol: asset.symbol,
      amountAsset: amountAssetStr,
      amountAssetFormatted: formatAssetUnits(amountAsset, asset.decimals),
      grossAmountNgnKobo: quote.grossAmountNgnKobo,
      stampDutyNgnKobo: quote.stampDutyNgnKobo,
      vatNgnKobo: quote.vatNgnKobo,
      netAmountNgnKobo: quote.netAmountNgnKobo,
      stampDutyBps: 150,
      vatBps: 0,
      circularRef: 'NRS-2026-21',
      providerName: ctx.offRampGateway.providerName,
      executionMode: ctx.offRampGateway.executionMode,
      formatted: {
        grossNgn: formatKoboAsNaira(quote.grossAmountNgnKobo),
        stampDutyNgn: formatKoboAsNaira(quote.stampDutyNgnKobo),
        vatNgn: formatKoboAsNaira(quote.vatNgnKobo),
        netNgn: formatKoboAsNaira(quote.netAmountNgnKobo),
      },
    };
  });

  app.post('/api/withdrawals', async (request, reply) => {
    const body = createWithdrawalBodySchema.parse(request.body);
    const amountAssetStr = parsePositiveUint128String(body.amountAsset, 'amountAsset');
    const withdrawal = await ctx.withdrawalService.requestWithdrawal({
      merchantId: body.merchantId,
      destinationType: body.destinationType,
      assetSymbol: body.assetSymbol,
      amountAsset: amountAssetStr,
      bankCode: body.bankCode,
      bankAccountNumber: body.bankAccountNumber,
      bankAccountName: body.bankAccountName,
      walletAddress: body.walletAddress,
    });
    return reply.code(201).send({ withdrawal });
  });

  app.get('/api/withdrawals', async (request) => {
    const query = listWithdrawalsQuerySchema.parse(request.query);
    const merchant = await ctx.merchantService.getMerchant(query.merchantId);
    if (!merchant) {
      throw new MerchantNotFoundError(query.merchantId);
    }
    const withdrawals = await ctx.withdrawalService.listMerchantWithdrawals(query.merchantId, {
      status: query.status,
      limit: query.limit,
      offset: query.offset,
    });
    return { withdrawals };
  });
}
