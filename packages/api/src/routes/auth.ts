import { timingSafeEqual } from 'node:crypto';
import { AuthError, ForbiddenError, MerchantNotFoundError } from '@fiberpay/core';
import type { MerchantRecord } from '@fiberpay/db';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { sanitizeMerchant } from '../serialize.js';
import { resolveRequestOrigin, serializePaymentLinkBundle } from './payment-links.js';

const walletChallengeBodySchema = z.object({
  evmAddress: z.string().trim().nullable().optional(),
  walletPubkey: z.string().trim().nullable().optional(),
  walletAddress: z.string().trim().nullable().optional(),
});

const connectWalletBodySchema = z.object({
  walletAddress: z.string().trim().nullable().optional(),
  walletPubkey: z.string().trim().nullable().optional(),
  evmAddress: z.string().trim().nullable().optional(),
  walletProvider: z.string().trim().max(64).nullable().optional(),
  nonce: z.string().trim().min(16).max(128).nullable().optional(),
  message: z.string().max(1000).nullable().optional(),
  signature: z.string().trim().max(300).nullable().optional(),
});

const walletLoginBodySchema = z.object({
  walletAddress: z.string().trim().nullable().optional(),
  walletPubkey: z.string().trim().nullable().optional(),
  evmAddress: z.string().trim().nullable().optional(),
  walletProvider: z.string().trim().max(64).nullable().optional(),
  nonce: z.string().trim().min(16).max(128).nullable().optional(),
  message: z.string().max(1000).nullable().optional(),
  signature: z.string().trim().max(300).nullable().optional(),
  role: z.enum(['CUSTOMER', 'MERCHANT', 'BOTH']).default('BOTH'),
  displayName: z.string().trim().max(120).nullable().optional(),
  shopName: z.string().trim().max(140).nullable().optional(),
  category: z.string().trim().max(80).nullable().optional(),
});

export function extractBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header || typeof header !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export async function optionalAuthSession(ctx: AppContext, request: FastifyRequest) {
  const token = extractBearerToken(request);
  if (!token || !token.startsWith('fp_sess_')) {
    return null;
  }
  try {
    return await ctx.authService.authenticateSession(token);
  } catch {
    return null;
  }
}

export async function requireAuthSession(ctx: AppContext, request: FastifyRequest) {
  const token = extractBearerToken(request);
  if (!token) {
    throw new AuthError('Authentication token required');
  }
  return ctx.authService.authenticateSession(token);
}

export async function requireMerchantOwner(
  ctx: AppContext,
  request: FastifyRequest,
  merchantId: string,
): Promise<{
  auth: Awaited<ReturnType<typeof requireAuthSession>>;
  merchant: MerchantRecord;
}> {
  const auth = await requireAuthSession(ctx, request);
  const merchant = await ctx.merchantService.getMerchant(merchantId);
  if (!merchant) {
    throw new MerchantNotFoundError(merchantId);
  }
  if (!merchant.ownerUserId || merchant.ownerUserId !== auth.user.id) {
    throw new ForbiddenError('You do not own this merchant');
  }
  return { auth, merchant };
}

export function requireAdminApiKey(ctx: AppContext, request: FastifyRequest): void {
  const expected = ctx.config.adminApiKey;
  if (!expected) {
    throw new ForbiddenError('Admin asset management is disabled (ADMIN_API_KEY not configured)');
  }
  const provided = extractBearerToken(request);
  if (!provided) {
    throw new AuthError('Admin bearer token required');
  }
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    throw new ForbiddenError('Invalid admin credentials');
  }
}

export async function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post('/api/auth/challenge', async (request, reply) => {
    const body = walletChallengeBodySchema.parse(request.body ?? {});
    const origin = resolveRequestOrigin(request, ctx.config.appOrigin);
    const challenge = await ctx.authService.createWalletChallenge({
      evmAddress: body.evmAddress,
      walletPubkey: body.walletPubkey,
      walletAddress: body.walletAddress,
      origin,
    });
    return reply.code(201).send(challenge);
  });

  app.post('/api/auth/wallet-login', async (request, reply) => {
    const body = walletLoginBodySchema.parse(request.body ?? {});
    const result = await ctx.authService.signInWithWallet(body);
    const origin = resolveRequestOrigin(request, ctx.config.appOrigin);
    const storeQrLink = result.storeQrLink
      ? {
          ...result.storeQrLink,
          ...(await serializePaymentLinkBundle(result.storeQrLink, origin)),
        }
      : null;
    return reply.code(result.isNewUser ? 201 : 200).send({
      token: result.token,
      user: result.user,
      merchant: sanitizeMerchant(result.merchant),
      merchants: result.merchants.map((m) => sanitizeMerchant(m)),
      storeQrLink,
      isNewUser: result.isNewUser,
    });
  });

  app.post('/api/auth/logout', async (request) => {
    const token = extractBearerToken(request);
    const revoked = token ? await ctx.authService.logout(token) : false;
    return { ok: true, revoked };
  });

  app.get('/api/auth/me', async (request) => {
    const auth = await requireAuthSession(ctx, request);
    const recentCustomerOrders = await ctx.orderService.listPayerOrders(auth.user.id, { limit: 25 });
    return {
      user: auth.user,
      merchants: auth.merchants.map((m) => sanitizeMerchant(m)),
      recentCustomerOrders,
    };
  });

  app.post('/api/auth/connect-wallet', async (request) => {
    const auth = await requireAuthSession(ctx, request);
    const body = connectWalletBodySchema.parse(request.body ?? {});
    const result = await ctx.authService.connectWallet(auth.user.id, body);
    return {
      user: result.user,
      merchants: result.merchants.map((m) => sanitizeMerchant(m)),
    };
  });

  app.post('/api/auth/disconnect-wallet', async (request) => {
    const auth = await requireAuthSession(ctx, request);
    const result = await ctx.authService.disconnectWallet(auth.user.id);
    return {
      user: result.user,
      merchants: result.merchants.map((m) => sanitizeMerchant(m)),
    };
  });
}
