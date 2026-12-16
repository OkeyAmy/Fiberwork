import { AuthError, convertAssetToNgnKobo, MerchantNotFoundError } from '@fiberpay/core';
import { getAssetBySymbol, listAssets } from '@fiberpay/db';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { formatAssetUnits, formatKoboAsNaira, sanitizeMerchant } from '../serialize.js';
import { optionalAuthSession } from './auth.js';

const uuidParamsSchema = z.object({
  id: z.string().uuid('Expected valid merchant UUID'),
});

const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const createMerchantBodySchema = z.object({
  businessName: z.string().trim().min(1, 'businessName is required').max(140),
  category: z.string().trim().min(1).max(80).default('General Retail'),
  bankCode: z.string().trim().nullable().optional(),
  bankAccountNumber: z.string().trim().nullable().optional(),
  bankAccountName: z.string().trim().nullable().optional(),
  walletAddress: z.string().trim().nullable().optional(),
  kybStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']).optional(),
});

const updatePayoutProfileBodySchema = z
  .object({
    businessName: z.string().trim().min(1).max(140).optional(),
    category: z.string().trim().min(1).max(80).optional(),
    bankCode: z.string().trim().nullable().optional(),
    bankAccountNumber: z.string().trim().nullable().optional(),
    bankAccountName: z.string().trim().nullable().optional(),
    walletAddress: z.string().trim().nullable().optional(),
    kybStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']).optional(),
  })
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one payout profile field must be provided',
  });

export async function registerMerchantRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post('/api/merchants', async (request, reply) => {
    const body = createMerchantBodySchema.parse(request.body);
    const auth = await optionalAuthSession(ctx, request);
    const merchant = await ctx.merchantService.registerMerchant({
      ...body,
      ownerUserId: auth?.user.id ?? null,
    });
    return reply.code(201).send({ merchant: sanitizeMerchant(merchant) });
  });

  app.get('/api/merchants', async (request) => {
    const query = paginationQuerySchema.parse(request.query);
    const merchants = await ctx.merchantService.listMerchants(query);
    return { merchants: merchants.map((m) => sanitizeMerchant(m)) };
  });

  app.get('/api/merchants/:id', async (request) => {
    const { id } = uuidParamsSchema.parse(request.params);
    const merchant = await ctx.merchantService.getMerchant(id);
    if (!merchant) {
      throw new MerchantNotFoundError(id);
    }
    return { merchant: sanitizeMerchant(merchant) };
  });

  app.patch('/api/merchants/:id/payout-profile', async (request) => {
    const { id } = uuidParamsSchema.parse(request.params);
    const body = updatePayoutProfileBodySchema.parse(request.body);
    const merchant = await ctx.merchantService.updatePayoutProfile(id, body);
    return { merchant: sanitizeMerchant(merchant) };
  });

  app.post('/api/merchants/:id/store-key', async (request, reply) => {
    const { id } = uuidParamsSchema.parse(request.params);
    const existing = await ctx.merchantService.getMerchant(id);
    if (!existing) {
      throw new MerchantNotFoundError(id);
    }
    const auth = await optionalAuthSession(ctx, request);
    if (auth && existing.ownerUserId && existing.ownerUserId !== auth.user.id) {
      throw new AuthError('You do not own this store');
    }
    const issued = await ctx.authService.issueStoreKey(id);
    return reply.code(201).send({
      storeKey: issued.storeKey,
      storeKeyPrefix: issued.prefix,
      merchant: sanitizeMerchant(issued.merchant),
    });
  });

  app.get('/api/merchants/:id/ledger', async (request) => {
    const { id } = uuidParamsSchema.parse(request.params);
    const query = paginationQuerySchema
      .extend({
        assetSymbol: z
          .string()
          .trim()
          .min(1)
          .transform((v) => v.toUpperCase())
          .optional(),
        type: z.enum(['CREDIT', 'WITHDRAWAL']).optional(),
      })
      .parse(request.query);

    const entries = await ctx.ledgerService.getMerchantLedger(id, query);
    return { merchantId: id, entries };
  });

  app.get('/api/merchants/:id/balance', async (request) => {
    const { id } = uuidParamsSchema.parse(request.params);
    const query = z
      .object({
        assetSymbol: z
          .string()
          .trim()
          .min(1)
          .transform((v) => v.toUpperCase())
          .optional(),
      })
      .parse(request.query);

    const [rawBalances, dbAssets] = await Promise.all([
      ctx.ledgerService.getMerchantBalances(id, query),
      query.assetSymbol
        ? getAssetBySymbol(ctx.pool, query.assetSymbol).then((a) => (a ? [a] : []))
        : listAssets(ctx.pool, { enabledOnly: true }),
    ]);

    const assetMap = new Map(dbAssets.map((a) => [a.symbol, a]));
    const balanceBySymbol = new Map(rawBalances.map((b) => [b.assetSymbol, b]));
    const symbols = query.assetSymbol
      ? [query.assetSymbol]
      : Array.from(new Set([...assetMap.keys(), ...balanceBySymbol.keys()]));

    const balances = symbols.map((symbol) => {
      const row = balanceBySymbol.get(symbol) ?? {
        assetSymbol: symbol,
        creditedTotal: '0',
        withdrawnTotal: '0',
        swapFeeTotal: '0',
        availableBalance: '0',
      };
      const decimals = assetMap.get(symbol)?.decimals ?? 8;
      const available = BigInt(row.availableBalance);
      let estimatedNgnKobo = '0';
      if (available > 0n && (symbol === 'CKB' || symbol === 'RUSD')) {
        estimatedNgnKobo = convertAssetToNgnKobo(symbol, available, ctx.rates, decimals).toString(
          10,
        );
      }

      return {
        ...row,
        decimals,
        creditedTotalFormatted: formatAssetUnits(row.creditedTotal, decimals),
        withdrawnTotalFormatted: formatAssetUnits(row.withdrawnTotal, decimals),
        swapFeeTotalFormatted: formatAssetUnits(row.swapFeeTotal, decimals),
        availableBalanceFormatted: formatAssetUnits(row.availableBalance, decimals),
        estimatedNgnKobo,
        estimatedNgnFormatted: formatKoboAsNaira(estimatedNgnKobo),
      };
    });

    return { merchantId: id, balances };
  });
}
