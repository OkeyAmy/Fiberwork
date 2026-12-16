import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { ccc } from '@ckb-ccc/core';
import { FiberPay, FiberPayError } from '@fiberpay/checkout-sdk';
import { encodeScriptMoleculeHex, type HexString } from '@fiberpay/fiber-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadApiConfig } from '../src/config.js';
import { buildApp, type FiberPayApp } from '../src/server.js';

const requireFromHere = createRequire(import.meta.url);
const cccEntryPath = requireFromHere.resolve('@ckb-ccc/core');
const { Wallet: EthersWallet } = requireFromHere(
  requireFromHere.resolve('ethers', { paths: [cccEntryPath] }),
) as { Wallet: { createRandom(): { address: string; signMessage(msg: string): Promise<string> } } };

async function signedWalletLogin(
  app: FiberPayApp,
  wallet: { address: string; signMessage(msg: string): Promise<string> },
  opts?: { shopName?: string; role?: 'CUSTOMER' | 'MERCHANT' | 'BOTH' },
) {
  const chRes = await app.inject({
    method: 'POST',
    url: '/api/auth/challenge',
    payload: { evmAddress: wallet.address },
  });
  expect(chRes.statusCode).toBe(201);
  const ch = chRes.json() as { nonce: string; message: string };
  const signature = await wallet.signMessage(ch.message);
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/wallet-login',
    payload: {
      evmAddress: wallet.address,
      walletProvider: 'MetaMask',
      nonce: ch.nonce,
      signature,
      role: opts?.role ?? 'BOTH',
      shopName: opts?.shopName,
    },
  });
  return loginRes;
}

interface SseEventFrame {
  type: string;
  timestamp: string;
  order: {
    id: string;
    status: string;
    paymentHash?: string | null;
    [key: string]: unknown;
  };
  verification?: {
    verdict: string;
    credited: boolean;
    [key: string]: unknown;
  } | null;
  swapOrder?: {
    status: string;
    amountSats?: string;
    feeSats?: string;
    encryptedPreimage?: unknown;
    [key: string]: unknown;
  } | null;
}

class SseTestClient {
  private readonly controller = new AbortController();
  private readonly events: SseEventFrame[] = [];
  private readonly waiters: Array<() => void> = [];
  private pumpPromise: Promise<void> | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  async connect(url: string): Promise<void> {
    const res = await fetch(url, {
      headers: { accept: 'text/event-stream' },
      signal: this.controller.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`SSE connect failed (${res.status}) for ${url}`);
    }
    this.reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    this.pumpPromise = (async () => {
      try {
        while (this.reader) {
          const { done, value } = await this.reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let sepIdx = buffer.indexOf('\n\n');
          while (sepIdx !== -1) {
            const rawBlock = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            const dataLines = rawBlock
              .split(/\r?\n/)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());
            if (dataLines.length > 0) {
              const parsed = JSON.parse(dataLines.join('\n')) as SseEventFrame;
              this.events.push(parsed);
              for (const wake of this.waiters.splice(0)) {
                wake();
              }
            }
            sepIdx = buffer.indexOf('\n\n');
          }
        }
      } catch {
        // Expected on abort/close.
      }
    })();
  }

  async waitFor(
    predicate: (evt: SseEventFrame) => boolean,
    timeoutMs = 15_000,
  ): Promise<SseEventFrame> {
    const existing = this.events.find(predicate);
    if (existing) {
      return existing;
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const match = this.events.find(predicate);
      if (match) {
        return match;
      }
    }
    throw new Error(
      `Timed out waiting for SSE event after ${timeoutMs}ms (received=${JSON.stringify(this.events.map((e) => ({ type: e.type, status: e.order?.status })))})`,
    );
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.reader?.cancel().catch(() => {});
    await this.pumpPromise?.catch(() => {});
  }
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

describe('FiberPay REST + SSE API & UI (Zero-Mock Live Devnet E2E)', () => {
  let app: FiberPayApp;
  let baseUrl: string;
  let devnetAddressA: string;
  let devnetAddressB: string;
  let defaultAuthHeaders: Record<string, string>;
  const adminApiKey = `fp_admin_test_${randomBytes(12).toString('hex')}`;

  beforeAll(async () => {
    const config = loadApiConfig({
      env: {
        ...process.env,
        ADMIN_API_KEY: adminApiKey,
      },
    });
    app = await buildApp({
      config,
      runMigrationsOnStart: true,
      enablePoller: true,
      logger: false,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind ephemeral port for API test server');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const primaryLoginRes = await signedWalletLogin(app, EthersWallet.createRandom());
    expect(primaryLoginRes.statusCode).toBe(201);
    defaultAuthHeaders = { authorization: `Bearer ${primaryLoginRes.json().token as string}` };

    const client = await app.ctx.ckbPayoutClient.getActiveClient();
    const privKey = app.ctx.config.ckbPayoutPrivateKey;
    if (!privKey) {
      throw new Error('CKB_PAYOUT_PRIVATE_KEY is required in .env for live L1 withdrawal test');
    }
    devnetAddressA = await new ccc.SignerCkbPrivateKey(client, privKey).getRecommendedAddress();
    devnetAddressB = await new ccc.SignerCkbPrivateKey(
      client,
      `0x${'22'.repeat(32)}`,
    ).getRecommendedAddress();
  }, 30_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('serves health, live Fiber/LND/CKB status, customer wallet, assets, banks, UI, and WASM COOP/COEP headers', async () => {
    const healthRes = await app.inject({ method: 'GET', url: '/api/health' });
    expect(healthRes.statusCode).toBe(200);
    const health = healthRes.json();
    expect(health.ok).toBe(true);
    expect(health.modes.network).toBe('devnet');
    expect(health.modes.fiberCurrency).toBe('Fibd');
    expect(health.modes.offRampMode).toBe('SIMULATED');
    expect(health.modes.ckbL1Mode).toBe('LIVE');
    expect(health.checks.postgres.ok).toBe(true);
    expect(health.checks.fiberHub.ok).toBe(true);
    expect(health.checks.fiberHub.version).toBe('0.11.0-rc2');
    expect(health.checks.fiberPayer.ok).toBe(true);
    expect(health.checks.fiberPayer.version).toBe('0.11.0-rc2');
    expect(health.checks.lndHub.ok).toBe(true);
    expect(health.checks.lndCustomer.ok).toBe(true);
    expect(health.checks.ckb.ok).toBe(true);
    expect(Number(health.checks.ckb.tipBlock)).toBeGreaterThan(0);

    const statusRes = await app.inject({ method: 'GET', url: '/api/fiber/status' });
    expect(statusRes.statusCode).toBe(200);
    const status = statusRes.json();
    expect(status.fiberHub.channels.length).toBeGreaterThanOrEqual(2);
    expect(status.fiberPayer.channels.length).toBeGreaterThanOrEqual(2);
    expect(status.lndHub.channels.length).toBeGreaterThanOrEqual(1);
    expect(status.lndCustomer.channels.length).toBeGreaterThanOrEqual(1);

    const walletRes = await app.inject({ method: 'GET', url: '/api/customer-wallet/status' });
    expect(walletRes.statusCode).toBe(200);
    const wallet = walletRes.json();
    expect(wallet.fiberPayer.balances.some((b: { assetSymbol: string }) => b.assetSymbol === 'RUSD')).toBe(true);
    expect(wallet.fiberPayer.balances.some((b: { assetSymbol: string }) => b.assetSymbol === 'CKB')).toBe(true);
    expect(BigInt(wallet.lndCustomer.totalLocalBalanceSats)).toBeGreaterThan(0n);

    const banksRes = await app.inject({ method: 'GET', url: '/api/banks' });
    expect(banksRes.statusCode).toBe(200);
    expect(banksRes.json().banks.some((b: { code: string }) => b.code === '058')).toBe(true);

    const assetsRes = await app.inject({ method: 'GET', url: '/api/assets' });
    expect(assetsRes.statusCode).toBe(200);
    const rusdAsset = assetsRes.json().assets.find((a: { symbol: string }) => a.symbol === 'RUSD');
    expect(rusdAsset).toBeDefined();
    expect(rusdAsset.typeScript.hash_type).toBe('data2');

    // Dynamic UDT asset whitelist with canonical Molecule bytes
    const dynSymbol = `TUDT${Date.now().toString().slice(-5)}`;
    const dynScript = {
      code_hash: `0x${'ab'.repeat(32)}` as HexString,
      hash_type: 'data2' as const,
      args: `0x${randomBytes(32).toString('hex')}` as HexString,
    };
    const createAssetRes = await app.inject({
      method: 'POST',
      url: '/api/assets',
      headers: { authorization: `Bearer ${adminApiKey}` },
      payload: {
        symbol: dynSymbol,
        name: 'Dynamic Test UDT',
        decimals: 8,
        typeScript: dynScript,
      },
    });
    expect(createAssetRes.statusCode).toBe(201);
    const createdAsset = createAssetRes.json().asset;
    expect(createdAsset.typeScriptMoleculeHex).toBe(encodeScriptMoleculeHex(dynScript));
    expect(app.ctx.ckbPayoutClient.assetRegistry.get(dynSymbol)?.moleculeHex).toBe(
      encodeScriptMoleculeHex(dynScript),
    );
    await app.ctx.pool.query('DELETE FROM assets_whitelist WHERE symbol = $1', [dynSymbol]);

    // Verify UI HTML, shareable /pay/:orderId fallback, and /vendor/fiber-js/ WASM bundle + COOP/COEP headers
    const uiRes = await app.inject({ method: 'GET', url: '/' });
    expect(uiRes.statusCode).toBe(200);
    expect(uiRes.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(uiRes.headers['cross-origin-embedder-policy']).toBe('require-corp');
    expect(uiRes.body).toContain('Counter POS');
    expect(uiRes.body).toContain('Browser WASM Node');

    const payRes = await app.inject({
      method: 'GET',
      url: '/pay/00000000-0000-0000-0000-000000000001',
    });
    expect(payRes.statusCode).toBe(200);
    expect(payRes.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(payRes.headers['cross-origin-embedder-policy']).toBe('require-corp');
    expect(payRes.body).toContain('/app.js');

    const appJsRes = await app.inject({ method: 'GET', url: '/app.js' });
    expect(appJsRes.statusCode).toBe(200);
    expect(appJsRes.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(appJsRes.headers['cross-origin-embedder-policy']).toBe('require-corp');
    expect(appJsRes.body).toContain('/vendor/fiber-js/index.js');

    const vendorRes = await app.inject({ method: 'GET', url: '/vendor/fiber-js/index.js' });
    expect(vendorRes.statusCode).toBe(200);
    expect(vendorRes.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(vendorRes.headers['cross-origin-embedder-policy']).toBe('require-corp');
    expect(vendorRes.body).toContain('SharedArrayBuffer');
    expect(vendorRes.body).toContain('parseInvoice');
  }, 30_000);

  it('onboards merchants, validates Nigerian NUBAN & CKB addresses, and updates payout profiles', async () => {
    const badAddrRes = await app.inject({
      method: 'POST',
      url: '/api/merchants',
      headers: defaultAuthHeaders,
      payload: {
        businessName: 'Invalid Addr Store',
        category: 'Retail',
        walletAddress: 'ckb1qyqinvalidmainnetaddress',
      },
    });
    expect(badAddrRes.statusCode).toBe(400);
    expect(badAddrRes.json().error).toBe('VALIDATION_ERROR');

    const badNubanRes = await app.inject({
      method: 'POST',
      url: '/api/merchants',
      headers: defaultAuthHeaders,
      payload: {
        businessName: 'Invalid Bank Store',
        category: 'Retail',
        bankCode: '058',
        bankAccountNumber: '12345',
      },
    });
    expect(badNubanRes.statusCode).toBe(400);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/merchants',
      headers: defaultAuthHeaders,
      payload: {
        businessName: `A5 Api Shop ${Date.now()}`,
        category: 'Groceries & Provisions',
        bankCode: '058',
        bankAccountNumber: '0123456789',
        bankAccountName: 'Mama Nkechi Store',
        walletAddress: devnetAddressA,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const merchant = createRes.json().merchant;
    expect(merchant.bankCode).toBe('058');
    expect(merchant.walletAddress).toBe(devnetAddressA);

    const listRes = await app.inject({ method: 'GET', url: '/api/merchants', headers: defaultAuthHeaders });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().merchants.some((m: { id: string }) => m.id === merchant.id)).toBe(true);

    const badPatch = await app.inject({
      method: 'PATCH',
      url: `/api/merchants/${merchant.id}/payout-profile`,
      headers: defaultAuthHeaders,
      payload: { walletAddress: 'not-a-ckb-address' },
    });
    expect(badPatch.statusCode).toBe(400);

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/merchants/${merchant.id}/payout-profile`,
      headers: defaultAuthHeaders,
      payload: { walletAddress: devnetAddressB },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().merchant.walletAddress).toBe(devnetAddressB);
  }, 20_000);

  it('executes real Fiber RUSD & CKB orders, pushes real HTTP SSE updates, and prevents replay', async () => {
    const mRes = await app.inject({
      method: 'POST',
      url: '/api/merchants',
      headers: defaultAuthHeaders,
      payload: {
        businessName: `A5 Fiber E2E ${Date.now()}`,
        category: 'Pharmacy',
        walletAddress: devnetAddressB,
      },
    });
    const merchantId = mRes.json().merchant.id as string;

    // 1. Real RUSD QR order via HTTP fetch
    const createOrderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...defaultAuthHeaders },
      body: JSON.stringify({
        merchantId,
        channel: 'QR',
        amountNgn: '1600',
        assetSymbol: 'RUSD',
        rail: 'FIBER',
      }),
    });
    expect(createOrderRes.status).toBe(201);
    const created = await createOrderRes.json();
    const orderId = created.order.id as string;
    expect(created.order.amountNgnKobo).toBe('160000');
    expect(created.order.expectedAmount).toBe('100000000'); // 1.00 RUSD
    expect(created.order.swapSpreadBps).toBe(0);
    expect(created.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(created.checkoutUrl).toBe(`/pay/${orderId}`);

    // Connect live SSE stream over real TCP socket
    const sse = new SseTestClient();
    await sse.connect(`${baseUrl}/api/orders/${orderId}/events`);
    try {
      const initialFrame = await sse.waitFor(
        (evt) => evt.type === 'order_update' && evt.order.status === 'PENDING',
      );
      expect(initialFrame.order.id).toBe(orderId);

      // Trigger REAL payment from connected fiber-payer node
      const payRes = await fetch(`${baseUrl}/api/customer-wallet/fiber/pay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orderId }),
      });
      expect(payRes.status).toBe(200);
      const payData = await payRes.json();
      expect(payData.payment.status).toBe('Success');
      expect(['CREDITED', 'ALREADY_CREDITED']).toContain(payData.verification.verdict);
      expect(payData.order.status).toBe('PAID');

      const paidFrame = await sse.waitFor(
        (evt) => evt.type === 'order_update' && evt.order.status === 'PAID',
      );
      expect(paidFrame.order.id).toBe(orderId);
    } finally {
      await sse.close();
    }

    // Order details include verificationEvents & merchant & QR
    const detailRes = await app.inject({ method: 'GET', url: `/api/orders/${orderId}` });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json();
    expect(detail.order.status).toBe('PAID');
    expect(detail.merchant.id).toBe(merchantId);
    expect(detail.verificationEvents.some((e: { verdict: string }) => e.verdict === 'CREDITED')).toBe(
      true,
    );

    // Replay verify -> ALREADY_CREDITED, single ledger row
    const replayRes = await app.inject({ method: 'POST', url: `/api/orders/${orderId}/verify` });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json().verification.verdict).toBe('ALREADY_CREDITED');
    expect(replayRes.json().verification.credited).toBe(false);

    // 2. Real CKB LINK order (100 CKB)
    const ckbOrderRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: defaultAuthHeaders,
      payload: {
        merchantId,
        channel: 'LINK',
        amountNgnKobo: '160000',
        assetSymbol: 'CKB',
        rail: 'FIBER',
      },
    });
    expect(ckbOrderRes.statusCode).toBe(201);
    const ckbOrderId = ckbOrderRes.json().order.id as string;

    const payCkbRes = await app.inject({
      method: 'POST',
      url: '/api/customer-wallet/fiber/pay',
      payload: { orderId: ckbOrderId },
    });
    expect(payCkbRes.statusCode).toBe(200);
    expect(payCkbRes.json().order.status).toBe('PAID');

    const ledgerRes = await app.inject({
      method: 'GET',
      url: `/api/merchants/${merchantId}/ledger`,
      headers: defaultAuthHeaders,
    });
    expect(ledgerRes.statusCode).toBe(200);
    const entries = ledgerRes.json().entries;
    expect(entries).toHaveLength(2);
    expect(entries.every((e: { swapFee: string }) => e.swapFee === '0')).toBe(true);

    console.info(
      JSON.stringify({
        event: 'a5_fiber_sse_e2e_verified',
        rusdOrderId: orderId,
        rusdPaymentHash: detail.order.paymentHash,
        ckbOrderId,
      }),
    );
  }, 45_000);

  it('executes real Bitcoin Lightning -> Fiber RUSD atomic swap via customer wallet and bilateral cancel', async () => {
    const mRes = await app.inject({
      method: 'POST',
      url: '/api/merchants',
      headers: defaultAuthHeaders,
      payload: {
        businessName: `A5 Lightning Swap ${Date.now()}`,
        category: 'Electronics',
      },
    });
    const merchantId = mRes.json().merchant.id as string;

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: defaultAuthHeaders,
      payload: {
        merchantId,
        channel: 'LINK',
        amountNgnKobo: '160000',
        assetSymbol: 'RUSD',
        rail: 'LIGHTNING',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    const lnOrderId = created.order.id as string;
    expect(created.order.lightningInvoice).toMatch(/^lnbcrt/);
    expect(created.order.invoiceAddress).toMatch(/^fibd1/);
    expect(created.swapOrder.status).toBe('OPEN');
    expect(created.swapOrder.encryptedPreimage).toBeUndefined();

    const sse = new SseTestClient();
    await sse.connect(`${baseUrl}/api/orders/${lnOrderId}/events`);
    try {
      await sse.waitFor((evt) => evt.type === 'order_update' && evt.order.status === 'PENDING');

      const payRes = await fetch(`${baseUrl}/api/customer-wallet/lightning/pay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orderId: lnOrderId }),
      });
      expect(payRes.status).toBe(200);
      const paid = await payRes.json();
      expect(paid.lndPayment.status).toBe('SUCCEEDED');
      expect(paid.swapOrder.status).toBe('SETTLED');
      expect(paid.swapOrder.encryptedPreimage).toBeUndefined();
      expect(paid.order.status).toBe('PAID');
      expect(['CREDITED', 'ALREADY_CREDITED']).toContain(paid.verification.verdict);

      const paidEvt = await sse.waitFor(
        (evt) => evt.type === 'order_update' && evt.order.status === 'PAID',
      );
      expect(paidEvt.order.id).toBe(lnOrderId);
    } finally {
      await sse.close();
    }

    const ledgerRes = await app.inject({
      method: 'GET',
      url: `/api/merchants/${merchantId}/ledger`,
      headers: defaultAuthHeaders,
    });
    expect(ledgerRes.statusCode).toBe(200);
    const entries = ledgerRes.json().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].swapFee).toBe('400000'); // 0.4% of 100_000_000 = 400_000

    // Open Lightning order cancellation + rejecting payment on cancelled order
    const cancelOrderRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: defaultAuthHeaders,
      payload: {
        merchantId,
        channel: 'QR',
        amountNgn: '800',
        assetSymbol: 'RUSD',
        rail: 'LIGHTNING',
      },
    });
    expect(cancelOrderRes.statusCode).toBe(201);
    const cancelOrderId = cancelOrderRes.json().order.id as string;

    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/orders/${cancelOrderId}/cancel`,
      headers: defaultAuthHeaders,
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().order.status).toBe('CANCELLED');
    expect(cancelled.json().swapOrder.status).toBe('CANCELLED');

    const payCancelled = await app.inject({
      method: 'POST',
      url: '/api/customer-wallet/lightning/pay',
      payload: { orderId: cancelOrderId },
    });
    expect(payCancelled.statusCode).toBe(409);

    console.info(
      JSON.stringify({
        event: 'a5_lightning_swap_e2e_verified',
        lnOrderId,
        paymentHash: created.order.paymentHash,
      }),
    );
  }, 45_000);

  it('executes real WALLET CKB L1 withdrawal, NRS BANK withdrawal, and overdraft 409 rejection', async () => {
    const mRes = await app.inject({
      method: 'POST',
      url: '/api/merchants',
      headers: defaultAuthHeaders,
      payload: {
        businessName: `A5 Withdrawal Shop ${Date.now()}`,
        category: 'Fashion & Retail',
        bankCode: '058',
        bankAccountNumber: '0123456789',
        bankAccountName: 'A5 Withdrawal Shop',
        walletAddress: devnetAddressB,
      },
    });
    expect(mRes.statusCode).toBe(201);
    const merchantId = mRes.json().merchant.id as string;

    // Fund 100 CKB and 1 RUSD via real Fiber payments
    const ckbOrderRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: defaultAuthHeaders,
      payload: {
        merchantId,
        channel: 'QR',
        amountNgnKobo: '160000', // 100 CKB
        assetSymbol: 'CKB',
        rail: 'FIBER',
      },
    });
    await app.inject({
      method: 'POST',
      url: '/api/customer-wallet/fiber/pay',
      payload: { orderId: ckbOrderRes.json().order.id },
    });

    const rusdOrderRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: defaultAuthHeaders,
      payload: {
        merchantId,
        channel: 'QR',
        amountNgnKobo: '160000', // 1 RUSD
        assetSymbol: 'RUSD',
        rail: 'FIBER',
      },
    });
    await app.inject({
      method: 'POST',
      url: '/api/customer-wallet/fiber/pay',
      payload: { orderId: rusdOrderRes.json().order.id },
    });

    // Preview Bank Quote (NRS Circular 2026/21: 1.5% stamp duty, 0% VAT)
    const quoteRes = await app.inject({
      method: 'POST',
      url: '/api/withdrawals/quote',
      payload: {
        merchantId,
        destinationType: 'BANK',
        assetSymbol: 'RUSD',
        amountAsset: '100000000',
      },
    });
    expect(quoteRes.statusCode).toBe(200);
    const quote = quoteRes.json();
    expect(quote.grossAmountNgnKobo).toBe('160000');
    expect(quote.stampDutyNgnKobo).toBe('2400'); // 1.5%
    expect(quote.vatNgnKobo).toBe('0');
    expect(quote.netAmountNgnKobo).toBe('157600');
    expect(quote.executionMode).toBe('SIMULATED');

    // Overdraft rejection (409 INSUFFICIENT_BALANCE)
    const overdraftRes = await app.inject({
      method: 'POST',
      url: '/api/withdrawals',
      headers: defaultAuthHeaders,
      payload: {
        merchantId,
        destinationType: 'WALLET',
        assetSymbol: 'CKB',
        amountAsset: '10000000001',
      },
    });
    expect(overdraftRes.statusCode).toBe(409);
    expect(overdraftRes.json().error).toBe('INSUFFICIENT_BALANCE');

    // Real LIVE CKB L1 WALLET withdrawal (80 CKB)
    const walletWdRes = await app.inject({
      method: 'POST',
      url: '/api/withdrawals',
      headers: defaultAuthHeaders,
      payload: {
        merchantId,
        destinationType: 'WALLET',
        assetSymbol: 'CKB',
        amountAsset: '8000000000',
      },
    });
    expect(walletWdRes.statusCode).toBe(201);
    const walletWd = walletWdRes.json().withdrawal;
    expect(walletWd.status).toBe('COMPLETED');
    expect(walletWd.executionMode).toBe('LIVE');
    expect(walletWd.l1TxHash).toMatch(/^0x[0-9a-f]{64}$/);

    const ckbTxStatus = await mineDevnetAndConfirmTx(
      app.ctx.config.ckbRpcUrl,
      walletWd.l1TxHash,
    );
    expect(ckbTxStatus).toBe('committed');

    // SIMULATED BANK RUSD withdrawal (1 RUSD -> ₦1,576.00 net after ₦24.00 stamp duty, 0 VAT)
    const bankWdRes = await app.inject({
      method: 'POST',
      url: '/api/withdrawals',
      headers: defaultAuthHeaders,
      payload: {
        merchantId,
        destinationType: 'BANK',
        assetSymbol: 'RUSD',
        amountAsset: '100000000',
      },
    });
    expect(bankWdRes.statusCode).toBe(201);
    const bankWd = bankWdRes.json().withdrawal;
    expect(bankWd.status).toBe('COMPLETED');
    expect(bankWd.executionMode).toBe('SIMULATED');
    expect(bankWd.amountNgnKobo).toBe('160000');
    expect(bankWd.stampDutyNgnKobo).toBe('2400');
    expect(bankWd.vatNgnKobo).toBe('0');
    expect(bankWd.netAmountNgnKobo).toBe('157600');
    expect(bankWd.providerRef).toMatch(/^vasp-sim-/);

    const listWdRes = await app.inject({
      method: 'GET',
      url: `/api/withdrawals?merchantId=${merchantId}`,
      headers: defaultAuthHeaders,
    });
    expect(listWdRes.statusCode).toBe(200);
    expect(listWdRes.json().withdrawals).toHaveLength(2);

    const balRes = await app.inject({
      method: 'GET',
      url: `/api/merchants/${merchantId}/balance`,
      headers: defaultAuthHeaders,
    });
    expect(balRes.statusCode).toBe(200);
    const ckbBal = balRes.json().balances.find((b: { assetSymbol: string }) => b.assetSymbol === 'CKB');
    const rusdBal = balRes.json().balances.find((b: { assetSymbol: string }) => b.assetSymbol === 'RUSD');
    expect(ckbBal.availableBalance).toBe('2000000000');
    expect(rusdBal.availableBalance).toBe('0');

    console.info(
      JSON.stringify({
        event: 'a5_withdrawal_e2e_verified',
        walletL1TxHash: walletWd.l1TxHash,
        ckbTxStatus,
        bankProviderRef: bankWd.providerRef,
      }),
    );
  }, 60_000);

  it('signs in with MetaMask OmniLock (zero email), auto-creates Store QR, gates disconnected payouts, and pays bank + L1 CKB', async () => {
    const uniq = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    expect((await app.inject({ method: 'POST', url: '/api/auth/signup', payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: {} })).statusCode).toBe(404);

    const evmWallet = EthersWallet.createRandom();
    const evmAddress = evmWallet.address;
    const resolveRes = await app.inject({
      method: 'POST',
      url: '/api/wallet/resolve-evm',
      payload: { evmAddress },
    });
    expect(resolveRes.statusCode).toBe(200);
    expect(resolveRes.json().ckbAddress).toMatch(/^ckt1/);

    const loginRes = await signedWalletLogin(app, evmWallet, {
      role: 'BOTH',
      shopName: `Mama Chinedu Store ${uniq}`,
    });
    expect(loginRes.statusCode).toBe(201);
    const login = loginRes.json();
    expect(login.isNewUser).toBe(true);
    expect(login.token).toMatch(/^fp_sess_/);
    expect(login.user.walletAddress).toBe(resolveRes.json().ckbAddress);
    expect(login.user.walletType).toBe('EVM_OMNILOCK');
    expect(login.user.walletConnected).toBe(true);
    expect(login.merchant).not.toBeNull();
    expect(login.merchant.slug).toBeTruthy();
    expect(login.merchant.walletAddress).toBe(login.user.walletAddress);
    expect(login.merchant.storeKeyHash).toBeUndefined();
    expect(login.storeQrLink).not.toBeNull();
    expect(login.storeQrLink.slug).toBe(login.merchant.slug);
    expect(login.storeQrLink.amountNgnKobo).toBeNull();
    expect(login.storeQrLink.sharePath).toBe(`/s/${login.merchant.slug}`);

    const merchantId = login.merchant.id as string;
    const token = login.token as string;
    const merchantHeaders = { authorization: `Bearer ${token}` };
    const connectedCkbWallet = login.user.walletAddress as string;

    // Customer pays shop's auto-created open-amount Store QR (no preset price/balance needed)
    const storeCheckout = await app.inject({
      method: 'POST',
      url: `/api/payment-links/${login.storeQrLink.slug}/checkout`,
      payload: { amountNgn: '1600', rail: 'FIBER' },
    });
    expect(storeCheckout.statusCode).toBe(201);
    await app.inject({
      method: 'POST',
      url: '/api/customer-wallet/fiber/pay',
      payload: { orderId: storeCheckout.json().order.id },
    });

    const cOrd = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: merchantHeaders,
      payload: { merchantId, channel: 'LINK', amountNgn: '1600', assetSymbol: 'CKB', rail: 'FIBER' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/customer-wallet/fiber/pay',
      payload: { orderId: cOrd.json().order.id },
    });

    // Disconnecting wallet clears merchant payout wallet & blocks withdrawal cleanly
    const disconnectRes = await app.inject({
      method: 'POST',
      url: '/api/auth/disconnect-wallet',
      headers: merchantHeaders,
    });
    expect(disconnectRes.statusCode).toBe(200);
    expect(disconnectRes.json().user.walletConnected).toBe(false);
    expect(disconnectRes.json().merchants[0].walletAddress).toBeNull();

    const blockedWd = await app.inject({
      method: 'POST',
      url: '/api/withdrawals',
      headers: merchantHeaders,
      payload: {
        merchantId,
        destinationType: 'BANK',
        assetSymbol: 'RUSD',
        amountAsset: '100000000',
        bankCode: '058',
        bankAccountNumber: '0123456789',
      },
    });
    expect(blockedWd.statusCode).toBe(400);
    expect(blockedWd.json().message).toMatch(/connect a ckb wallet/i);

    // Returning wallet sign-in restores session & re-binds merchant payout wallet
    const walletReLoginRes = await signedWalletLogin(app, evmWallet);
    expect(walletReLoginRes.statusCode).toBe(200);
    expect(walletReLoginRes.json().isNewUser).toBe(false);
    expect(walletReLoginRes.json().user.id).toBe(login.user.id);
    expect(walletReLoginRes.json().merchants[0].walletAddress).toBe(connectedCkbWallet);
    const refreshedHeaders = { authorization: `Bearer ${walletReLoginRes.json().token as string}` };

    // Inline bank withdrawal succeeds without pre-registered bank profile
    const inlineBankWd = await app.inject({
      method: 'POST',
      url: '/api/withdrawals',
      headers: refreshedHeaders,
      payload: {
        merchantId,
        destinationType: 'BANK',
        assetSymbol: 'RUSD',
        amountAsset: '100000000',
        bankCode: '058',
        bankAccountNumber: '0123456789',
        bankAccountName: 'Mama Chinedu',
      },
    });
    expect(inlineBankWd.statusCode).toBe(201);
    const bankWd = inlineBankWd.json().withdrawal;
    expect(bankWd.status).toBe('COMPLETED');
    expect(bankWd.executionMode).toBe('SIMULATED');
    expect(bankWd.destinationRef.bankCode).toBe('058');
    expect(bankWd.destinationRef.bankAccountNumber).toBe('0123456789');
    expect(bankWd.destinationRef.walletAddress).toBe(connectedCkbWallet);

    // Live CKB L1 withdrawal to the MetaMask-derived CKB OmniLock address
    const l1WdRes = await app.inject({
      method: 'POST',
      url: '/api/withdrawals',
      headers: refreshedHeaders,
      payload: {
        merchantId,
        destinationType: 'WALLET',
        assetSymbol: 'CKB',
        amountAsset: '8000000000',
      },
    });
    expect(l1WdRes.statusCode).toBe(201);
    const l1Wd = l1WdRes.json().withdrawal;
    expect(l1Wd.status).toBe('COMPLETED');
    expect(l1Wd.executionMode).toBe('LIVE');
    expect(l1Wd.l1TxHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await mineDevnetAndConfirmTx(app.ctx.config.ckbRpcUrl, l1Wd.l1TxHash)).toBe('committed');
  }, 60_000);

  it('creates reusable Payment Links, serves /print/:slug, /s/:slug & /link/:slug with COOP/COEP, and executes customer link checkout', async () => {
    const uniq = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const ownerRes = await signedWalletLogin(app, EthersWallet.createRandom(), {
      role: 'MERCHANT',
      shopName: `Ikeja Bookstore ${uniq}`,
    });
    expect(ownerRes.statusCode).toBe(201);
    const merchantId = ownerRes.json().merchant.id as string;
    const ownerHeaders = { authorization: `Bearer ${ownerRes.json().token as string}` };

    const custRes = await signedWalletLogin(app, EthersWallet.createRandom(), {
      role: 'CUSTOMER',
    });
    expect(custRes.statusCode).toBe(201);
    const customerToken = custRes.json().token as string;

    const createLinkRes = await app.inject({
      method: 'POST',
      url: '/api/payment-links',
      headers: ownerHeaders,
      payload: {
        merchantId,
        title: 'Store Counter QR',
        description: 'Enter total on your receipt',
        amountNgn: null,
        assetSymbol: 'RUSD',
        defaultRail: 'FIBER',
      },
    });
    expect(createLinkRes.statusCode).toBe(201);
    const linkBundle = createLinkRes.json();
    const slug = linkBundle.paymentLink.slug as string;
    expect(linkBundle.sharePath).toBe(`/s/${slug}`);
    expect(linkBundle.printQrPath).toBe(`/print/${slug}`);
    expect(linkBundle.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(linkBundle.embedHtml).toContain(`/s/${slug}`);

    const printRes = await app.inject({ method: 'GET', url: `/print/${slug}` });
    expect(printRes.statusCode).toBe(200);
    expect(printRes.headers['content-type']).toContain('text/html');
    expect(printRes.body).toContain('Ikeja Bookstore');
    expect(printRes.body).toContain('data:image/png;base64,');
    expect(printRes.body).toContain('@media print');

    const storePageRes = await app.inject({ method: 'GET', url: `/s/${slug}` });
    expect(storePageRes.statusCode).toBe(200);
    expect(storePageRes.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(storePageRes.headers['cross-origin-embedder-policy']).toBe('require-corp');

    const linkPageRes = await app.inject({ method: 'GET', url: `/link/${slug}` });
    expect(linkPageRes.statusCode).toBe(200);
    expect(linkPageRes.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(linkPageRes.headers['cross-origin-embedder-policy']).toBe('require-corp');

    const checkoutRes = await app.inject({
      method: 'POST',
      url: `/api/payment-links/${slug}/checkout`,
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { amountNgn: '1600', rail: 'FIBER' },
    });
    expect(checkoutRes.statusCode).toBe(201);
    const orderId = checkoutRes.json().order.id as string;

    const payRes = await app.inject({
      method: 'POST',
      url: '/api/customer-wallet/fiber/pay',
      payload: { orderId },
    });
    expect(payRes.statusCode).toBe(200);
    expect(payRes.json().order.status).toBe('PAID');

    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(
      meRes
        .json()
        .recentCustomerOrders.some(
          (o: { id: string; status: string }) => o.id === orderId && o.status === 'PAID',
        ),
    ).toBe(true);
  }, 45_000);

  it('integrates @fiberpay/checkout-sdk with Store API Key, idempotency, real payment, and zero NUBAN UI copy', async () => {
    const publicDir = resolve(__dirname, '../public');
    for (const file of ['index.html', 'app.js', 'styles.css']) {
      const content = readFileSync(resolve(publicDir, file), 'utf8');
      expect(content).not.toMatch(/nubank?|payon|mikemoulder|email/i);
    }
    const readme = readFileSync(resolve(__dirname, '../../../README.md'), 'utf8');
    expect(readme).not.toMatch(/payon|mikemoulder|email/i);

    const mRes = await app.inject({
      method: 'POST',
      url: '/api/merchants',
      headers: defaultAuthHeaders,
      payload: { businessName: `SDK Merchant ${Date.now()}` },
    });
    expect(mRes.statusCode).toBe(201);
    const merchantId = mRes.json().merchant.id as string;

    const keyRes = await app.inject({
      method: 'POST',
      url: `/api/merchants/${merchantId}/store-key`,
      headers: defaultAuthHeaders,
    });
    expect(keyRes.statusCode).toBe(201);
    const storeKey = keyRes.json().storeKey as string;
    expect(storeKey).toMatch(/^fp_dev_/);

    const getMerchantRes = await app.inject({
      method: 'GET',
      url: `/api/merchants/${merchantId}`,
      headers: defaultAuthHeaders,
    });
    expect(getMerchantRes.statusCode).toBe(200);
    expect(getMerchantRes.json().merchant.storeKeyHash).toBeUndefined();
    expect(getMerchantRes.json().merchant.storeKeyPrefix).toBe(storeKey.slice(0, 14));

    const sdk = new FiberPay({ storeKey, baseUrl });
    const rates = await sdk.getRates();
    expect(rates.fees.fiberFeeBps).toBe(0);
    expect(rates.nrs.stampDutyBps).toBe(150);

    const idemKey = `sdk-cart-${Date.now()}`;
    const first = await sdk.createCheckout({
      amountNgn: '1600',
      assetSymbol: 'RUSD',
      rail: 'FIBER',
      externalOrderRef: 'CART-777',
      successUrl: 'https://store.example/thanks',
      idempotencyKey: idemKey,
    });
    expect(first.idempotentReplay).toBe(false);
    expect(first.session.status).toBe('PENDING');
    expect(first.session.externalOrderRef).toBe('CART-777');
    expect(first.session.invoiceAddress).toMatch(/^fibd1/);

    const replay = await sdk.createCheckout({
      amountNgn: '1600',
      assetSymbol: 'RUSD',
      rail: 'FIBER',
      externalOrderRef: 'CART-777',
      idempotencyKey: idemKey,
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.session.id).toBe(first.session.id);

    await expect(
      sdk.createCheckout({
        amountNgn: '3200',
        assetSymbol: 'RUSD',
        rail: 'FIBER',
        idempotencyKey: idemKey,
      }),
    ).rejects.toBeInstanceOf(FiberPayError);

    const payRes = await app.inject({
      method: 'POST',
      url: '/api/customer-wallet/fiber/pay',
      payload: { orderId: first.session.id },
    });
    expect(payRes.statusCode).toBe(200);

    const fetched = await sdk.getCheckout(first.session.id);
    expect(fetched.session.status).toBe('PAID');
    expect(fetched.session.settledAt).not.toBeNull();
  }, 45_000);
});
