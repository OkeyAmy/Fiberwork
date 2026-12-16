import { PaymentLinkNotFoundError, ValidationError } from '@fiberpay/core';
import { getAssetBySymbol, listAssets, type PaymentLinkRecord } from '@fiberpay/db';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import {
  buildOrderQrFields,
  formatAssetUnits,
  formatKoboAsNaira,
  renderQrPngDataUrl,
  resolveOrderAmountNgnKobo,
  sanitizePublicMerchant,
  sanitizeSwapOrder,
  validateSafeRedirectUrl,
} from '../serialize.js';
import { optionalAuthSession, requireMerchantOwner } from './auth.js';

const slugParamsSchema = z.object({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{2,63}$/, 'Expected valid payment link slug'),
});

const createPaymentLinkBodySchema = z.object({
  merchantId: z.string().uuid('merchantId must be a valid UUID'),
  title: z.string().trim().min(1, 'title is required').max(120),
  description: z.string().trim().max(280).nullable().optional(),
  amountNgn: z.union([z.string(), z.number()]).nullable().optional(),
  amountNgnKobo: z.union([z.string(), z.number().int()]).nullable().optional(),
  assetSymbol: z
    .string()
    .trim()
    .min(1)
    .transform((s) => s.toUpperCase())
    .default('RUSD'),
  defaultRail: z.enum(['FIBER', 'LIGHTNING']).default('FIBER'),
  slug: z.string().trim().optional(),
  successUrl: z.string().trim().max(500).nullable().optional(),
});

const patchPaymentLinkBodySchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(280).nullable().optional(),
    amountNgn: z.union([z.string(), z.number()]).nullable().optional(),
    amountNgnKobo: z.union([z.string(), z.number().int()]).nullable().optional(),
    assetSymbol: z
      .string()
      .trim()
      .min(1)
      .transform((s) => s.toUpperCase())
      .optional(),
    defaultRail: z.enum(['FIBER', 'LIGHTNING']).optional(),
    active: z.boolean().optional(),
    successUrl: z.string().trim().max(500).nullable().optional(),
  })
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one payment link field must be provided',
  });

const linkCheckoutBodySchema = z.object({
  amountNgn: z.union([z.string(), z.number()]).optional(),
  amountNgnKobo: z.union([z.string(), z.number().int()]).optional(),
  rail: z.enum(['FIBER', 'LIGHTNING']).optional(),
  idempotencyKey: z.string().trim().max(128).optional(),
});

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SAFE_HOST_HEADER_RE = /^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;

export function resolveRequestOrigin(request: FastifyRequest, appOrigin?: string): string {
  if (appOrigin) {
    return appOrigin.replace(/\/+$/, '');
  }
  const fwdProto = request.headers['x-forwarded-proto'];
  const rawProto =
    typeof fwdProto === 'string' && fwdProto.trim()
      ? fwdProto.split(',')[0].trim().toLowerCase()
      : (request.protocol || 'http').toLowerCase();
  const proto = rawProto === 'https' ? 'https' : 'http';
  const hostHeader = request.headers.host;
  if (typeof hostHeader === 'string') {
    const cleanHost = hostHeader.trim();
    if (cleanHost && SAFE_HOST_HEADER_RE.test(cleanHost)) {
      return `${proto}://${cleanHost}`;
    }
  }
  return 'http://127.0.0.1:3001';
}

export async function serializePaymentLinkBundle(link: PaymentLinkRecord, origin: string) {
  const sharePath = `/s/${link.slug}`;
  const shareUrl = `${origin}${sharePath}`;
  const printQrPath = `/print/${link.slug}`;
  const printQrUrl = `${origin}${printQrPath}`;
  const qrDataUrl = await renderQrPngDataUrl(shareUrl);
  const embedHtml = `<a href="${escapeHtml(shareUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;background:#0b1220;color:#ffffff;padding:12px 20px;border-radius:10px;font-family:sans-serif;font-weight:700;text-decoration:none;">Pay ${escapeHtml(link.title)} with FiberPay</a>`;

  return {
    sharePath,
    shareUrl,
    printQrPath,
    printQrUrl,
    qrDataUrl,
    embedHtml,
    formatted: {
      amountNgn:
        link.amountNgnKobo !== null ? formatKoboAsNaira(link.amountNgnKobo) : 'Open amount',
    },
  };
}

function resolveOptionalAmountKobo(body: {
  amountNgn?: string | number | null;
  amountNgnKobo?: string | number | null;
}): bigint | null | undefined {
  const hasNgn = body.amountNgn !== undefined;
  const hasKobo = body.amountNgnKobo !== undefined;
  if (!hasNgn && !hasKobo) {
    return undefined;
  }
  const ngnEmpty = body.amountNgn === undefined || body.amountNgn === null || body.amountNgn === '';
  const koboEmpty =
    body.amountNgnKobo === undefined || body.amountNgnKobo === null || body.amountNgnKobo === '';
  if (ngnEmpty && koboEmpty) {
    return null;
  }
  return resolveOrderAmountNgnKobo({
    amountNgn: ngnEmpty ? undefined : (body.amountNgn as string | number),
    amountNgnKobo: koboEmpty ? undefined : (body.amountNgnKobo as string | number),
  });
}

export async function registerPaymentLinkRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.post('/api/payment-links', async (request, reply) => {
    const body = createPaymentLinkBodySchema.parse(request.body);
    await requireMerchantOwner(ctx, request, body.merchantId);
    const parsedAmount = resolveOptionalAmountKobo(body);
    const safeSuccessUrl = validateSafeRedirectUrl(body.successUrl);

    const paymentLink = await ctx.paymentLinkService.createPaymentLink({
      merchantId: body.merchantId,
      title: body.title,
      description: body.description ?? null,
      amountNgnKobo: parsedAmount ?? null,
      assetSymbol: body.assetSymbol,
      defaultRail: body.defaultRail,
      slug: body.slug,
      successUrl: safeSuccessUrl,
    });

    const bundle = await serializePaymentLinkBundle(
      paymentLink,
      resolveRequestOrigin(request, ctx.config.appOrigin),
    );
    return reply.code(201).send({
      paymentLink,
      ...bundle,
    });
  });

  app.get('/api/payment-links', async (request) => {
    const query = z
      .object({
        merchantId: z.string().uuid('merchantId query parameter must be a valid UUID'),
        limit: z.coerce.number().int().min(1).max(200).optional(),
        offset: z.coerce.number().int().min(0).optional(),
      })
      .parse(request.query);
    await requireMerchantOwner(ctx, request, query.merchantId);

    const links = await ctx.paymentLinkService.listMerchantPaymentLinks(query.merchantId, {
      limit: query.limit,
      offset: query.offset,
    });
    const origin = resolveRequestOrigin(request, ctx.config.appOrigin);
    const enriched = await Promise.all(
      links.map(async (link) => ({
        ...link,
        ...(await serializePaymentLinkBundle(link, origin)),
      })),
    );
    return { paymentLinks: enriched };
  });

  app.get('/api/payment-links/:slug', async (request) => {
    const { slug } = slugParamsSchema.parse(request.params);
    const link = await ctx.paymentLinkService.getPaymentLinkBySlug(slug);
    if (!link) {
      throw new PaymentLinkNotFoundError(slug);
    }

    const [merchant, assets, bundle] = await Promise.all([
      ctx.merchantService.getMerchant(link.merchantId),
      listAssets(ctx.pool, { enabledOnly: true }),
      serializePaymentLinkBundle(link, resolveRequestOrigin(request, ctx.config.appOrigin)),
    ]);

    return {
      paymentLink: link,
      merchant: sanitizePublicMerchant(merchant),
      ...bundle,
      assets,
      rates: ctx.rates,
    };
  });

  app.patch('/api/payment-links/:slug', async (request) => {
    const { slug } = slugParamsSchema.parse(request.params);
    const existing = await ctx.paymentLinkService.getPaymentLinkBySlug(slug);
    if (!existing) {
      throw new PaymentLinkNotFoundError(slug);
    }
    await requireMerchantOwner(ctx, request, existing.merchantId);
    const body = patchPaymentLinkBodySchema.parse(request.body);
    const parsedAmount = resolveOptionalAmountKobo(body);
    const safeSuccessUrl =
      body.successUrl === undefined ? undefined : validateSafeRedirectUrl(body.successUrl);

    const updated = await ctx.paymentLinkService.updatePaymentLink(slug, {
      title: body.title,
      description: body.description,
      amountNgnKobo: parsedAmount,
      assetSymbol: body.assetSymbol,
      defaultRail: body.defaultRail,
      active: body.active,
      successUrl: safeSuccessUrl,
    });

    const bundle = await serializePaymentLinkBundle(
      updated,
      resolveRequestOrigin(request, ctx.config.appOrigin),
    );
    return {
      paymentLink: updated,
      ...bundle,
    };
  });

  app.post('/api/payment-links/:slug/checkout', async (request, reply) => {
    const { slug } = slugParamsSchema.parse(request.params);
    const body = linkCheckoutBodySchema.parse(request.body ?? {});

    let amountNgnKobo: bigint | null = null;
    if (body.amountNgn !== undefined || body.amountNgnKobo !== undefined) {
      amountNgnKobo = resolveOrderAmountNgnKobo({
        amountNgn: body.amountNgn,
        amountNgnKobo: body.amountNgnKobo,
      });
    }

    const headerIdem = request.headers['idempotency-key'];
    const idempotencyKey =
      body.idempotencyKey?.trim() ||
      (typeof headerIdem === 'string' ? headerIdem.trim() : '') ||
      null;

    const auth = await optionalAuthSession(ctx, request);

    const link = await ctx.paymentLinkService.getPaymentLinkBySlug(slug);
    if (!link) {
      throw new PaymentLinkNotFoundError(slug);
    }

    const order = await ctx.paymentLinkService.createOrderFromPaymentLink(slug, {
      amountNgnKobo,
      rail: body.rail,
      payerUserId: auth?.user.id ?? null,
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
      merchant: sanitizePublicMerchant(merchant),
      paymentLink: link,
      swapOrder: sanitizeSwapOrder(swapOrder),
      ...qrFields,
      formatted: {
        amountNgn: formatKoboAsNaira(order.amountNgnKobo),
        expectedAmount: formatAssetUnits(order.expectedAmount, decimals),
        decimals,
      },
    });
  });

  app.get('/print/:slug', async (request, reply) => {
    const { slug } = slugParamsSchema.parse(request.params);
    const link = await ctx.paymentLinkService.getPaymentLinkBySlug(slug);
    if (!link) {
      throw new PaymentLinkNotFoundError(slug);
    }
    const merchant = await ctx.merchantService.getMerchant(link.merchantId);
    if (!merchant) {
      throw new ValidationError(`Merchant missing for payment link ${slug}`);
    }

    const origin = resolveRequestOrigin(request, ctx.config.appOrigin);
    const shareUrl = `${origin}/s/${link.slug}`;
    const qrDataUrl = await renderQrPngDataUrl(shareUrl);
    const priceLabel =
      link.amountNgnKobo !== null
        ? `₦${formatKoboAsNaira(link.amountNgnKobo)}`
        : 'Scan & Enter Any Amount';
    const railsText = ctx.swapHub
      ? `1. Scan QR · 2. Enter total for your purchase · 3. Pay with Fiber (${link.assetSymbol} · 0% Fee) or Bitcoin Lightning`
      : `1. Scan QR · 2. Enter total for your purchase · 3. Pay with Fiber (${link.assetSymbol} · 0% Fee)`;

    const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Print Counter QR — ${escapeHtml(merchant.businessName)}</title>
    <style>
      * { box-sizing: border-box; }
      body {
        margin: 0;
        padding: 24px 16px;
        background: #f1f5f9;
        color: #0b1220;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 16px;
      }
      .toolbar {
        display: flex;
        gap: 10px;
      }
      .btn {
        border: 1px solid #cbd5e1;
        border-radius: 10px;
        padding: 10px 16px;
        font-size: 0.92rem;
        font-weight: 700;
        cursor: pointer;
        text-decoration: none;
      }
      .btn-primary {
        background: #0b1220;
        color: #ffffff;
        border-color: #0b1220;
      }
      .btn-secondary {
        background: #ffffff;
        color: #0b1220;
      }
      .stand-card {
        width: 100%;
        max-width: 420px;
        background: #ffffff;
        border: 3px solid #0b1220;
        border-radius: 22px;
        padding: 28px 24px;
        text-align: center;
        box-shadow: 0 12px 30px rgba(15, 23, 42, 0.1);
      }
      .brand-pill {
        display: inline-block;
        background: #0b1220;
        color: #ffffff;
        padding: 5px 14px;
        border-radius: 999px;
        font-size: 0.78rem;
        font-weight: 800;
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }
      h1 {
        margin: 14px 0 4px;
        font-size: 1.55rem;
        font-weight: 900;
      }
      .link-title {
        font-size: 1.05rem;
        font-weight: 700;
        color: #334155;
      }
      .link-desc {
        margin-top: 4px;
        font-size: 0.86rem;
        color: #64748b;
      }
      .price-tag {
        margin: 16px 0 10px;
        font-size: 1.4rem;
        font-weight: 900;
        color: #0f766e;
      }
      .qr-frame {
        margin: 12px auto;
        padding: 14px;
        background: #ffffff;
        border: 2px solid #0b1220;
        border-radius: 16px;
        width: fit-content;
      }
      .qr-frame img {
        display: block;
        width: 260px;
        height: 260px;
        image-rendering: pixelated;
      }
      .rails {
        margin-top: 12px;
        font-size: 0.85rem;
        font-weight: 700;
        color: #0f172a;
      }
      .url {
        margin-top: 8px;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 0.75rem;
        color: #475569;
        word-break: break-all;
      }
      @media print {
        body {
          background: #ffffff;
          padding: 0;
        }
        .toolbar {
          display: none !important;
        }
        .stand-card {
          box-shadow: none;
          margin: 24px auto;
        }
      }
    </style>
  </head>
  <body>
    <div class="toolbar">
      <button type="button" class="btn btn-primary" onclick="window.print()">Print Counter QR</button>
      <a class="btn btn-secondary" href="${escapeHtml(shareUrl)}">Open Checkout Link</a>
    </div>
    <article class="stand-card">
      <div class="brand-pill">FiberPay · Scan to Pay</div>
      <h1>${escapeHtml(merchant.businessName)}</h1>
      <div class="link-title">${escapeHtml(link.title)}</div>
      ${link.description ? `<div class="link-desc">${escapeHtml(link.description)}</div>` : ''}
      <div class="price-tag">${escapeHtml(priceLabel)}</div>
      <div class="qr-frame">
        ${qrDataUrl ? `<img src="${qrDataUrl}" alt="Scan to pay ${escapeHtml(merchant.businessName)}" />` : ''}
      </div>
      <div class="rails">${escapeHtml(railsText)}</div>
      <div class="url">${escapeHtml(shareUrl)}</div>
    </article>
  </body>
</html>`;

    return reply.type('text/html; charset=utf-8').send(html);
  });
}
