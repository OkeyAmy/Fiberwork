import { NIGERIAN_BANK_CATALOG } from '@fiberpay/core';
import { listAssets, upsertAsset } from '@fiberpay/db';
import { encodeScriptMoleculeHex, ScriptSchema } from '@fiberpay/fiber-client';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { registerAssetInRegistry, type AppContext } from '../context.js';
import { formatFiberChannel, formatLndChannel } from '../serialize.js';
import { requireAdminApiKey } from './auth.js';

const cellDepSchema = z.object({
  cell_dep: z
    .object({
      out_point: z.object({
        tx_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
        index: z.string().regex(/^0x[0-9a-fA-F]+$/),
      }),
      dep_type: z.enum(['code', 'dep_group']),
    })
    .optional(),
  type_id: ScriptSchema.optional(),
});

const createAssetBodySchema = z.object({
  symbol: z
    .string()
    .trim()
    .min(1)
    .max(20)
    .transform((s) => s.toUpperCase())
    .refine((s) => /^[A-Z0-9_+-]+$/.test(s), 'symbol must be alphanumeric (+/_/- allowed)'),
  name: z.string().trim().min(1).max(120),
  decimals: z.number().int().min(0).max(18).default(8),
  typeScript: ScriptSchema.nullable().optional(),
  cellDeps: z.array(cellDepSchema).nullable().optional(),
  enabled: z.boolean().default(true),
});

function summarizeError(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export async function registerHealthRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/health', async (_request, reply) => {
    const [pgRes, hubRes, payerRes, lndHubRes, lndCustRes, ckbTipRes] = await Promise.allSettled([
      ctx.pool.query('SELECT 1 AS ok'),
      ctx.fiberHub.nodeInfo(),
      ctx.fiberPayer ? ctx.fiberPayer.nodeInfo() : Promise.resolve(null),
      ctx.lndHub ? ctx.lndHub.getInfo() : Promise.resolve(null),
      ctx.lndCustomer ? ctx.lndCustomer.getInfo() : Promise.resolve(null),
      ctx.ckbPayoutClient.client.getTip(),
    ]);

    const checks = {
      postgres:
        pgRes.status === 'fulfilled'
          ? { ok: true }
          : { ok: false, error: summarizeError(pgRes.reason) },
      fiberHub:
        hubRes.status === 'fulfilled'
          ? {
              ok: true,
              pubkey: hubRes.value.pubkey,
              nodeName: hubRes.value.node_name ?? null,
              version: hubRes.value.version,
              channelCount: hubRes.value.channel_count,
            }
          : { ok: false, error: summarizeError(hubRes.reason) },
      fiberPayer: !ctx.fiberPayer
        ? { ok: true, enabled: false }
        : payerRes.status === 'fulfilled' && payerRes.value
          ? {
              ok: true,
              enabled: true,
              pubkey: payerRes.value.pubkey,
              nodeName: payerRes.value.node_name ?? null,
              version: payerRes.value.version,
              channelCount: payerRes.value.channel_count,
            }
          : {
              ok: false,
              enabled: true,
              error: payerRes.status === 'rejected' ? summarizeError(payerRes.reason) : 'No response',
            },
      lndHub: !ctx.lndHub
        ? { ok: true, enabled: false }
        : lndHubRes.status === 'fulfilled' && lndHubRes.value
          ? {
              ok: true,
              enabled: true,
              pubkey: lndHubRes.value.identity_pubkey,
              alias: lndHubRes.value.alias,
              blockHeight: lndHubRes.value.block_height,
              syncedToChain: lndHubRes.value.synced_to_chain,
            }
          : {
              ok: false,
              enabled: true,
              error: lndHubRes.status === 'rejected' ? summarizeError(lndHubRes.reason) : 'No response',
            },
      lndCustomer: !ctx.lndCustomer
        ? { ok: true, enabled: false }
        : lndCustRes.status === 'fulfilled' && lndCustRes.value
          ? {
              ok: true,
              enabled: true,
              pubkey: lndCustRes.value.identity_pubkey,
              alias: lndCustRes.value.alias,
              blockHeight: lndCustRes.value.block_height,
              syncedToChain: lndCustRes.value.synced_to_chain,
            }
          : {
              ok: false,
              enabled: true,
              error:
                lndCustRes.status === 'rejected' ? summarizeError(lndCustRes.reason) : 'No response',
            },
      ckb:
        ckbTipRes.status === 'fulfilled'
          ? {
              ok: true,
              tipBlock: ckbTipRes.value.toString(10),
            }
          : { ok: false, error: summarizeError(ckbTipRes.reason) },
    };

    const ok = Object.values(checks).every((check) => check.ok);
    return reply.code(ok ? 200 : 503).send({
      ok,
      status: ok ? 'healthy' : 'degraded',
      timestamp: new Date().toISOString(),
      modes: {
        network: ctx.config.ckbNetwork,
        fiberCurrency: ctx.config.fiberCurrency,
        offRampProvider: ctx.offRampGateway.providerName,
        offRampMode: ctx.offRampGateway.executionMode,
        ckbL1Mode: ctx.config.ckbPayoutPrivateKey ? 'LIVE' : 'DRY_RUN',
        swapMode: ctx.swapHub ? ctx.swapHub.mode : 'DISABLED',
      },
      capabilities: {
        fiber: true,
        lightning: Boolean(ctx.swapHub),
        devnetCustomerWallet: Boolean(ctx.fiberPayer),
        devnetLightningWallet: Boolean(ctx.lndCustomer && ctx.swapHub),
        ckbL1Payout: Boolean(ctx.config.ckbPayoutPrivateKey),
        bankOffRamp: ctx.offRampGateway.executionMode,
      },
      checks,
    });
  });

  app.get('/api/fiber/status', async () => {
    const [
      hubInfo,
      hubChannels,
      payerTuple,
      lndHubTuple,
      lndCustomerTuple,
      ckbTipBlock,
    ] = await Promise.all([
      ctx.fiberHub.nodeInfo(),
      ctx.fiberHub.listChannels({ include_closed: false }),
      ctx.fiberPayer
        ? Promise.all([
            ctx.fiberPayer.nodeInfo(),
            ctx.fiberPayer.listChannels({ include_closed: false }),
          ])
        : Promise.resolve(null),
      ctx.lndHub ? Promise.all([ctx.lndHub.getInfo(), ctx.lndHub.listChannels()]) : Promise.resolve(null),
      ctx.lndCustomer
        ? Promise.all([ctx.lndCustomer.getInfo(), ctx.lndCustomer.listChannels()])
        : Promise.resolve(null),
      ctx.ckbPayoutClient.client.getTip(),
    ]);

    return {
      network: ctx.config.ckbNetwork,
      currency: ctx.config.fiberCurrency,
      ckbTipBlock: ckbTipBlock.toString(10),
      fiberHub: {
        pubkey: hubInfo.pubkey,
        nodeName: hubInfo.node_name ?? null,
        version: hubInfo.version,
        addresses: hubInfo.addresses,
        peersCount: hubInfo.peers_count,
        channels: hubChannels.channels.map((ch) =>
          formatFiberChannel(ch, ctx.ckbPayoutClient.assetRegistry),
        ),
      },
      fiberPayer: payerTuple
        ? {
            pubkey: payerTuple[0].pubkey,
            nodeName: payerTuple[0].node_name ?? null,
            version: payerTuple[0].version,
            addresses: payerTuple[0].addresses,
            peersCount: payerTuple[0].peers_count,
            channels: payerTuple[1].channels.map((ch) =>
              formatFiberChannel(ch, ctx.ckbPayoutClient.assetRegistry),
            ),
          }
        : null,
      lndHub: lndHubTuple
        ? {
            pubkey: lndHubTuple[0].identity_pubkey,
            alias: lndHubTuple[0].alias,
            version: lndHubTuple[0].version,
            blockHeight: lndHubTuple[0].block_height,
            syncedToChain: lndHubTuple[0].synced_to_chain,
            channels: lndHubTuple[1].channels.map(formatLndChannel),
          }
        : null,
      lndCustomer: lndCustomerTuple
        ? {
            pubkey: lndCustomerTuple[0].identity_pubkey,
            alias: lndCustomerTuple[0].alias,
            version: lndCustomerTuple[0].version,
            blockHeight: lndCustomerTuple[0].block_height,
            syncedToChain: lndCustomerTuple[0].synced_to_chain,
            channels: lndCustomerTuple[1].channels.map(formatLndChannel),
          }
        : null,
    };
  });

  app.get('/api/assets', async (request) => {
    const query = z
      .object({
        enabledOnly: z
          .enum(['true', 'false'])
          .optional()
          .transform((v) => v === 'true'),
      })
      .parse(request.query);

    const assets = await listAssets(ctx.pool, { enabledOnly: query.enabledOnly });
    return { assets };
  });

  app.post('/api/assets', async (request, reply) => {
    requireAdminApiKey(ctx, request);
    const body = createAssetBodySchema.parse(request.body);
    const typeScript = body.typeScript ?? null;
    if (body.symbol !== 'CKB' && !typeScript) {
      return reply.code(400).send({
        error: 'VALIDATION_ERROR',
        message: `UDT asset ${body.symbol} requires a valid typeScript`,
      });
    }

    const typeScriptMoleculeHex = typeScript ? encodeScriptMoleculeHex(typeScript) : null;
    const asset = await upsertAsset(ctx.pool, {
      symbol: body.symbol,
      name: body.name,
      decimals: body.decimals,
      typeScript,
      typeScriptMoleculeHex,
      cellDeps: body.cellDeps ?? null,
      enabled: body.enabled,
    });
    registerAssetInRegistry(ctx.ckbPayoutClient, asset);
    return reply.code(201).send({ asset });
  });

  app.get('/api/banks', async () => {
    return { banks: NIGERIAN_BANK_CATALOG };
  });
}
