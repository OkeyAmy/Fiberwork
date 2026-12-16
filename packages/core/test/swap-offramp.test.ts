import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDbPool,
  createMerchant,
  createOrder,
  getAssetBySymbol,
  getSwapOrderByOrderId,
  listLedgerByMerchant,
  runMigrations,
  type Pool,
} from '@fiberpay/db';
import {
  FiberRpcClient,
  FiberRpcError,
  type HexString,
  type Script,
} from '@fiberpay/fiber-client';
import { quoteOrder } from '../src/fx-quote.js';
import {
  calculateNrsTaxBreakdown,
  createOffRampAdapterFromEnv,
  HttpNigeriaVaspAdapter,
  NIGERIAN_BANK_CATALOG,
  SandboxNigeriaVaspAdapter,
  validateNubanDestination,
} from '../src/offramp.js';
import {
  MerchantService,
  OrderService,
  ValidationError,
  WithdrawalService,
} from '../src/services.js';
import {
  computePaymentHash,
  createLndCustomerClientFromEnv,
  createLndHubClientFromEnv,
  CrossChainSwapHub,
  decryptPreimage,
  encryptPreimage,
  LndRestClient,
  LndRestError,
  verifyPreimageMatchesHash,
} from '../src/swap-hub.js';
import { StrictOrderVerifier } from '../src/verifier.js';

interface DevnetState {
  ckb: {
    rpc_url: string;
    hub_address: string;
  };
  rusd: {
    type_script: Script;
    type_script_molecule_hex: HexString;
  };
  fiber: {
    currency: 'Fibd';
    hub_rpc_url: string;
    hub_pubkey: string;
    payer_rpc_url: string;
    payer_pubkey: string;
  };
  lightning: {
    lnd_hub_url: string;
    lnd_hub_pubkey: string;
    lnd_customer_url: string;
    lnd_customer_pubkey: string;
    lnd_channel_capacity_sat: number;
  };
}

function loadRepoRoot(): string {
  return resolve(__dirname, '../../..');
}

function loadDevnetState(): DevnetState {
  const path = resolve(loadRepoRoot(), 'infra/devnet-state.json');
  if (!existsSync(path)) {
    throw new Error(`Missing ${path}; bootstrap devnet before running integration tests`);
  }
  return JSON.parse(readFileSync(path, 'utf8')) as DevnetState;
}

function loadEnvValue(key: string, fallback?: string): string {
  const fromProc = process.env[key]?.trim();
  if (fromProc) {
    return fromProc;
  }
  const envPath = resolve(loadRepoRoot(), '.env');
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      if (line.startsWith(`${key}=`)) {
        const val = line.slice(key.length + 1).trim();
        if (val) return val;
      }
    }
  }
  if (fallback !== undefined) {
    return fallback;
  }
  throw new Error(`Missing ${key} in env or .env`);
}

async function waitForLndState(
  client: LndRestClient,
  paymentHash: HexString,
  targetState: 'OPEN' | 'ACCEPTED' | 'SETTLED' | 'CANCELED',
  maxAttempts = 60,
): Promise<Awaited<ReturnType<LndRestClient['lookupInvoice']>>> {
  let latest = await client.lookupInvoice(paymentHash);
  for (let i = 0; i < maxAttempts && latest.state !== targetState; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    latest = await client.lookupInvoice(paymentHash);
  }
  return latest;
}

describe('CrossChainSwapHub (real LND + Fiber + Postgres 17) and Nigeria OffRampAdapter', () => {
  let pool: Pool;
  let devnet: DevnetState;
  let fiberHub: FiberRpcClient;
  let fiberPayer: FiberRpcClient;
  let lndHub: LndRestClient;
  let lndCustomer: LndRestClient;
  let swapHub: CrossChainSwapHub;
  let verifier: StrictOrderVerifier;
  let preimageSecret: string;

  beforeAll(async () => {
    devnet = loadDevnetState();
    pool = createDbPool(loadEnvValue('DATABASE_URL', 'postgres://fiberpay:fiberpay@127.0.0.1:5432/fiberpay'));
    await runMigrations(pool);

    preimageSecret = loadEnvValue(
      'SWAP_PREIMAGE_SECRET',
      'fiberpay-dev-swap-preimage-secret-32b',
    );

    fiberHub = new FiberRpcClient({ rpcUrl: devnet.fiber.hub_rpc_url, timeoutMs: 25_000 });
    fiberPayer = new FiberRpcClient({ rpcUrl: devnet.fiber.payer_rpc_url, timeoutMs: 25_000 });
    lndHub = createLndHubClientFromEnv({
      LND_HUB_REST_URL: devnet.lightning.lnd_hub_url,
    });
    lndCustomer = createLndCustomerClientFromEnv({
      LND_CUSTOMER_REST_URL: devnet.lightning.lnd_customer_url,
    });

    swapHub = new CrossChainSwapHub({
      pool,
      fiberHub,
      fiberPayer,
      lndHub,
      mode: 'HOLD_INVOICE_LND',
      preimageSecret,
      currency: devnet.fiber.currency,
    });

    verifier = new StrictOrderVerifier({
      pool,
      fiberClient: fiberHub,
      expectedHubPubkey: devnet.fiber.hub_pubkey,
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('connects to live regtest LND hub + customer nodes and verifies active channel', async () => {
    const [hubInfo, custInfo, hubChans, custChans] = await Promise.all([
      lndHub.getInfo(),
      lndCustomer.getInfo(),
      lndHub.listChannels(),
      lndCustomer.listChannels(),
    ]);

    expect(hubInfo.identity_pubkey).toBe(devnet.lightning.lnd_hub_pubkey);
    expect(hubInfo.synced_to_chain).toBe(true);
    expect(custInfo.identity_pubkey).toBe(devnet.lightning.lnd_customer_pubkey);
    expect(custInfo.synced_to_chain).toBe(true);
    expect(hubChans.channels.some((c) => c.active && Number(c.capacity) >= 5_000_000)).toBe(true);
    expect(custChans.channels.some((c) => c.active && Number(c.capacity) >= 5_000_000)).toBe(true);
  });

  it('encrypts preimages with AES-256-GCM and enforces SHA-256 preimage match', () => {
    const preimage = `0x${randomBytes(32).toString('hex')}` as HexString;
    const wrongPreimage = `0x${randomBytes(32).toString('hex')}` as HexString;
    const paymentHash = computePaymentHash(preimage);

    expect(paymentHash).toBe(`0x${createHash('sha256').update(Buffer.from(preimage.slice(2), 'hex')).digest('hex')}`);
    expect(verifyPreimageMatchesHash(preimage, paymentHash)).toBe(true);
    expect(verifyPreimageMatchesHash(wrongPreimage, paymentHash)).toBe(false);

    const encrypted = encryptPreimage(preimage, preimageSecret);
    expect(encrypted.startsWith('v1:')).toBe(true);
    expect(encrypted).not.toContain(preimage.slice(2));
    expect(decryptPreimage(encrypted, preimageSecret)).toBe(preimage);

    expect(() => decryptPreimage(encrypted, 'wrong-secret-key-12345')).toThrow();
    const parts = encrypted.split(':');
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${'ff'.repeat(32)}`;
    expect(() => decryptPreimage(tampered, preimageSecret)).toThrow();
  });

  it('executes end-to-end atomic Lightning -> Fiber RUSD swap and verifies credit once', async () => {
    const merchant = await createMerchant(pool, {
      businessName: 'Lagos Atomic Swap Store',
      category: 'Electronics',
      kybStatus: 'VERIFIED',
    });
    const rusd = await getAssetBySymbol(pool, 'RUSD');
    expect(rusd).not.toBeNull();

    const quote = quoteOrder({
      amountNgnKobo: 1_600_000n, // NGN 16,000.00 -> 10.00 RUSD
      assetSymbol: 'RUSD',
      rail: 'LIGHTNING',
      swapSpreadBps: 40,
      channel: 'QR',
      decimals: rusd!.decimals,
    });

    const orderService = new OrderService({
      pool,
      fiberHub,
      currency: devnet.fiber.currency,
      swapCoordinator: swapHub,
    });

    const order = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 1_600_000n,
      assetSymbol: 'RUSD',
      rail: 'LIGHTNING',
      swapSpreadBps: 40,
    });

    expect(order.status).toBe('PENDING');
    expect(order.rail).toBe('LIGHTNING');
    expect(order.swapSpreadBps).toBe(40);
    expect(order.paymentHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(order.lightningInvoice).toMatch(/^lnbcrt/);
    expect(order.invoiceAddress).toMatch(/^fibd1/);

    const paymentHash = order.paymentHash as HexString;
    const swapBefore = await getSwapOrderByOrderId(pool, order.id);
    expect(swapBefore).not.toBeNull();
    expect(swapBefore!.mode).toBe('HOLD_INVOICE_LND');
    expect(swapBefore!.status).toBe('OPEN');
    expect(swapBefore!.amountSats).toBe(quote.amountSats);
    expect(swapBefore!.feeSats).toBe(quote.feeSats);
    expect(swapBefore!.spreadBps).toBe(40);
    expect(swapBefore!.encryptedPreimage).toMatch(/^v1:/);

    expect((await lndHub.lookupInvoice(paymentHash)).state).toBe('OPEN');
    expect((await fiberHub.getInvoice(paymentHash)).status).toBe('Open');

    // Real lnd-customer pays the BOLT11 hold invoice on regtest
    const payPromise = lndCustomer.sendPaymentSync({
      paymentRequest: order.lightningInvoice!,
      feeLimitSat: 100n,
      timeoutSeconds: 30,
    });

    const lndAccepted = await waitForLndState(lndHub, paymentHash, 'ACCEPTED');
    expect(lndAccepted.state).toBe('ACCEPTED');
    expect(lndAccepted.amtPaidSats).toBe(quote.amountSats);

    // Advance swap: fiber-payer funds Fiber hold invoice (Received), verifies sha256(preimage),
    // and settles BOTH fiber-hub (Paid) and lnd-hub (SETTLED) atomically
    const settledSwap = await swapHub.advanceSwap(order.id);
    expect(settledSwap.status).toBe('SETTLED');
    expect(settledSwap.amountSats).toBe(quote.amountSats);
    expect(settledSwap.feeSats).toBe(quote.feeSats);
    expect(settledSwap.spreadBps).toBe(40);

    const [fiberAfter, lndAfter, payResult] = await Promise.all([
      fiberHub.getInvoice(paymentHash),
      lndHub.lookupInvoice(paymentHash),
      payPromise,
    ]);

    expect(fiberAfter.status).toBe('Paid');
    expect(lndAfter.state).toBe('SETTLED');
    expect(lndAfter.settled).toBe(true);
    expect(payResult.status).toBe('SUCCEEDED');
    expect(payResult.paymentHash).toBe(paymentHash);
    expect(payResult.paymentPreimage).not.toBeNull();
    expect(verifyPreimageMatchesHash(payResult.paymentPreimage!, paymentHash)).toBe(true);

    // StrictOrderVerifier credits merchant ledger exactly once after Fiber Paid
    const ver1 = await verifier.verifyOrder(order.id);
    expect(ver1.verdict).toBe('CREDITED');
    expect(ver1.credited).toBe(true);
    expect(ver1.ledgerEntry?.amount).toBe(quote.expectedAmountAsset.toString(10));
    expect(ver1.ledgerEntry?.swapFee).toBe(quote.swapFeeAsset.toString(10));

    const ver2 = await verifier.verifyOrder(order.id);
    expect(ver2.verdict).toBe('ALREADY_CREDITED');
    expect(ver2.credited).toBe(false);

    console.info(
      JSON.stringify({
        event: 'atomic_swap_settled',
        orderId: order.id,
        paymentHash,
        lndStateBefore: lndAccepted.state,
        lndStateAfter: lndAfter.state,
        fiberStatusAfter: fiberAfter.status,
        amountSats: settledSwap.amountSats.toString(),
        feeSats: settledSwap.feeSats.toString(),
        spreadBps: settledSwap.spreadBps,
        verifierVerdict: ver1.verdict,
      }),
    );
  }, 45_000);

  it('rejects out-of-bounds spread (<30 or >50 bps) and wrong SHA-256 preimages', async () => {
    const merchant = await createMerchant(pool, {
      businessName: 'Preimage Guard Store',
      category: 'Retail',
    });
    const rusd = await getAssetBySymbol(pool, 'RUSD');
    const expiresAt = new Date(Date.now() + 15 * 60_000);

    for (const badSpread of [0, 29, 51, 100, 40.5]) {
      const dummyOrder = await createOrder(pool, {
        merchantId: merchant.id,
        channel: 'QR',
        amountNgnKobo: 100_000n,
        assetSymbol: 'RUSD',
        expectedAssetScript: rusd!.typeScript,
        expectedAssetScriptMoleculeHex: rusd!.typeScriptMoleculeHex,
        expectedAmount: '100000000',
        rail: 'LIGHTNING',
        swapSpreadBps: 40,
        expiresAt,
      });

      await expect(
        swapHub.createLightningSwapOrder({
          orderId: dummyOrder.id,
          amountNgnKobo: 100_000n,
          assetSymbol: 'RUSD',
          expectedAmountAsset: 100_000_000n,
          amountSats: 1_000n,
          feeSats: 4n,
          spreadBps: badSpread,
          expirySeconds: 600,
          description: `fiberpay:merchant:${merchant.id}:order:${dummyOrder.id}`,
          udtTypeScript: devnet.rusd.type_script,
        }),
      ).rejects.toThrow(RangeError);
    }

    // Create a real swap, fund both hold sides, then verify wrong preimage rejection at
    // CrossChainSwapHub, FiberRpcClient, and LndRestClient before restoring & settling cleanly.
    const order = await createOrder(pool, {
      merchantId: merchant.id,
      channel: 'LINK',
      amountNgnKobo: 320_000n,
      assetSymbol: 'RUSD',
      expectedAssetScript: rusd!.typeScript,
      expectedAssetScriptMoleculeHex: rusd!.typeScriptMoleculeHex,
      expectedAmount: '200000000',
      rail: 'LIGHTNING',
      swapSpreadBps: 35,
      expiresAt,
    });

    const created = await swapHub.createLightningSwapOrder({
      orderId: order.id,
      amountNgnKobo: 320_000n,
      assetSymbol: 'RUSD',
      expectedAmountAsset: 200_000_000n,
      amountSats: 2_115n,
      feeSats: 7n,
      spreadBps: 35,
      expirySeconds: 900,
      description: `fiberpay:merchant:${merchant.id}:order:${order.id}`,
      udtTypeScript: devnet.rusd.type_script,
    });

    const payPromise = lndCustomer.sendPaymentSync({
      paymentRequest: created.lightningInvoice,
      feeLimitSat: 100n,
      timeoutSeconds: 30,
    });

    const lndAccepted = await waitForLndState(lndHub, created.paymentHash, 'ACCEPTED');
    expect(lndAccepted.state).toBe('ACCEPTED');

    // Swap DB encrypted_preimage temporarily with an encrypted wrong preimage
    const originalEncrypted = created.swapOrder.encryptedPreimage!;
    const wrongPreimage = `0x${randomBytes(32).toString('hex')}` as HexString;
    const tamperedEncrypted = encryptPreimage(wrongPreimage, preimageSecret);

    await pool.query('UPDATE swap_orders SET encrypted_preimage = $1 WHERE order_id = $2', [
      tamperedEncrypted,
      order.id,
    ]);

    await expect(swapHub.advanceSwap(order.id)).rejects.toThrow(/SHA-256 mismatch/i);
    expect((await fiberHub.getInvoice(created.paymentHash)).status).toBe('Received');
    expect((await lndHub.lookupInvoice(created.paymentHash)).state).toBe('ACCEPTED');

    // Direct node-level wrong-preimage rejection on BOTH Fiber and LND
    await expect(
      fiberHub.settleInvoice({
        payment_hash: created.paymentHash,
        payment_preimage: wrongPreimage,
      }),
    ).rejects.toBeInstanceOf(FiberRpcError);

    await expect(lndHub.settleInvoice(wrongPreimage)).rejects.toBeInstanceOf(LndRestError);

    // Restore valid encrypted preimage and settle cleanly so zero HTLCs remain locked
    await pool.query('UPDATE swap_orders SET encrypted_preimage = $1 WHERE order_id = $2', [
      originalEncrypted,
      order.id,
    ]);
    const settled = await swapHub.advanceSwap(order.id);
    expect(settled.status).toBe('SETTLED');
    const payRes = await payPromise;
    expect(payRes.status).toBe('SUCCEEDED');

    console.info(
      JSON.stringify({
        event: 'wrong_preimage_rejected_then_settled',
        orderId: order.id,
        paymentHash: created.paymentHash,
        finalStatus: settled.status,
        payStatus: payRes.status,
      }),
    );
  }, 45_000);

  it('performs real bilateral cancelSwap on both LND and Fiber with zero ledger credits', async () => {
    const merchant = await createMerchant(pool, {
      businessName: 'Bilateral Cancel Store',
      category: 'Services',
    });
    const orderService = new OrderService({
      pool,
      fiberHub,
      currency: devnet.fiber.currency,
      swapCoordinator: swapHub,
    });

    // Case 1: Cancel before any payment (OPEN on LND, Open on Fiber)
    const openOrder = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 160_000n,
      assetSymbol: 'RUSD',
      rail: 'LIGHTNING',
      swapSpreadBps: 30,
    });
    const openHash = openOrder.paymentHash as HexString;

    const cancelledOpen = await orderService.cancelOrder(openOrder.id);
    expect(cancelledOpen.status).toBe('CANCELLED');
    expect((await getSwapOrderByOrderId(pool, openOrder.id))?.status).toBe('CANCELLED');
    expect((await lndHub.lookupInvoice(openHash)).state).toBe('CANCELED');
    expect((await fiberHub.getInvoice(openHash)).status).toBe('Cancelled');

    // Case 2: Cancel while LND hold invoice is ACCEPTED (in-flight HTLC refunded)
    const acceptedOrder = await orderService.createOrder({
      merchantId: merchant.id,
      channel: 'LINK',
      amountNgnKobo: 160_000n,
      assetSymbol: 'RUSD',
      rail: 'LIGHTNING',
      swapSpreadBps: 50,
    });
    const acceptedHash = acceptedOrder.paymentHash as HexString;

    const payPromise = lndCustomer.sendPaymentSync({
      paymentRequest: acceptedOrder.lightningInvoice!,
      feeLimitSat: 100n,
      timeoutSeconds: 30,
    });
    expect((await waitForLndState(lndHub, acceptedHash, 'ACCEPTED')).state).toBe('ACCEPTED');

    const cancelledAccepted = await swapHub.cancelSwap(acceptedOrder.id);
    expect(cancelledAccepted.status).toBe('CANCELLED');

    const [lndAfter, fiberAfter, payRes, verifyRes, ledgerRows] = await Promise.all([
      waitForLndState(lndHub, acceptedHash, 'CANCELED'),
      fiberHub.getInvoice(acceptedHash),
      payPromise,
      verifier.verifyOrder(acceptedOrder.id),
      listLedgerByMerchant(pool, merchant.id),
    ]);

    expect(lndAfter.state).toBe('CANCELED');
    expect(fiberAfter.status).toBe('Cancelled');
    expect(payRes.status).toBe('FAILED');
    expect(verifyRes.verdict).toBe('CANCELLED');
    expect(verifyRes.credited).toBe(false);
    expect(ledgerRows).toHaveLength(0);

    console.info(
      JSON.stringify({
        event: 'bilateral_cancel_verified',
        openOrderHash: openHash,
        acceptedOrderHash: acceptedHash,
        lndState: lndAfter.state,
        fiberStatus: fiberAfter.status,
        ledgerCredits: ledgerRows.length,
      }),
    );
  }, 45_000);

  it('enforces NRS Circular 2026/21 across n=50 amounts, Nigerian bank NUBAN, and OffRampAdapter modes', async () => {
    // 50 distinct integer kobo amounts (small, edge, retail, commercial, > Number.MAX_SAFE_INTEGER)
    const amounts: bigint[] = [
      0n,
      1n,
      50n,
      99n,
      100n,
      666n,
      667n,
      1_000n,
      9_999n,
      10_000n,
      25_000n,
      50_000n,
      75_555n,
      100_000n,
      123_456n,
      250_000n,
      500_000n,
      999_999n,
      1_000_000n,
      1_500_000n,
      2_500_000n,
      5_000_000n,
      7_777_777n,
      10_000_000n,
      15_432_100n,
      25_000_000n,
      49_999_999n,
      50_000_000n,
      75_000_000n,
      100_000_000n,
      125_500_000n,
      250_000_000n,
      500_000_000n,
      750_000_000n,
      1_000_000_000n,
      2_500_000_000n,
      5_000_000_000n,
      10_000_000_000n,
      25_000_000_000n,
      50_000_000_000n,
      100_000_000_000n,
      250_000_000_000n,
      500_000_000_000n,
      1_000_000_000_000n,
      5_000_000_000_000n,
      9_007_199_254_740_991n,
      9_007_199_254_740_993n,
      50_000_000_000_000_000n,
      999_999_999_999_999_999n,
      4_500_000_000_000_000_000n,
    ];
    expect(amounts).toHaveLength(50);

    for (const gross of amounts) {
      const tax = calculateNrsTaxBreakdown(gross);
      expect(tax.stampDutyBps).toBe(150n);
      expect(tax.vatBps).toBe(0n);
      expect(tax.vatNgnKobo).toBe(0n);
      expect(tax.stampDutyNgnKobo).toBe((gross * 150n) / 10_000n);
      expect(tax.netAmountNgnKobo + tax.stampDutyNgnKobo).toBe(gross);
      expect(tax.circularRef).toBe('NRS-2026-21');
    }
    expect(() => calculateNrsTaxBreakdown(-1n)).toThrow(RangeError);

    // Nigerian bank catalog & NUBAN validation
    for (const code of ['058', '044', '057', '033', '50515', '999992', '50211']) {
      expect(NIGERIAN_BANK_CATALOG.some((b) => b.code === code)).toBe(true);
      const valid = validateNubanDestination({
        bankCode: code,
        bankAccountNumber: '0123456789',
        bankAccountName: 'Test Merchant Ltd',
      });
      expect(valid.valid).toBe(true);
    }

    expect(validateNubanDestination({ bankCode: '058', bankAccountNumber: '123456789' }).valid).toBe(
      false,
    );
    expect(
      validateNubanDestination({ bankCode: '058', bankAccountNumber: '01234567890' }).valid,
    ).toBe(false);
    expect(
      validateNubanDestination({ bankCode: '058', bankAccountNumber: '01234ABC89' }).valid,
    ).toBe(false);
    expect(
      validateNubanDestination({ bankCode: '999', bankAccountNumber: '0123456789' }).valid,
    ).toBe(false);

    // Env adapter factory + Sandbox & LIVE HTTP boundary checks
    const sandbox = createOffRampAdapterFromEnv({});
    expect(sandbox).toBeInstanceOf(SandboxNigeriaVaspAdapter);
    expect(sandbox.executionMode).toBe('SIMULATED');
    expect(sandbox.providerName).toBe('Nigeria-VASP-Sandbox');

    const payout = await sandbox.disburseNgn({
      withdrawalId: randomUUID(),
      merchantId: randomUUID(),
      bankCode: '058',
      bankAccountNumber: '0123456789',
      bankAccountName: 'Zuri Foods',
      grossAmountNgnKobo: 1_000_000n,
      assetSymbol: 'RUSD',
      amountAsset: '625000000',
    });
    expect(payout.executionMode).toBe('SIMULATED');
    expect(payout.status).toBe('COMPLETED');
    expect(payout.providerRef).toMatch(/^vasp-sim-/);
    expect(payout.taxBreakdown.stampDutyNgnKobo).toBe(15_000n);
    expect(payout.taxBreakdown.vatNgnKobo).toBe(0n);
    expect(payout.taxBreakdown.netAmountNgnKobo).toBe(985_000n);

    const liveAdapter = createOffRampAdapterFromEnv({
      VASP_API_URL: 'https://vasp.example.ng',
      VASP_API_KEY: 'live-vasp-key',
    });
    expect(liveAdapter).toBeInstanceOf(HttpNigeriaVaspAdapter);
    expect(liveAdapter.executionMode).toBe('LIVE');

    expect(() => createOffRampAdapterFromEnv({ VASP_API_URL: 'https://vasp.example.ng' })).toThrow();
    expect(() => createOffRampAdapterFromEnv({ VASP_API_KEY: 'only-key' })).toThrow();

    // End-to-end integration with MerchantService + WithdrawalService + Postgres 17
    const merchantSvc = new MerchantService({ pool, offRampGateway: sandbox });
    const noWalletBankMerchant = await merchantSvc.registerMerchant({
      businessName: 'No Wallet Bank Store',
      category: 'Retail',
      bankCode: '50515',
      bankAccountNumber: '0123456789',
      bankAccountName: 'No Wallet Bank Store Ltd',
      kybStatus: 'VERIFIED',
    });
    const bankMerchant = await merchantSvc.registerMerchant({
      businessName: 'Ikeja Bank OffRamp Store',
      category: 'Retail',
      walletAddress: devnet.ckb.hub_address,
      bankCode: '50515',
      bankAccountNumber: '0123456789',
      bankAccountName: 'Ikeja Bank OffRamp Store Ltd',
      kybStatus: 'VERIFIED',
    });

    // Fund merchant ledger via real Fiber payment verified by StrictOrderVerifier
    const orderSvc = new OrderService({
      pool,
      fiberHub,
      currency: devnet.fiber.currency,
    });
    const fiberOrder = await orderSvc.createOrder({
      merchantId: bankMerchant.id,
      channel: 'QR',
      amountNgnKobo: 1_600_000n, // 10 RUSD
      assetSymbol: 'RUSD',
      rail: 'FIBER',
      swapSpreadBps: 0,
    });
    await fiberPayer.sendPayment({ invoice: fiberOrder.invoiceAddress! });
    let paidInv = await fiberHub.getInvoice(fiberOrder.paymentHash as HexString);
    for (let i = 0; i < 40 && paidInv.status !== 'Paid'; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      paidInv = await fiberHub.getInvoice(fiberOrder.paymentHash as HexString);
    }
    expect(paidInv.status).toBe('Paid');
    const ver = await verifier.verifyOrder(fiberOrder.id);
    expect(ver.verdict).toBe('CREDITED');

    const { CkbL1PayoutClient } = await import('@fiberpay/fiber-client');
    const withdrawalSvc = new WithdrawalService({
      pool,
      ckbPayoutClient: new CkbL1PayoutClient({ network: 'devnet', rpcUrl: devnet.ckb.rpc_url }),
      offRampGateway: sandbox,
    });

    await expect(
      withdrawalSvc.requestWithdrawal({
        merchantId: noWalletBankMerchant.id,
        destinationType: 'BANK',
        assetSymbol: 'RUSD',
        amountAsset: 1_00000000n,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    const withdrawal = await withdrawalSvc.requestWithdrawal({
      merchantId: bankMerchant.id,
      destinationType: 'BANK',
      assetSymbol: 'RUSD',
      amountAsset: 10_00000000n,
    });

    expect(withdrawal.status).toBe('COMPLETED');
    expect(withdrawal.executionMode).toBe('SIMULATED');
    expect(withdrawal.amountNgnKobo).toBe(1_600_000n);
    expect(withdrawal.stampDutyNgnKobo).toBe(24_000n);
    expect(withdrawal.vatNgnKobo).toBe(0n);
    expect(withdrawal.netAmountNgnKobo).toBe(1_576_000n);
    expect(withdrawal.providerRef).toMatch(/^vasp-sim-/);

    console.info(
      JSON.stringify({
        event: 'nrs_offramp_verified',
        nrsAmountsTested: amounts.length,
        stampDutyBps: '150',
        vatNgnKobo: withdrawal.vatNgnKobo.toString(),
        sampleWithdrawalGrossKobo: withdrawal.amountNgnKobo?.toString(),
        sampleWithdrawalNetKobo: withdrawal.netAmountNgnKobo?.toString(),
        executionMode: withdrawal.executionMode,
      }),
    );
  }, 30_000);
});
