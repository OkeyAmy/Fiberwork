import { IdempotencyConflictError, OrderNotFoundError } from '@fiberpay/core';
import {
  findOrderByIdempotencyKey,
  getAssetBySymbol,
  listAssets,
  type OrderRecord,
} from '@fiberpay/db';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import {
  buildOrderQrFields,
  formatAssetUnits,
  formatKoboAsNaira,
  resolveOrderAmountNgnKobo,
  sanitizeSwapOrder,
  validateSafeRedirectUrl,
} from '../serialize.js';
import { extractBearerToken } from './auth.js';

const sessionParamsSchema = z.object({
  id: z.string().uuid('Expected valid checkout session UUID'),
});

const createCheckoutSessionBodySchema = z.object({
  amountNgn: z.union([z.string(), z.number()]).optional(),
  amountNgnKobo: z.union([z.string(), z.number().int()]).optional(),
  assetSymbol: z
    .string()
    .trim()
    .min(1)
    .transform((s) => s.toUpperCase())
    .default('RUSD'),
  rail: z.enum(['FIBER', 'LIGHTNING']).default('FIBER'),
  externalOrderRef: z.string().trim().max(128).optional(),
  successUrl: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().trim().max(128).optional(),
});

async function requireStoreMerchant(ctx: AppContext, request: FastifyRequest) {
  const token = extractBearerToken(request) ?? '';
  return ctx.authService.authenticateStoreKey(token);
}

async function serializeCheckoutSession(
  ctx: AppContext,
  order: OrderRecord,
) {
  const [qrFields, asset, swapOrder] = await Promise.all([
    buildOrderQrFields(order),
    getAssetBySymbol(ctx.pool, order.assetSymbol),
    ctx.swapHub && order.rail === 'LIGHTNING'
      ? ctx.swapHub.getSwapOrder(order.id)
      : Promise.resolve(null),
  ]);
  const decimals = asset?.decimals ?? 8;

  return {
    id: order.id,
    merchantId: order.merchantId,
    status: order.status,
    rail: order.rail,
    assetSymbol: order.assetSymbol,
    amountNgnKobo: order.amountNgnKobo,
    expectedAmount: order.expectedAmount,
    paymentHash: order.paymentHash,
    invoiceAddress: order.invoiceAddress,
    lightningInvoice: order.lightningInvoice,
    checkoutUrl: qrFields.checkoutUrl,
    qrDataUrl: qrFields.qrDataUrl,
    fiberQrDataUrl: qrFields.fiberQrDataUrl,
    lightningQrDataUrl: qrFields.lightningQrDataUrl,
    externalOrderRef: order.externalOrderRef,
    successUrl: order.successUrl,
    swapOrder: sanitizeSwapOrder(swapOrder),
    expiresAt: order.expiresAt,
    settledAt: order.settledAt,
    createdAt: order.createdAt,
    formatted: {
      amountNgn: formatKoboAsNaira(order.amountNgnKobo),
      expectedAmount: formatAssetUnits(order.expectedAmount, decimals),
      decimals,
    },
  };
}

export async function registerCheckoutV1Routes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.post('/api/v1/checkout/sessions', async (request, reply) => {
    const merchant = await requireStoreMerchant(ctx, request);
    const body = createCheckoutSessionBodySchema.parse(request.body);
    const amountNgnKobo = resolveOrderAmountNgnKobo({
      amountNgnKobo: body.amountNgnKobo,
      amountNgn: body.amountNgn,
    });

    const headerIdem = request.headers['idempotency-key'];
    const idempotencyKey =
      body.idempotencyKey?.trim() ||
      (typeof headerIdem === 'string' ? headerIdem.trim() : '') ||
      null;

    if (idempotencyKey) {
      const existing = await findOrderByIdempotencyKey(ctx.pool, merchant.id, idempotencyKey);
      if (existing) {
        if (
          existing.amountNgnKobo !== amountNgnKobo ||
          existing.assetSymbol !== body.assetSymbol ||
          existing.rail !== body.rail
        ) {
          throw new IdempotencyConflictError(idempotencyKey);
        }
        const session = await serializeCheckoutSession(ctx, existing);
        return reply.code(200).send({
          session,
          idempotentReplay: true,
        });
      }
    }

    const safeSuccessUrl = validateSafeRedirectUrl(body.successUrl ?? merchant.successUrl ?? null);

    const order = await ctx.orderService.createOrder({
      merchantId: merchant.id,
      channel: 'LINK',
      amountNgnKobo,
      assetSymbol: body.assetSymbol,
      rail: body.rail,
      externalOrderRef: body.externalOrderRef ?? null,
      successUrl: safeSuccessUrl,
      idempotencyKey,
    });

    const swapOrder =
      ctx.swapHub && order.rail === 'LIGHTNING' ? await ctx.swapHub.getSwapOrder(order.id) : null;
    ctx.eventBus.publishOrderUpdate({ order, verification: null, swapOrder });

    const session = await serializeCheckoutSession(ctx, order);
    return reply.code(201).send({
      session,
      idempotentReplay: false,
    });
  });

  app.get('/api/v1/checkout/sessions/:id', async (request) => {
    const merchant = await requireStoreMerchant(ctx, request);
    const { id } = sessionParamsSchema.parse(request.params);
    const order = await ctx.orderService.getOrder(id);
    if (!order || order.merchantId !== merchant.id) {
      throw new OrderNotFoundError(id);
    }
    const session = await serializeCheckoutSession(ctx, order);
    return { session };
  });

  app.get('/api/v1/rates', async () => {
    const assets = await listAssets(ctx.pool, { enabledOnly: true });
    return {
      rates: ctx.rates,
      fees: {
        fiberFeeBps: 0,
        lightningSpreadBps: {
          min: 30,
          max: 50,
          default: ctx.config.lightningSwapSpreadBps,
        },
      },
      nrs: {
        stampDutyBps: 150,
        vatBps: 0,
        circularRef: 'NRS-2026-21',
      },
      assets: assets.map((a) => ({
        symbol: a.symbol,
        name: a.name,
        decimals: a.decimals,
        enabled: a.enabled,
      })),
    };
  });
}
