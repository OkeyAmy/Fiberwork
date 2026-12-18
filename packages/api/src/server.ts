import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import {
  AuthService,
  createLndCustomerClientFromEnv,
  createLndHubClientFromEnv,
  createOffRampAdapterFromEnv,
  CrossChainSwapHub,
  LedgerService,
  loadFxRatesConfig,
  MerchantService,
  OrderService,
  PaymentLinkService,
  StrictOrderVerifier,
  WithdrawalService,
} from '@fiberpay/core';
import { createDbPool, runMigrations, type Pool } from '@fiberpay/db';
import { CkbL1PayoutClient, FiberRpcClient } from '@fiberpay/fiber-client';
import Fastify, { type FastifyInstance } from 'fastify';
import { loadApiConfig, type ApiConfig } from './config.js';
import { syncAssetRegistryFromDb, type AppContext } from './context.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerCheckoutV1Routes } from './routes/checkout-v1.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerMerchantRoutes } from './routes/merchants.js';
import { registerOrderRoutes } from './routes/orders.js';
import { registerPaymentLinkRoutes } from './routes/payment-links.js';
import { registerWalletRoutes } from './routes/wallet.js';
import { registerWithdrawalRoutes } from './routes/withdrawals.js';
import { jsonSafe, mapErrorToHttpResponse } from './serialize.js';
import { OrderBackgroundPoller, OrderEventBus } from './sse.js';

export type FiberPayApp = FastifyInstance & {
  ctx: AppContext;
};

export interface BuildAppOptions {
  config?: ApiConfig;
  pool?: Pool;
  runMigrationsOnStart?: boolean;
  enablePoller?: boolean;
  logger?: boolean;
}

function resolvePublicDir(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, '../public'),
    path.resolve(moduleDir, '../../public'),
    path.resolve(process.cwd(), 'packages/api/public'),
    path.resolve(process.cwd(), 'public'),
  ];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  throw new Error(`Unable to locate packages/api/public directory from ${moduleDir}`);
}

function resolveFiberJsDistDir(): string {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('@nervosnetwork/fiber-js');
  const distDir = path.dirname(entry);
  if (!existsSync(path.join(distDir, 'index.js'))) {
    throw new Error(`Resolved @nervosnetwork/fiber-js dist missing index.js at ${distDir}`);
  }
  return distDir;
}

function isWasmIsolatedUiPath(rawUrl: string): boolean {
  const pathname = rawUrl.split('?', 1)[0] ?? '/';
  return (
    pathname === '/' ||
    pathname === '/index.html' ||
    pathname === '/styles.css' ||
    pathname === '/app.js' ||
    pathname === '/pay' ||
    pathname.startsWith('/pay/') ||
    pathname === '/s' ||
    pathname.startsWith('/s/') ||
    pathname === '/link' ||
    pathname.startsWith('/link/') ||
    pathname.startsWith('/vendor/') ||
    pathname.startsWith('/assets/')
  );
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FiberPayApp> {
  const config = options.config ?? loadApiConfig();
  const ownsPool = !options.pool;
  const pool = options.pool ?? createDbPool(config.databaseUrl);

  try {
    if (options.runMigrationsOnStart ?? false) {
      await runMigrations(pool);
    }

    const ckbPayoutClient = new CkbL1PayoutClient({
      network: config.ckbNetwork,
      rpcUrl: config.ckbRpcUrl,
      privateKey: config.ckbPayoutPrivateKey,
    });

    await syncAssetRegistryFromDb(pool, ckbPayoutClient);

    const fiberHub = new FiberRpcClient({
      rpcUrl: config.fiberRpcUrl,
      authToken: config.fiberRpcToken,
      timeoutMs: 25_000,
    });
    const fiberPayer = config.fiberPayerRpcUrl
      ? new FiberRpcClient({
          rpcUrl: config.fiberPayerRpcUrl,
          authToken: config.fiberPayerRpcToken,
          timeoutMs: 25_000,
        })
      : undefined;
    const lndHub = config.lndHubRestUrl
      ? createLndHubClientFromEnv({
          LND_HUB_REST_URL: config.lndHubRestUrl,
          LND_MACAROON_HEX: config.lndMacaroonHex,
        })
      : undefined;
    const lndCustomer = config.lndCustomerRestUrl
      ? createLndCustomerClientFromEnv({
          LND_CUSTOMER_REST_URL: config.lndCustomerRestUrl,
          LND_CUSTOMER_MACAROON_HEX: config.lndCustomerMacaroonHex,
          LND_MACAROON_HEX: config.lndMacaroonHex,
        })
      : undefined;

    const offRampGateway = createOffRampAdapterFromEnv({
      VASP_API_URL: config.vaspApiUrl,
      VASP_API_KEY: config.vaspApiKey,
    });

    const rates = loadFxRatesConfig();

    const swapHub =
      fiberPayer && lndHub
        ? new CrossChainSwapHub({
            pool,
            fiberHub,
            fiberPayer,
            lndHub,
            mode: 'HOLD_INVOICE_LND',
            preimageSecret: config.swapPreimageSecret,
            currency: config.fiberCurrency,
          })
        : undefined;

    const verifier = new StrictOrderVerifier({
      pool,
      fiberClient: fiberHub,
    });

    const authService = new AuthService({
      pool,
      ckbPayoutClient,
    });

    const merchantService = new MerchantService({
      pool,
      ckbPayoutClient,
      offRampGateway,
    });

    const orderService = new OrderService({
      pool,
      fiberHub,
      rates,
      currency: config.fiberCurrency,
      swapCoordinator: swapHub
        ? {
            createLightningSwapOrder: (input) => swapHub.createLightningSwapOrder(input),
            cancelSwap: async (orderId) => {
              await swapHub.cancelSwap(orderId);
            },
          }
        : undefined,
    });

    const paymentLinkService = new PaymentLinkService({
      pool,
      orderService,
    });

    const ledgerService = new LedgerService({ pool });

    const withdrawalService = new WithdrawalService({
      pool,
      ckbPayoutClient,
      offRampGateway,
      rates,
    });

    const eventBus = new OrderEventBus();
    const poller = new OrderBackgroundPoller({
      pool,
      verifier,
      swapHub,
      eventBus,
      intervalMs: config.pollerIntervalMs,
    });

    const allowedOrigins = new Set<string>();
    if (config.appOrigin) {
      allowedOrigins.add(config.appOrigin.replace(/\/+$/, ''));
    }
    const localOriginRe = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
    const isOriginAllowed = (origin: string | undefined): boolean => {
      if (!origin) {
        return true;
      }
      const normalized = origin.replace(/\/+$/, '');
      if (allowedOrigins.has(normalized)) {
        return true;
      }
      if (config.ckbNetwork === 'devnet' && localOriginRe.test(normalized)) {
        return true;
      }
      return false;
    };

    const ctx: AppContext = {
      config,
      pool,
      fiberHub,
      fiberPayer,
      lndHub,
      lndCustomer,
      ckbPayoutClient,
      offRampGateway,
      swapHub,
      verifier,
      authService,
      merchantService,
      orderService,
      paymentLinkService,
      ledgerService,
      withdrawalService,
      eventBus,
      poller,
      rates,
      syncAssetsFromDb: () => syncAssetRegistryFromDb(pool, ckbPayoutClient),
      isOriginAllowed,
    };

    const app = Fastify({
      logger: options.logger ?? false,
      trustProxy: config.trustProxy,
    });

    await app.register(cors, {
      origin: (origin, cb) => {
        cb(null, isOriginAllowed(origin));
      },
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    });

    const rateBuckets = new Map<string, { count: number; resetAt: number }>();
    const RATE_WINDOW_MS = 60_000;
    app.addHook('onRequest', async (request, reply) => {
      const pathOnly = request.url.split('?', 1)[0] ?? '/';
      let limit = 0;
      let bucket = '';
      if (pathOnly.startsWith('/api/auth/')) {
        limit = 120;
        bucket = 'auth';
      } else if (pathOnly === '/api/withdrawals' && request.method === 'POST') {
        limit = 60;
        bucket = 'withdraw';
      } else if (
        request.method === 'POST' &&
        /^\/api\/payment-links\/[^/]+\/checkout$/.test(pathOnly)
      ) {
        limit = 60;
        bucket = 'checkout';
      } else if (request.method === 'POST' && /^\/api\/orders\/[^/]+\/verify$/.test(pathOnly)) {
        limit = 120;
        bucket = 'verify';
      } else if (
        request.method === 'POST' &&
        (pathOnly === '/api/customer-wallet/fiber/pay' ||
          pathOnly === '/api/customer-wallet/lightning/pay')
      ) {
        limit = 30;
        bucket = 'devnet-pay';
      } else if (request.method === 'POST' && pathOnly === '/api/wallet/resolve-evm') {
        limit = 60;
        bucket = 'resolve-evm';
      }
      if (limit === 0) {
        return;
      }
      const now = Date.now();
      const bucketKey = `${request.ip}:${bucket}`;
      let entry = rateBuckets.get(bucketKey);
      if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + RATE_WINDOW_MS };
        rateBuckets.set(bucketKey, entry);
      }
      entry.count += 1;
      if (entry.count > limit) {
        return reply.code(429).send({
          error: 'RATE_LIMITED',
          message: 'Too many requests; retry shortly',
        });
      }
    });

    app.addHook('preSerialization', async (_request, _reply, payload) => {
      return jsonSafe(payload);
    });

    app.addHook('onSend', async (request, reply, payload) => {
      if (isWasmIsolatedUiPath(request.url)) {
        reply.header('Cross-Origin-Opener-Policy', 'same-origin');
        reply.header('Cross-Origin-Embedder-Policy', 'require-corp');
        reply.header('Cross-Origin-Resource-Policy', 'same-origin');
      }
      return payload;
    });

    app.setErrorHandler((error, _request, reply) => {
      const { statusCode, body } = mapErrorToHttpResponse(error);
      void reply.code(statusCode).send(body);
    });

    app.get('/favicon.ico', async (_request, reply) => {
      return reply.code(204).send();
    });

    if (config.serveLegacyUi) {
      const publicDir = resolvePublicDir();
      const fiberJsDistDir = resolveFiberJsDistDir();
      const indexHtmlBuffer = readFileSync(path.join(publicDir, 'index.html'));

      await app.register(fastifyStatic, {
        root: publicDir,
        prefix: '/',
        index: ['index.html'],
      });

      await app.register(fastifyStatic, {
        root: fiberJsDistDir,
        prefix: '/vendor/fiber-js/',
        decorateReply: false,
      });

      const serveCheckoutHtml = async (
        _request: unknown,
        reply: { type: (t: string) => { send: (b: Buffer) => unknown } },
      ) => {
        return reply.type('text/html; charset=utf-8').send(indexHtmlBuffer);
      };
      app.get('/pay', serveCheckoutHtml);
      app.get('/pay/:orderId', serveCheckoutHtml);
      app.get('/s', serveCheckoutHtml);
      app.get('/s/:slug', serveCheckoutHtml);
      app.get('/link', serveCheckoutHtml);
      app.get('/link/:slug', serveCheckoutHtml);
    }

    await registerHealthRoutes(app, ctx);
    await registerAuthRoutes(app, ctx);
    await registerMerchantRoutes(app, ctx);
    await registerOrderRoutes(app, ctx);
    await registerPaymentLinkRoutes(app, ctx);
    await registerCheckoutV1Routes(app, ctx);
    await registerWalletRoutes(app, ctx);
    await registerWithdrawalRoutes(app, ctx);

    const enablePoller = options.enablePoller ?? true;
    app.addHook('onReady', async () => {
      if (enablePoller) {
        poller.start();
      }
    });

    app.addHook('onClose', async () => {
      await poller.stop();
      if (ownsPool) {
        await pool.end();
      }
    });

    app.decorate('ctx', ctx);
    return app as unknown as FiberPayApp;
  } catch (err) {
    if (ownsPool) {
      await pool.end().catch(() => {});
    }
    throw err;
  }
}
