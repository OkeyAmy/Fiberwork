import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createDbPool,
  createOrder,
  getAssetBySymbol,
  listVerificationEventsByOrder,
  runMigrations,
  type Pool,
} from '@fiberpay/db';
import {
  CkbL1PayoutClient,
  FiberRpcClient,
  encodeU128Hex,
  encodeU64Hex,
  type HexString,
  type Script,
  type UdtDep,
} from '@fiberpay/fiber-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_BTC_USD,
  DEFAULT_CKB_USD_MICRO,
  DEFAULT_NGN_PER_USD,
  DEFAULT_RUSD_USD_MICRO,
  LINK_EXPIRY_SECONDS,
  QR_EXPIRY_SECONDS,
  computeSwapFeeAsset,
  convertAssetToNgnKobo,
  loadFxRatesConfig,
  quoteOrder,
} from '../src/fx-quote.js';
import {
  InsufficientBalanceError,
  LedgerService,
  MerchantService,
  OrderService,
  OrderStateError,
  ValidationError,
  WithdrawalService,
} from '../src/services.js';
import { OrderNotFoundError, StrictOrderVerifier } from '../src/verifier.js';

interface DevnetState {
  ckb: {
    rpc_url: string;
    genesis_hash: HexString;
    hub_address: string;
    payer_address: string;
  };
  rusd: {
    type_script: Script;
    type_script_molecule_hex: HexString;
    cell_deps: UdtDep[];
  };
  fiber: {
    currency: 'Fibd';
    hub_rpc_url: string;
    hub_pubkey: string;
    payer_rpc_url: string;
    payer_pubkey: string;
  };
}

function repoRoot(): string {
  return resolve(__dirname, '../../..');
}

function loadDotEnvIfMissing(): void {
  const envPath = resolve(repoRoot(), '.env');
  if (!existsSync(envPath)) {
    return;
  }
  for (const rawLine of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

function loadDevnetState(): DevnetState {
  const statePath = resolve(repoRoot(), 'infra/devnet-state.json');
  if (!existsSync(statePath)) {
    throw new Error(`Missing ${statePath}; run devnet bootstrap first`);
  }
  return JSON.parse(readFileSync(statePath, 'utf8')) as DevnetState;
}

async function payAndWaitUntilPaid(
  hub: FiberRpcClient,
  payer: FiberRpcClient,
  invoiceAddress: string,
  paymentHash: string,
): Promise<void> {
  await payer.sendPayment({ invoice: invoiceAddress });
  for (let i = 0; i < 40; i += 1) {
    const current = await hub.getInvoice(paymentHash as HexString);
    if (current.status === 'Paid') {
      return;
    }
    if (current.status === 'Cancelled' || current.status === 'Expired') {
      throw new Error(`Invoice ${paymentHash} transitioned unexpectedly to ${current.status}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for invoice ${paymentHash} to become Paid`);
}

async function mineDevnetAndConfirmTx(ckbRpcUrl: string, txHash: string): Promise<string> {
  const rpc = async <T>(method: string, params: unknown[]): Promise<T> => {
    const res = await fetch(ckbRpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const payload = (await res.json()) as { result: T; error?: { message: string } };
    if (payload.error) {
      throw new Error(`CKB RPC ${method} error: ${payload.error.message}`);
    }
    return payload.result;
  };

  for (let i = 0; i < 20; i += 1) {
    await rpc('generate_block', []);
    const tx = await rpc<{ tx_status: { status: string } } | null>('get_transaction', [txHash]);
    if (tx?.tx_status.status === 'committed') {
      const tipHex = await rpc<string>('get_tip_block_number', []);
      const tip = BigInt(tipHex);
      for (let j = 0; j < 20; j += 1) {
        const idx = await rpc<{ block_number: string } | null>('get_indexer_tip', []);
        if (idx && BigInt(idx.block_number) >= tip) {
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      return tx.tx_status.status;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`L1 transaction ${txHash} did not commit on ckb-devnet`);
}

describe('Integer/BigInt FX & spread quote engine (fx-quote.ts)', () => {
  it('loads default rates from env and quotes FIBER with strict 0% fee', () => {
    const rates = loadFxRatesConfig({});
    expect(rates).toEqual({
      ngnPerUsd: DEFAULT_NGN_PER_USD,
      ckbUsdMicro: DEFAULT_CKB_USD_MICRO,
      rusdUsdMicro: DEFAULT_RUSD_USD_MICRO,
      btcUsd: DEFAULT_BTC_USD,
    });

    const now = new Date('2026-12-16T12:00:00.000Z');
    const rusdQuote = quoteOrder({
      amountNgnKobo: 160_000n, // ₦1,600.00 = $1.00 = 1 RUSD
      assetSymbol: 'RUSD',
      rail: 'FIBER',
      channel: 'QR',
      now,
    });
    expect(rusdQuote.swapSpreadBps).toBe(0);
    expect(rusdQuote.swapFeeAsset).toBe(0n);
    expect(rusdQuote.amountSats).toBe(0n);
    expect(rusdQuote.feeSats).toBe(0n);
    expect(rusdQuote.expectedAmountAsset).toBe(100_000_000n);
    expect(rusdQuote.fxRateNgnPerUnit).toBe('1600.00000000');
    expect(rusdQuote.expirySeconds).toBe(QR_EXPIRY_SECONDS);
    expect(rusdQuote.expiresAt.getTime()).toBe(now.getTime() + 15 * 60 * 1000);

    const ckbQuote = quoteOrder({
      amountNgnKobo: 160_000n, // ₦1,600.00 = $1.00 = 100 CKB
      assetSymbol: 'CKB',
      rail: 'FIBER',
      channel: 'LINK',
      now,
    });
    expect(ckbQuote.swapSpreadBps).toBe(0);
    expect(ckbQuote.swapFeeAsset).toBe(0n);
    expect(ckbQuote.expectedAmountAsset).toBe(100_00000000n);
    expect(ckbQuote.fxRateNgnPerUnit).toBe('16.00000000');
    expect(ckbQuote.expirySeconds).toBe(LINK_EXPIRY_SECONDS);
    expect(ckbQuote.expiresAt.getTime()).toBe(now.getTime() + 30 * 60 * 1000);

    expect(() =>
      quoteOrder({
        amountNgnKobo: 160_000n,
        assetSymbol: 'RUSD',
        rail: 'FIBER',
        swapSpreadBps: 40,
        channel: 'QR',
      }),
    ).toThrow(RangeError);
  });

  it('enforces 30-50 bps spread on LIGHTNING and computes integer kobo withdrawals', () => {
    const lnQuote = quoteOrder({
      amountNgnKobo: 15_200_000n, // ₦152,000 = $95 = 0.001 BTC = 100,000 sats
      assetSymbol: 'RUSD',
      rail: 'LIGHTNING',
      channel: 'QR',
    });
    expect(lnQuote.swapSpreadBps).toBe(40);
    expect(lnQuote.feeSats).toBe(400n); // 40 bps of 100,000 sats
    expect(lnQuote.amountSats).toBe(100_400n);
    expect(lnQuote.expectedAmountAsset).toBe(9_500_000_000n); // 95 RUSD
    expect(lnQuote.swapFeeAsset).toBe(38_000_000n); // 40 bps of 95 RUSD
    expect(computeSwapFeeAsset(9_500_000_000n, 'LIGHTNING', 40)).toBe(38_000_000n);

    for (const badBps of [0, 29, 51, 40.5, -1]) {
      expect(() =>
        quoteOrder({
          amountNgnKobo: 160_000n,
          assetSymbol: 'RUSD',
          rail: 'LIGHTNING',
          swapSpreadBps: badBps,
          channel: 'QR',
        }),
      ).toThrow(RangeError);
    }

    // Large BigInt precision beyond Number.MAX_SAFE_INTEGER
    const largeKobo = convertAssetToNgnKobo('RUSD', 100_000_000_000_000n); // 1,000,000 RUSD
    expect(largeKobo).toBe(160_000_000_000n);
    expect(convertAssetToNgnKobo('CKB', 100_00000000n)).toBe(160_000n);
  });
});

describe('Zero-mock StrictOrderVerifier + Core Services against live devnet', () => {
  let pool: Pool;
  let devnet: DevnetState;
  let fiberHub: FiberRpcClient;
  let fiberPayer: FiberRpcClient;
  let ckbPayoutClient: CkbL1PayoutClient;
  let verifier: StrictOrderVerifier;
  let merchantService: MerchantService;
  let orderService: OrderService;
  let ledgerService: LedgerService;
  let withdrawalService: WithdrawalService;
  let liveHubPubkey: string;
  let livePayerPubkey: string;

  beforeAll(async () => {
    loadDotEnvIfMissing();
    devnet = loadDevnetState();
    pool = createDbPool();
    await runMigrations(pool);

    fiberHub = new FiberRpcClient({
      rpcUrl: process.env.FIBER_RPC_URL ?? devnet.fiber.hub_rpc_url,
      authToken: process.env.FIBER_RPC_TOKEN,
    });
    fiberPayer = new FiberRpcClient({
      rpcUrl: process.env.FIBER_PAYER_RPC_URL ?? devnet.fiber.payer_rpc_url,
      authToken: process.env.FIBER_RPC_TOKEN,
    });

    const [hubInfo, payerInfo] = await Promise.all([fiberHub.nodeInfo(), fiberPayer.nodeInfo()]);
    liveHubPubkey = hubInfo.pubkey;
    livePayerPubkey = payerInfo.pubkey;

    const privateKey = process.env.CKB_PAYOUT_PRIVATE_KEY?.trim();
    if (!privateKey) {
      throw new Error('CKB_PAYOUT_PRIVATE_KEY must be set in .env for real devnet L1 payout test');
    }

    ckbPayoutClient = new CkbL1PayoutClient({
      network: 'devnet',
      rpcUrl: process.env.CKB_RPC_URL ?? devnet.ckb.rpc_url,
      privateKey,
    });

    // Omit expectedHubPubkey to prove StrictOrderVerifier resolves & caches nodeInfo() dynamically.
    verifier = new StrictOrderVerifier({ pool, fiberClient: fiberHub });
    merchantService = new MerchantService({ pool, ckbPayoutClient });
    orderService = new OrderService({
      pool,
      fiberHub,
      currency: devnet.fiber.currency,
    });
    ledgerService = new LedgerService({ pool });
    withdrawalService = new WithdrawalService({ pool, ckbPayoutClient });
  }, 30_000);

  afterAll(async () => {
    await pool.end();
  });

  it('rejects invalid CKB addresses and throws OrderNotFoundError on unknown orders', async () => {
    await expect(
      merchantService.registerMerchant({
        businessName: 'Invalid Wallet Shop',
        category: 'retail',
        walletAddress: 'ckt1notavalidaddress',
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(verifier.verifyOrder(randomUUID())).rejects.toBeInstanceOf(OrderNotFoundError);
  });

  it('credits RUSD and CKB orders once with swap_fee=0 after real fiber-payer send_payment', async () => {
    const merchant = await merchantService.registerMerchant({
      businessName: `A3 Positive Shop ${Date.now()}`,
      category: 'grocery',
      walletAddress: devnet.ckb.hub_address,
      kybStatus: 'VERIFIED',
    });

    // (a1) Real RUSD positive control (QR)
    const rusdOrder = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 160_000n, // ₦1,600 = 1.00000000 RUSD
      assetSymbol: 'RUSD',
      rail: 'FIBER',
    });
    expect(rusdOrder.status).toBe('PENDING');
    expect(rusdOrder.swapSpreadBps).toBe(0);
    expect(rusdOrder.expectedAmount).toBe('100000000');
    expect(rusdOrder.expectedAssetScriptMoleculeHex).toBe(devnet.rusd.type_script_molecule_hex);

    await payAndWaitUntilPaid(
      fiberHub,
      fiberPayer,
      rusdOrder.invoiceAddress!,
      rusdOrder.paymentHash!,
    );

    const rusdVerdict = await verifier.verifyOrder(rusdOrder.id);
    expect(rusdVerdict.verdict).toBe('CREDITED');
    expect(rusdVerdict.credited).toBe(true);
    expect(rusdVerdict.order.status).toBe('PAID');
    expect(rusdVerdict.ledgerEntry?.amount).toBe('100000000');
    expect(rusdVerdict.ledgerEntry?.swapFee).toBe('0');

    const rusdReplay = await verifier.verifyOrder(rusdOrder.id);
    expect(rusdReplay.verdict).toBe('ALREADY_CREDITED');
    expect(rusdReplay.credited).toBe(false);

    // (a2) Real CKB positive control (LINK)
    const ckbOrder = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'LINK',
      amountNgnKobo: 160_000n, // ₦1,600 = 100.00000000 CKB
      assetSymbol: 'CKB',
      rail: 'FIBER',
    });
    expect(ckbOrder.expectedAssetScriptMoleculeHex).toBeNull();
    expect(ckbOrder.expectedAmount).toBe('10000000000');

    await payAndWaitUntilPaid(fiberHub, fiberPayer, ckbOrder.invoiceAddress!, ckbOrder.paymentHash!);

    const ckbVerdict = await verifier.verifyOrder(ckbOrder.id);
    expect(ckbVerdict.verdict).toBe('CREDITED');
    expect(ckbVerdict.credited).toBe(true);
    expect(ckbVerdict.order.status).toBe('PAID');
    expect(ckbVerdict.ledgerEntry?.amount).toBe('10000000000');
    expect(ckbVerdict.ledgerEntry?.swapFee).toBe('0');

    const balances = await ledgerService.getMerchantBalances(merchant.id);
    expect(balances.find((b) => b.assetSymbol === 'RUSD')?.availableBalance).toBe('100000000');
    expect(balances.find((b) => b.assetSymbol === 'CKB')?.availableBalance).toBe('10000000000');
  }, 45_000);

  it('keeps real Open invoice PENDING with 0 credits and marks EXPIRED or CANCELLED without credit', async () => {
    const merchant = await merchantService.registerMerchant({
      businessName: `A3 Open/Cancel Shop ${Date.now()}`,
      category: 'services',
    });

    // (b) Real unpaid (Open) invoice -> PENDING + 0 credits
    const openOrder = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 80_000n,
      assetSymbol: 'RUSD',
      rail: 'FIBER',
    });

    const pendingRes = await verifier.verifyOrder(openOrder.id);
    expect(pendingRes.verdict).toBe('PENDING');
    expect(pendingRes.credited).toBe(false);
    expect(pendingRes.observedStatus).toBe('Open');
    expect(pendingRes.order.status).toBe('PENDING');

    const ledgerAfterPending = await ledgerService.getMerchantLedger(merchant.id);
    expect(ledgerAfterPending).toHaveLength(0);

    // Unpaid invoice past order.expiresAt -> EXPIRED + 0 credits
    const expiredRes = await verifier.verifyOrder(openOrder.id, {
      now: new Date(openOrder.expiresAt.getTime() + 5_000),
    });
    expect(expiredRes.verdict).toBe('EXPIRED');
    expect(expiredRes.credited).toBe(false);
    expect(expiredRes.order.status).toBe('EXPIRED');

    // Real cancelled invoice on fiber-hub -> CANCELLED + 0 credits
    const cancelOrder = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 80_000n,
      assetSymbol: 'RUSD',
      rail: 'FIBER',
    });
    await fiberHub.cancelInvoice(cancelOrder.paymentHash! as HexString);
    const cancelRes = await verifier.verifyOrder(cancelOrder.id);
    expect(cancelRes.verdict).toBe('CANCELLED');
    expect(cancelRes.observedStatus).toBe('Cancelled');
    expect(cancelRes.order.status).toBe('CANCELLED');
    expect(await ledgerService.getMerchantLedger(merchant.id)).toHaveLength(0);
  }, 30_000);

  it('routes real Paid invoice with mismatched amount to UNDER_REVIEW with 0 credits', async () => {
    const merchant = await merchantService.registerMerchant({
      businessName: `A3 Mismatch Amount ${Date.now()}`,
      category: 'fashion',
    });
    const rusd = (await getAssetBySymbol(pool, 'RUSD'))!;
    const orderId = randomUUID();
    const expectedAmount = 100_000_000n; // 1.0 RUSD
    const actualShortAmount = 60_000_000n; // 0.6 RUSD

    const inv = await fiberHub.newInvoice({
      amount: encodeU128Hex(actualShortAmount),
      currency: devnet.fiber.currency,
      description: `fiberpay:merchant:${merchant.id}:order:${orderId}`,
      payment_preimage: `0x${randomBytes(32).toString('hex')}`,
      expiry: encodeU64Hex(900n),
      udt_type_script: devnet.rusd.type_script,
      hash_algorithm: 'sha256',
      allow_mpp: true,
      allow_trampoline_routing: true,
    });

    await createOrder(pool, {
      id: orderId,
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 160_000n,
      assetSymbol: 'RUSD',
      expectedAssetScript: rusd.typeScript,
      expectedAssetScriptMoleculeHex: rusd.typeScriptMoleculeHex,
      expectedAmount,
      paymentHash: inv.invoice.data.payment_hash.toLowerCase(),
      invoiceAddress: inv.invoice_address,
      rail: 'FIBER',
      swapSpreadBps: 0,
      fxRateNgnPerUnit: '1600.00000000',
      expiresAt: new Date(Date.now() + 900_000),
    });

    await payAndWaitUntilPaid(
      fiberHub,
      fiberPayer,
      inv.invoice_address,
      inv.invoice.data.payment_hash,
    );

    const res = await verifier.verifyOrder(orderId);
    expect(res.verdict).toBe('ANOMALY');
    expect(res.credited).toBe(false);
    expect(res.order.status).toBe('UNDER_REVIEW');
    expect(res.anomalyReason).toContain('AMOUNT_MISMATCH');
    expect(await ledgerService.getMerchantLedger(merchant.id)).toHaveLength(0);
  }, 30_000);

  it('routes real Paid CKB invoice mismatched against expected RUSD script to UNDER_REVIEW', async () => {
    const merchant = await merchantService.registerMerchant({
      businessName: `A3 Mismatch Asset ${Date.now()}`,
      category: 'electronics',
    });
    const rusd = (await getAssetBySymbol(pool, 'RUSD'))!;
    const orderId = randomUUID();
    const amount = 50_000_000n; // 0.5 CKB paid, while order expects RUSD

    const ckbInv = await fiberHub.newInvoice({
      amount: encodeU128Hex(amount),
      currency: devnet.fiber.currency,
      description: `fiberpay:merchant:${merchant.id}:order:${orderId}`,
      payment_preimage: `0x${randomBytes(32).toString('hex')}`,
      expiry: encodeU64Hex(900n),
      hash_algorithm: 'sha256',
      allow_mpp: true,
      allow_trampoline_routing: true,
    });

    await createOrder(pool, {
      id: orderId,
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 80_000n,
      assetSymbol: 'RUSD',
      expectedAssetScript: rusd.typeScript,
      expectedAssetScriptMoleculeHex: rusd.typeScriptMoleculeHex,
      expectedAmount: amount,
      paymentHash: ckbInv.invoice.data.payment_hash.toLowerCase(),
      invoiceAddress: ckbInv.invoice_address,
      rail: 'FIBER',
      swapSpreadBps: 0,
      fxRateNgnPerUnit: '1600.00000000',
      expiresAt: new Date(Date.now() + 900_000),
    });

    await payAndWaitUntilPaid(
      fiberHub,
      fiberPayer,
      ckbInv.invoice_address,
      ckbInv.invoice.data.payment_hash,
    );

    const res = await verifier.verifyOrder(orderId);
    expect(res.verdict).toBe('ANOMALY');
    expect(res.credited).toBe(false);
    expect(res.order.status).toBe('UNDER_REVIEW');
    expect(res.anomalyReason).toContain('ASSET_SCRIPT_MISMATCH');
    expect(await ledgerService.getMerchantLedger(merchant.id)).toHaveLength(0);
  }, 30_000);

  it('routes real Paid invoice with wrong order tag or wrong expectedHubPubkey to UNDER_REVIEW', async () => {
    const merchant = await merchantService.registerMerchant({
      businessName: `A3 Binding/Pubkey ${Date.now()}`,
      category: 'hospitality',
    });
    const rusd = (await getAssetBySymbol(pool, 'RUSD'))!;

    // (e1) Mismatched description / order tag on real paid invoice
    const badTagOrderId = randomUUID();
    const badTagInv = await fiberHub.newInvoice({
      amount: encodeU128Hex(50_000_000n),
      currency: devnet.fiber.currency,
      description: `fiberpay:merchant:${merchant.id}:order:${randomUUID()}`,
      payment_preimage: `0x${randomBytes(32).toString('hex')}`,
      expiry: encodeU64Hex(900n),
      udt_type_script: devnet.rusd.type_script,
      hash_algorithm: 'sha256',
      allow_mpp: true,
      allow_trampoline_routing: true,
    });
    await createOrder(pool, {
      id: badTagOrderId,
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 80_000n,
      assetSymbol: 'RUSD',
      expectedAssetScript: rusd.typeScript,
      expectedAssetScriptMoleculeHex: rusd.typeScriptMoleculeHex,
      expectedAmount: 50_000_000n,
      paymentHash: badTagInv.invoice.data.payment_hash.toLowerCase(),
      invoiceAddress: badTagInv.invoice_address,
      rail: 'FIBER',
      swapSpreadBps: 0,
      fxRateNgnPerUnit: '1600.00000000',
      expiresAt: new Date(Date.now() + 900_000),
    });
    await payAndWaitUntilPaid(
      fiberHub,
      fiberPayer,
      badTagInv.invoice_address,
      badTagInv.invoice.data.payment_hash,
    );
    const badTagRes = await verifier.verifyOrder(badTagOrderId);
    expect(badTagRes.verdict).toBe('ANOMALY');
    expect(badTagRes.order.status).toBe('UNDER_REVIEW');
    expect(badTagRes.anomalyReason).toContain('ORDER_BINDING_MISMATCH');

    // (e2) Wrong expectedHubPubkey check on real paid invoice
    const wrongPubkeyOrder = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 80_000n,
      assetSymbol: 'RUSD',
      rail: 'FIBER',
    });
    await payAndWaitUntilPaid(
      fiberHub,
      fiberPayer,
      wrongPubkeyOrder.invoiceAddress!,
      wrongPubkeyOrder.paymentHash!,
    );
    expect(livePayerPubkey).not.toBe(liveHubPubkey);
    const wrongPubkeyVerifier = new StrictOrderVerifier({
      pool,
      fiberClient: fiberHub,
      expectedHubPubkey: livePayerPubkey,
    });
    const wrongPubkeyRes = await wrongPubkeyVerifier.verifyOrder(wrongPubkeyOrder.id);
    expect(wrongPubkeyRes.verdict).toBe('ANOMALY');
    expect(wrongPubkeyRes.credited).toBe(false);
    expect(wrongPubkeyRes.order.status).toBe('UNDER_REVIEW');
    expect(wrongPubkeyRes.anomalyReason).toContain('PAYEE_PUBKEY_MISMATCH');
    expect(await ledgerService.getMerchantLedger(merchant.id)).toHaveLength(0);
  }, 45_000);

  it('routes real Paid invoice with expired order.expiresAt to UNDER_REVIEW with 0 credits', async () => {
    const merchant = await merchantService.registerMerchant({
      businessName: `A3 Expired Paid ${Date.now()}`,
      category: 'pharmacy',
    });
    const order = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 80_000n,
      assetSymbol: 'RUSD',
      rail: 'FIBER',
    });

    await payAndWaitUntilPaid(fiberHub, fiberPayer, order.invoiceAddress!, order.paymentHash!);

    const res = await verifier.verifyOrder(order.id, {
      now: new Date(order.expiresAt.getTime() + 60_000),
    });
    expect(res.verdict).toBe('ANOMALY');
    expect(res.credited).toBe(false);
    expect(res.order.status).toBe('UNDER_REVIEW');
    expect(res.anomalyReason).toContain('ORDER_EXPIRY_EXCEEDED');
    expect(await ledgerService.getMerchantLedger(merchant.id)).toHaveLength(0);
  }, 30_000);

  it('credits strictly once under 20-way concurrent Promise.all(verifyOrder) on real paid invoice', async () => {
    const merchant = await merchantService.registerMerchant({
      businessName: `A3 Concurrent Replay ${Date.now()}`,
      category: 'supermarket',
    });
    const order = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 80_000n, // 0.5 RUSD
      assetSymbol: 'RUSD',
      rail: 'FIBER',
    });

    await payAndWaitUntilPaid(fiberHub, fiberPayer, order.invoiceAddress!, order.paymentHash!);

    // Warm up 20 pool connections so all 20 verifyOrder calls contend simultaneously on FOR UPDATE.
    await Promise.all(Array.from({ length: 20 }, () => pool.query('SELECT 1')));

    const results = await Promise.all(
      Array.from({ length: 20 }, () => verifier.verifyOrder(order.id)),
    );

    const creditedCount = results.filter((r) => r.verdict === 'CREDITED').length;
    const alreadyCount = results.filter((r) => r.verdict === 'ALREADY_CREDITED').length;
    expect(creditedCount).toBe(1);
    expect(alreadyCount).toBe(19);
    expect(results.filter((r) => r.credited)).toHaveLength(1);

    const ledgerRes = await pool.query(
      'SELECT COUNT(*)::text AS cnt FROM ledger_entries WHERE order_id = $1',
      [order.id],
    );
    expect(ledgerRes.rows[0].cnt).toBe('1');

    const events = await listVerificationEventsByOrder(pool, order.id);
    expect(events.filter((e) => e.verdict === 'CREDITED')).toHaveLength(1);
    expect(events.filter((e) => e.verdict === 'ALREADY_CREDITED').length).toBeGreaterThanOrEqual(1);
    console.info(
      `[A3-EVIDENCE] concurrent_20way order=${order.id} credited=1 already_credited_events=${events.filter((e) => e.verdict === 'ALREADY_CREDITED').length}`,
    );
  }, 45_000);

  it('rejects overdraft fail-closed and executes real WALLET L1 CKB payout on ckb-devnet', async () => {
    const merchant = await merchantService.registerMerchant({
      businessName: `A3 L1 Withdrawal Shop ${Date.now()}`,
      category: 'hardware',
      walletAddress: devnet.ckb.hub_address,
      kybStatus: 'VERIFIED',
    });

    // Fund merchant ledger via real CKB Fiber payment (100 CKB = 10,000,000,000 shannons)
    const order = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'LINK',
      amountNgnKobo: 160_000n,
      assetSymbol: 'CKB',
      rail: 'FIBER',
    });
    await payAndWaitUntilPaid(fiberHub, fiberPayer, order.invoiceAddress!, order.paymentHash!);
    const verified = await verifier.verifyOrder(order.id);
    expect(verified.verdict).toBe('CREDITED');

    // Overdraft must fail-closed before creating any withdrawal or debit row
    await expect(
      withdrawalService.requestWithdrawal({
        merchantId: merchant.id,
        destinationType: 'WALLET',
        assetSymbol: 'CKB',
        amountAsset: 100_00000001n,
      }),
    ).rejects.toBeInstanceOf(InsufficientBalanceError);
    expect(await withdrawalService.listMerchantWithdrawals(merchant.id)).toHaveLength(0);

    // Real L1 CKB payout (80 CKB = 8,000,000,000 shannons > 61 CKB cell min capacity)
    const withdrawal = await withdrawalService.requestWithdrawal({
      merchantId: merchant.id,
      destinationType: 'WALLET',
      assetSymbol: 'CKB',
      amountAsset: 80_00000000n,
    });
    expect(withdrawal.status).toBe('COMPLETED');
    expect(withdrawal.executionMode).toBe('LIVE');
    expect(withdrawal.l1TxHash).toMatch(/^0x[0-9a-f]{64}$/);

    const txStatus = await mineDevnetAndConfirmTx(devnet.ckb.rpc_url, withdrawal.l1TxHash!);
    expect(txStatus).toBe('committed');

    const remaining = await ledgerService.getMerchantAssetBalance(merchant.id, 'CKB');
    expect(remaining.creditedTotal).toBe('10000000000');
    expect(remaining.withdrawnTotal).toBe('8000000000');
    expect(remaining.availableBalance).toBe('2000000000');

    // Second overdraft check on remaining 20 CKB balance
    await expect(
      withdrawalService.requestWithdrawal({
        merchantId: merchant.id,
        destinationType: 'WALLET',
        assetSymbol: 'CKB',
        amountAsset: 70_00000000n,
      }),
    ).rejects.toBeInstanceOf(InsufficientBalanceError);

    console.info(
      `[A3-EVIDENCE] live_ckb_l1_withdrawal tx_hash=${withdrawal.l1TxHash} status=${txStatus} payment_hash=${order.paymentHash}`,
    );
  }, 45_000);

  it('validates MerchantService.updatePayoutProfile and OrderService.cancelOrder against live fiber-hub', async () => {
    const merchant = await merchantService.registerMerchant({
      businessName: `A3 Profile/Cancel Shop ${Date.now()}`,
      category: 'pharmacy',
    });

    await expect(
      merchantService.updatePayoutProfile(merchant.id, {
        walletAddress: 'ckb1qyqinvalidmainnetaddress',
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    const updated = await merchantService.updatePayoutProfile(merchant.id, {
      walletAddress: devnet.ckb.payer_address,
      kybStatus: 'VERIFIED',
    });
    expect(updated.walletAddress).toBe(devnet.ckb.payer_address);
    expect(updated.kybStatus).toBe('VERIFIED');

    const openOrder = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 80_000n,
      assetSymbol: 'RUSD',
      rail: 'FIBER',
    });
    const cancelled = await orderService.cancelOrder(openOrder.id);
    expect(cancelled.status).toBe('CANCELLED');
    expect((await fiberHub.getInvoice(openOrder.paymentHash! as HexString)).status).toBe('Cancelled');
    await expect(orderService.cancelOrder(openOrder.id)).rejects.toBeInstanceOf(OrderStateError);

    // Real paid RUSD order cannot be cancelled
    const paidOrder = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 80_000n,
      assetSymbol: 'RUSD',
      rail: 'FIBER',
    });
    await payAndWaitUntilPaid(
      fiberHub,
      fiberPayer,
      paidOrder.invoiceAddress!,
      paidOrder.paymentHash!,
    );
    await expect(orderService.cancelOrder(paidOrder.id)).rejects.toBeInstanceOf(OrderStateError);

    const verified = await verifier.verifyOrder(paidOrder.id);
    expect(verified.verdict).toBe('CREDITED');

    // Real RUSD L1 withdrawal (0.5 RUSD) via WithdrawalService syncing DB devnet data2 script
    const rusdWithdrawal = await withdrawalService.requestWithdrawal({
      merchantId: merchant.id,
      destinationType: 'WALLET',
      assetSymbol: 'RUSD',
      amountAsset: 50_000_000n,
    });
    expect(rusdWithdrawal.status).toBe('COMPLETED');
    expect(rusdWithdrawal.executionMode).toBe('LIVE');
    expect(rusdWithdrawal.l1TxHash).toMatch(/^0x[0-9a-f]{64}$/);
    const rusdTxStatus = await mineDevnetAndConfirmTx(devnet.ckb.rpc_url, rusdWithdrawal.l1TxHash!);
    expect(rusdTxStatus).toBe('committed');

    console.info(
      `[A3-EVIDENCE] live_rusd_l1_withdrawal tx_hash=${rusdWithdrawal.l1TxHash} status=${rusdTxStatus} payment_hash=${paidOrder.paymentHash}`,
    );
  }, 45_000);
});
