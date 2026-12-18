import {
  deriveOmniLockFromEvmAddress,
  ForbiddenError,
  type LndSendPaymentResult,
  OrderNotFoundError,
  OrderStateError,
  ValidationError,
  verifyEvmWalletOwnership,
} from '@fiberpay/core';
import type { HexString } from '@fiberpay/fiber-client';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import {
  formatAssetUnits,
  formatFiberChannel,
  formatLndChannel,
  sanitizeSwapOrder,
} from '../serialize.js';

const walletPayBodySchema = z.object({
  orderId: z.string().uuid('orderId must be a valid UUID'),
});

const resolveEvmBodySchema = z.object({
  evmAddress: z.string().trim().min(1, 'evmAddress is required'),
  message: z.string().max(1000).optional(),
  signature: z.string().trim().max(300).optional(),
});

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function registerWalletRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post('/api/wallet/resolve-evm', async (request) => {
    const body = resolveEvmBodySchema.parse(request.body ?? {});
    if (body.signature?.trim() || body.message?.trim()) {
      verifyEvmWalletOwnership({
        evmAddress: body.evmAddress,
        message: body.message ?? '',
        signature: body.signature ?? '',
      });
    }
    const derived = await deriveOmniLockFromEvmAddress(ctx.ckbPayoutClient, body.evmAddress);
    return {
      evmAddress: derived.evmAddress,
      ckbAddress: derived.ckbAddress,
      network: ctx.config.ckbNetwork,
      verified: Boolean(body.signature?.trim()),
    };
  });

  app.get('/api/customer-wallet/status', async () => {
    // Devnet demo-wallet telemetry only. Outside devnet, FIBER_PAYER_RPC_URL may be an
    // operator treasury node and must not be exposed through this unauthenticated route.
    if (ctx.config.ckbNetwork !== 'devnet' || !ctx.config.enableDevnetCustomerWallet) {
      return { fiberPayer: null, lndCustomer: null };
    }

    const [fiberTuple, lndTuple] = await Promise.all([
      ctx.fiberPayer
        ? Promise.all([
            ctx.fiberPayer.nodeInfo(),
            ctx.fiberPayer.listChannels({ include_closed: false }),
          ])
        : Promise.resolve(null),
      ctx.lndCustomer
        ? Promise.all([ctx.lndCustomer.getInfo(), ctx.lndCustomer.listChannels()])
        : Promise.resolve(null),
    ]);

    let fiberPayer: {
      pubkey: string;
      nodeName: string;
      version: string;
      channels: ReturnType<typeof formatFiberChannel>[];
      balances: {
        assetSymbol: string;
        decimals: number;
        localBalance: string;
        localBalanceFormatted: string;
        remoteBalance: string;
        remoteBalanceFormatted: string;
      }[];
    } | null = null;

    if (fiberTuple) {
      const [payerInfo, payerChannelsRes] = fiberTuple;
      const fiberChannels = payerChannelsRes.channels.map((ch) =>
        formatFiberChannel(ch, ctx.ckbPayoutClient.assetRegistry),
      );
      const fiberBalancesByAsset = new Map<
        string,
        { assetSymbol: string; decimals: number; localBalance: bigint; remoteBalance: bigint }
      >();
      for (const ch of fiberChannels) {
        const existing = fiberBalancesByAsset.get(ch.assetSymbol) ?? {
          assetSymbol: ch.assetSymbol,
          decimals: ch.decimals,
          localBalance: 0n,
          remoteBalance: 0n,
        };
        existing.localBalance += BigInt(ch.localBalance);
        existing.remoteBalance += BigInt(ch.remoteBalance);
        fiberBalancesByAsset.set(ch.assetSymbol, existing);
      }
      fiberPayer = {
        pubkey: payerInfo.pubkey,
        nodeName: payerInfo.node_name ?? 'fiberpay-customer-wallet',
        version: payerInfo.version,
        channels: fiberChannels,
        balances: Array.from(fiberBalancesByAsset.values()).map((b) => ({
          assetSymbol: b.assetSymbol,
          decimals: b.decimals,
          localBalance: b.localBalance.toString(10),
          localBalanceFormatted: formatAssetUnits(b.localBalance, b.decimals),
          remoteBalance: b.remoteBalance.toString(10),
          remoteBalanceFormatted: formatAssetUnits(b.remoteBalance, b.decimals),
        })),
      };
    }

    let lndCustomer: {
      pubkey: string;
      alias: string;
      version: string;
      blockHeight: number;
      syncedToChain: boolean;
      totalLocalBalanceSats: string;
      totalRemoteBalanceSats: string;
      channels: ReturnType<typeof formatLndChannel>[];
    } | null = null;

    if (lndTuple) {
      const [lndInfo, lndChannelsRes] = lndTuple;
      const lndChannels = lndChannelsRes.channels.map(formatLndChannel);
      let totalLocalSats = 0n;
      let totalRemoteSats = 0n;
      for (const ch of lndChannels) {
        totalLocalSats += BigInt(ch.localBalanceSats);
        totalRemoteSats += BigInt(ch.remoteBalanceSats);
      }
      lndCustomer = {
        pubkey: lndInfo.identity_pubkey,
        alias: lndInfo.alias,
        version: lndInfo.version,
        blockHeight: lndInfo.block_height,
        syncedToChain: lndInfo.synced_to_chain,
        totalLocalBalanceSats: totalLocalSats.toString(10),
        totalRemoteBalanceSats: totalRemoteSats.toString(10),
        channels: lndChannels,
      };
    }

    return {
      fiberPayer,
      lndCustomer,
    };
  });

  app.post('/api/customer-wallet/fiber/pay', async (request) => {
    if (ctx.config.ckbNetwork !== 'devnet' || !ctx.config.enableDevnetCustomerWallet) {
      throw new ForbiddenError('Devnet customer Fiber payer is disabled on this deployment');
    }
    if (!ctx.fiberPayer) {
      throw new ValidationError(
        'Devnet customer Fiber node is disabled on this deployment; pay the invoice with any Fiber wallet',
      );
    }
    const { orderId } = walletPayBodySchema.parse(request.body);
    const order = await ctx.orderService.getOrder(orderId);
    if (!order) {
      throw new OrderNotFoundError(orderId);
    }
    if (order.status !== 'PENDING') {
      throw new OrderStateError(`Order ${orderId} is ${order.status}; cannot pay`);
    }
    if (order.rail !== 'FIBER') {
      throw new ValidationError(
        `Order ${orderId} uses rail=${order.rail}; pay via /api/customer-wallet/lightning/pay`,
      );
    }
    if (!order.invoiceAddress || !order.paymentHash) {
      throw new ValidationError(`Order ${orderId} is missing Fiber invoice binding`);
    }

    const paymentHash = order.paymentHash as HexString;
    const initialSend = await ctx.fiberPayer.sendPayment({
      invoice: order.invoiceAddress,
    });
    if (initialSend.status === 'Failed') {
      throw new Error(
        `fiber-payer sendPayment failed: ${initialSend.failed_error ?? 'unknown error'}`,
      );
    }

    let invoiceStatus = (await ctx.fiberHub.getInvoice(paymentHash)).status;
    for (let i = 0; i < 60 && invoiceStatus !== 'Paid'; i += 1) {
      if (invoiceStatus === 'Cancelled' || invoiceStatus === 'Expired') {
        throw new OrderStateError(`Fiber invoice transitioned to ${invoiceStatus} during payment`);
      }
      const payState = await ctx.fiberPayer.getPayment(paymentHash);
      if (payState.status === 'Failed') {
        throw new Error(
          `fiber-payer payment failed: ${payState.failed_error ?? 'routing failure'}`,
        );
      }
      await sleep(200);
      invoiceStatus = (await ctx.fiberHub.getInvoice(paymentHash)).status;
    }

    if (invoiceStatus !== 'Paid') {
      throw new Error(`Timed out waiting for Fiber invoice ${paymentHash} to reach Paid`);
    }

    const [payment, verification] = await Promise.all([
      ctx.fiberPayer.getPayment(paymentHash),
      ctx.verifier.verifyOrder(order.id),
    ]);

    ctx.eventBus.publishOrderUpdate({
      order: verification.order,
      verification,
    });

    return {
      payment,
      verification,
      order: verification.order,
    };
  });

  app.post('/api/customer-wallet/lightning/pay', async (request) => {
    if (ctx.config.ckbNetwork !== 'devnet' || !ctx.config.enableDevnetCustomerWallet) {
      throw new ForbiddenError('Devnet customer Lightning payer is disabled on this deployment');
    }
    if (!ctx.lndCustomer || !ctx.lndHub || !ctx.swapHub) {
      throw new ValidationError(
        'Devnet customer Lightning wallet is disabled on this deployment; pay the invoice with any Bitcoin Lightning wallet',
      );
    }
    const { orderId } = walletPayBodySchema.parse(request.body);
    const order = await ctx.orderService.getOrder(orderId);
    if (!order) {
      throw new OrderNotFoundError(orderId);
    }
    if (order.status !== 'PENDING') {
      throw new OrderStateError(`Order ${orderId} is ${order.status}; cannot pay`);
    }
    if (order.rail !== 'LIGHTNING') {
      throw new ValidationError(
        `Order ${orderId} uses rail=${order.rail}; pay via /api/customer-wallet/fiber/pay`,
      );
    }
    if (!order.lightningInvoice || !order.paymentHash) {
      throw new ValidationError(`Order ${orderId} is missing Lightning hold invoice binding`);
    }

    const paymentHash = order.paymentHash as HexString;

    let lndEarlyError: unknown = null;
    let lndEarlyResult: LndSendPaymentResult | null = null;
    const lndPayPromise = ctx.lndCustomer
      .sendPaymentSync({
        paymentRequest: order.lightningInvoice,
        feeLimitSat: 1000n,
        timeoutSeconds: 35,
      })
      .then((res) => {
        lndEarlyResult = res;
        return res;
      })
      .catch((err) => {
        lndEarlyError = err;
        throw err;
      });
    lndPayPromise.catch(() => {
      // Observed inside loop / awaited below.
    });

    let lndState = (await ctx.lndHub.lookupInvoice(paymentHash)).state;
    for (let i = 0; i < 60 && lndState === 'OPEN'; i += 1) {
      if (lndEarlyError) {
        throw lndEarlyError;
      }
      if (lndEarlyResult && (lndEarlyResult as LndSendPaymentResult).status === 'FAILED') {
        const failed = lndEarlyResult as LndSendPaymentResult;
        throw new Error(
          `lnd-customer payment failed: ${failed.failureReason ?? 'FAILED'}`,
        );
      }
      await sleep(200);
      lndState = (await ctx.lndHub.lookupInvoice(paymentHash)).state;
    }

    if (lndState === 'CANCELED') {
      throw new OrderStateError(`Lightning hold invoice for order ${orderId} was canceled`);
    }
    if (lndState === 'OPEN') {
      throw new Error(`Timed out waiting for lnd-hub hold invoice ${paymentHash} to reach ACCEPTED`);
    }

    // Atomically push Fiber TLC (fiber-payer -> fiber-hub) and reveal preimage on both rails.
    const swapOrder = await ctx.swapHub.advanceSwap(order.id);
    const lndPayment = await lndPayPromise;
    if (lndPayment.status !== 'SUCCEEDED') {
      throw new Error(
        `lnd-customer payment did not succeed (status=${lndPayment.status}, reason=${lndPayment.failureReason ?? 'none'})`,
      );
    }

    const verification = await ctx.verifier.verifyOrder(order.id);
    ctx.eventBus.publishOrderUpdate({
      order: verification.order,
      verification,
      swapOrder,
    });

    return {
      lndPayment,
      swapOrder: sanitizeSwapOrder(swapOrder),
      verification,
      order: verification.order,
    };
  });
}
