import { OrderNotFoundError } from '@fiberpay/core';
import { getAssetBySymbol, listVerificationEventsByOrder, orderStatusSchema } from '@fiberpay/db';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import {
  buildOrderQrFields,
  formatAssetUnits,
  formatKoboAsNaira,
  jsonSafe,
  resolveOrderAmountNgnKobo,
  sanitizeMerchant,
  sanitizePublicMerchant,
  sanitizeSwapOrder,
  validateSafeRedirectUrl,
} from '../serialize.js';
import type { OrderSseEvent } from '../sse.js';
import { requireAuthSession, requireMerchantOwner } from './auth.js';

const uuidParamsSchema = z.object({
  id: z.string().uuid('Expected valid order UUID'),
});

const createOrderBodySchema = z.object({
  merchantId: z.string().uuid('Expected valid merchantId UUID'),
  channel: z.enum(['QR', 'LINK']).default('QR'),
  amountNgnKobo: z.union([z.string(), z.number().int()]).optional(),
  amountNgn: z.union([z.string(), z.number()]).optional(),
  assetSymbol: z
    .string()
    .trim()
    .min(1, 'assetSymbol is required')
    .transform((s) => s.toUpperCase()),
  rail: z.enum(['FIBER', 'LIGHTNING']).default('FIBER'),
  externalOrderRef: z.string().trim().max(128).optional(),
  successUrl: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().trim().max(128).optional(),
});

const listOrdersQuerySchema = z.object({
  merchantId: z.string().uuid('merchantId query parameter must be a valid UUID'),
  status: orderStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const payerOrdersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export async function registerOrderRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  // Payments the signed-in user made as a payer (a company paying freelancers),
  // each with the public profile of the payee it went to.
  app.get('/api/payer/orders', async (request) => {
    const auth = await requireAuthSession(ctx, request);
    const query = payerOrdersQuerySchema.parse(request.query);
    const orders = await ctx.orderService.listPayerOrders(auth.user.id, {
      limit: query.limit,
      offset: query.offset,
    });
    const merchantIds = [...new Set(orders.map((o) => o.merchantId))];
    const merchants = await Promise.all(
      merchantIds.map((id) => ctx.merchantService.getMerchant(id)),
    );
    const payees = new Map(
      merchants
        .filter((m): m is NonNullable<typeof m> => m !== null)
        .map((m) => [m.id, sanitizePublicMerchant(m)]),
    );
    return {
      orders: orders.map((order) => ({ ...order, payee: payees.get(order.merchantId) ?? null })),
      limit: query.limit,
      offset: query.offset,
    };
  });

  app.post('/api/orders', async (request, reply) => {
    const body = createOrderBodySchema.parse(request.body);
    const { auth } = await requireMerchantOwner(ctx, request, body.merchantId);
    const amountNgnKobo = resolveOrderAmountNgnKobo({
      amountNgnKobo: body.amountNgnKobo,
      amountNgn: body.amountNgn,
    });
    const safeSuccessUrl = validateSafeRedirectUrl(body.successUrl);

    const headerIdem = request.headers['idempotency-key'];
    const idempotencyKey =
      body.idempotencyKey?.trim() ||
      (typeof headerIdem === 'string' ? headerIdem.trim() : '') ||
      null;

    const order = await ctx.orderService.createOrder({
      merchantId: body.merchantId,
      channel: body.channel,
      amountNgnKobo,
      assetSymbol: body.assetSymbol,
      rail: body.rail,
      swapSpreadBps: body.rail === 'LIGHTNING' ? ctx.config.lightningSwapSpreadBps : undefined,
      payerUserId: auth.user.id,
      externalOrderRef: body.externalOrderRef ?? null,
      successUrl: safeSuccessUrl,
      idempotencyKey,
    });

    const [qrFields, merchant, asset, swapOrder] = await Promise.all([
      buildOrderQrFields(order),
      ctx.merchantService.getMerchant(order.merchantId),
      getAssetBySymbol(ctx.pool, order.assetSymbol),
      ctx.swapHub && order.rail === 'LIGHTNING'
        ? ctx.swapHub.getSwapOrder(order.id)
        : Promise.resolve(null),
    ]);

    ctx.eventBus.publishOrderUpdate({ order, verification: null, swapOrder });

    const decimals = asset?.decimals ?? 8;
    return reply.code(201).send({
      order,
      merchant: sanitizeMerchant(merchant),
      swapOrder: sanitizeSwapOrder(swapOrder),
      ...qrFields,
      formatted: {
        amountNgn: formatKoboAsNaira(order.amountNgnKobo),
        expectedAmount: formatAssetUnits(order.expectedAmount, decimals),
        decimals,
      },
    });
  });

  app.get('/api/orders', async (request) => {
    const query = listOrdersQuerySchema.parse(request.query);
    await requireMerchantOwner(ctx, request, query.merchantId);
    const orders = await ctx.orderService.listMerchantOrders(query.merchantId, {
      status: query.status,
      limit: query.limit,
      offset: query.offset,
    });
    return { orders };
  });

  app.get('/api/orders/:id', async (request) => {
    const { id } = uuidParamsSchema.parse(request.params);
    const order = await ctx.orderService.getOrder(id);
    if (!order) {
      throw new OrderNotFoundError(id);
    }

    const [merchant, verificationEvents, swapOrder, qrFields, asset] = await Promise.all([
      ctx.merchantService.getMerchant(order.merchantId),
      listVerificationEventsByOrder(ctx.pool, order.id),
      ctx.swapHub && order.rail === 'LIGHTNING'
        ? ctx.swapHub.getSwapOrder(order.id)
        : Promise.resolve(null),
      buildOrderQrFields(order),
      getAssetBySymbol(ctx.pool, order.assetSymbol),
    ]);

    const decimals = asset?.decimals ?? 8;
    return {
      order,
      merchant: sanitizePublicMerchant(merchant),
      verificationEvents,
      swapOrder: sanitizeSwapOrder(swapOrder),
      ...qrFields,
      formatted: {
        amountNgn: formatKoboAsNaira(order.amountNgnKobo),
        expectedAmount: formatAssetUnits(order.expectedAmount, decimals),
        decimals,
      },
    };
  });

  app.post('/api/orders/:id/verify', async (request) => {
    const { id } = uuidParamsSchema.parse(request.params);
    const existing = await ctx.orderService.getOrder(id);
    if (!existing) {
      throw new OrderNotFoundError(id);
    }

    if (ctx.swapHub && existing.rail === 'LIGHTNING' && existing.status === 'PENDING' && existing.paymentHash) {
      await ctx.swapHub.advanceSwap(existing.id);
    }

    const verification = await ctx.verifier.verifyOrder(existing.id);
    const swapOrder =
      ctx.swapHub && existing.rail === 'LIGHTNING'
        ? await ctx.swapHub.getSwapOrder(existing.id)
        : null;

    ctx.eventBus.publishOrderUpdate({
      order: verification.order,
      verification,
      swapOrder,
    });

    return {
      verification,
      order: verification.order,
      swapOrder: sanitizeSwapOrder(swapOrder),
    };
  });

  app.post('/api/orders/:id/cancel', async (request) => {
    const { id } = uuidParamsSchema.parse(request.params);
    const existing = await ctx.orderService.getOrder(id);
    if (!existing) {
      throw new OrderNotFoundError(id);
    }
    await requireMerchantOwner(ctx, request, existing.merchantId);
    const order = await ctx.orderService.cancelOrder(id);
    const swapOrder =
      ctx.swapHub && order.rail === 'LIGHTNING' ? await ctx.swapHub.getSwapOrder(order.id) : null;

    ctx.eventBus.publishOrderUpdate({
      order,
      verification: null,
      swapOrder,
    });

    return {
      order,
      swapOrder: sanitizeSwapOrder(swapOrder),
    };
  });

  app.get('/api/orders/:id/events', async (request, reply) => {
    const { id } = uuidParamsSchema.parse(request.params);
    const order = await ctx.orderService.getOrder(id);
    if (!order) {
      throw new OrderNotFoundError(id);
    }

    const swapOrder =
      ctx.swapHub && order.rail === 'LIGHTNING' ? await ctx.swapHub.getSwapOrder(order.id) : null;

    reply.hijack();
    const res = reply.raw;
    const reqOrigin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
    const sseHeaders: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    };
    if (reqOrigin && ctx.isOriginAllowed(reqOrigin)) {
      sseHeaders['Access-Control-Allow-Origin'] = reqOrigin;
      sseHeaders.Vary = 'Origin';
    }
    res.writeHead(200, sseHeaders);
    res.flushHeaders?.();

    const writeEvent = (event: OrderSseEvent) => {
      if (res.writableEnded || res.destroyed) {
        return;
      }
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    const unregisterStream = ctx.eventBus.registerStream(res);
    const unsubscribe = ctx.eventBus.subscribe(order.id, writeEvent);

    writeEvent({
      type: 'order_update',
      timestamp: new Date().toISOString(),
      order: jsonSafe(order) as Record<string, unknown>,
      verification: null,
      swapOrder: sanitizeSwapOrder(swapOrder),
    });

    const pingTimer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`: ping ${Date.now()}\n\n`);
      }
    }, 15_000);
    pingTimer.unref();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      clearInterval(pingTimer);
      unsubscribe();
      unregisterStream();
    };

    request.raw.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  });
}
