import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ccc } from '@ckb-ccc/core';
import { createDbPool, runMigrations, type Pool } from '@fiberpay/db';
import { CkbL1PayoutClient, FiberRpcClient, type HexString } from '@fiberpay/fiber-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuthError,
  AuthService,
  ConflictError,
  IdempotencyConflictError,
} from '../src/auth.js';
import { SandboxNigeriaVaspAdapter } from '../src/offramp.js';
import {
  OrderService,
  PaymentLinkService,
  ValidationError,
  WithdrawalService,
} from '../src/services.js';
import { StrictOrderVerifier } from '../src/verifier.js';

interface DevnetState {
  ckb: {
    rpc_url: string;
    hub_address: string;
  };
  fiber: {
    currency: 'Fibd';
    hub_rpc_url: string;
    hub_pubkey: string;
    payer_rpc_url: string;
  };
}

function loadRepoRoot(): string {
  return resolve(__dirname, '../../..');
}

function loadDevnetState(): DevnetState {
  const statePath = resolve(loadRepoRoot(), 'infra/devnet-state.json');
  if (!existsSync(statePath)) {
    throw new Error(`Missing ${statePath}; bootstrap devnet before running integration tests`);
  }
  return JSON.parse(readFileSync(statePath, 'utf8')) as DevnetState;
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

async function payFiberUntilPaid(
  fiberHub: FiberRpcClient,
  fiberPayer: FiberRpcClient,
  invoiceAddress: string,
  paymentHash: string,
): Promise<void> {
  await fiberPayer.sendPayment({ invoice: invoiceAddress });
  for (let i = 0; i < 60; i += 1) {
    const inv = await fiberHub.getInvoice(paymentHash as HexString);
    if (inv.status === 'Paid') {
      return;
    }
    if (inv.status === 'Cancelled' || inv.status === 'Expired') {
      throw new Error(`Fiber invoice ${paymentHash} transitioned to ${inv.status}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Fiber invoice ${paymentHash} to reach Paid`);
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
      return tx.tx_status.status;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`L1 tx ${txHash} did not commit on ckb-devnet`);
}

describe('AuthService, wallet-gated withdrawals, PaymentLinkService & idempotent checkout (live devnet)', () => {
  let pool: Pool;
  let devnet: DevnetState;
  let fiberHub: FiberRpcClient;
  let fiberPayer: FiberRpcClient;
  let ckbPayoutClient: CkbL1PayoutClient;
  let authService: AuthService;
  let orderService: OrderService;
  let paymentLinkService: PaymentLinkService;
  let withdrawalService: WithdrawalService;
  let verifier: StrictOrderVerifier;

  beforeAll(async () => {
    devnet = loadDevnetState();
    pool = createDbPool(loadEnvValue('DATABASE_URL', 'postgres://fiberpay:fiberpay@127.0.0.1:5432/fiberpay'));
    await runMigrations(pool);

    const payoutPrivateKey = loadEnvValue('CKB_PAYOUT_PRIVATE_KEY') as HexString;

    ckbPayoutClient = new CkbL1PayoutClient({
      network: 'devnet',
      rpcUrl: devnet.ckb.rpc_url,
      privateKey: payoutPrivateKey,
    });
    fiberHub = new FiberRpcClient({ rpcUrl: devnet.fiber.hub_rpc_url, timeoutMs: 25_000 });
    fiberPayer = new FiberRpcClient({ rpcUrl: devnet.fiber.payer_rpc_url, timeoutMs: 25_000 });

    authService = new AuthService({
      pool,
      ckbPayoutClient,
    });
    orderService = new OrderService({
      pool,
      fiberHub,
      currency: devnet.fiber.currency,
    });
    paymentLinkService = new PaymentLinkService({
      pool,
      orderService,
    });
    withdrawalService = new WithdrawalService({
      pool,
      ckbPayoutClient,
      offRampGateway: new SandboxNigeriaVaspAdapter(),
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

  it('signs up without server wallet, auto-creates Store QR, connects MetaMask OmniLock, and pays bank + L1 CKB', async () => {
    const uniq = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const email = `kemi-${uniq}@fiberpay.test`;
    const signup = await authService.signupWithEmail({
      email,
      password: 'strong-password-123',
      role: 'BOTH',
      shopName: `Kemi Shop ${uniq}`,
    });

    expect(signup.token).toMatch(/^fp_sess_/);
    expect(signup.user.email).toBe(email);
    expect(signup.user.walletAddress).toBeNull();
    expect(signup.user.walletPubkey).toBeNull();
    expect(signup.user.walletType).toBeNull();
    expect(signup.user.evmAddress).toBeNull();
    expect(signup.user.walletConnected).toBe(false);
    expect(signup.merchant).not.toBeNull();
    expect(signup.merchant!.slug).toBeTruthy();
    expect(signup.merchant!.ownerUserId).toBe(signup.user.id);
    expect(signup.merchant!.walletAddress).toBeNull();
    expect(signup.merchant!.bankCode).toBeNull();
    expect(signup.merchant!.bankAccountNumber).toBeNull();
    expect(signup.storeQrLink).not.toBeNull();
    expect(signup.storeQrLink!.slug).toBe(signup.merchant!.slug);
    expect(signup.storeQrLink!.amountNgnKobo).toBeNull();
    expect(signup.storeQrLink!.active).toBe(true);

    // Duplicate email rejected
    await expect(
      authService.signupWithEmail({
        email,
        password: 'another-password-123',
        role: 'CUSTOMER',
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // Wrong password rejected; valid login succeeds
    await expect(
      authService.loginWithEmail({ email, password: 'wrong-password' }),
    ).rejects.toBeInstanceOf(AuthError);
    const loggedIn = await authService.loginWithEmail({
      email,
      password: 'strong-password-123',
    });
    expect(loggedIn.merchants).toHaveLength(1);
    expect((await authService.authenticateSession(loggedIn.token)).user.id).toBe(signup.user.id);

    const merchantId = signup.merchant!.id;

    // Customer pays open-amount auto Store QR using whatever price they bought in store
    const rusdOrder = await paymentLinkService.createOrderFromPaymentLink(
      signup.storeQrLink!.slug,
      {
        amountNgnKobo: 160_000n,
        assetSymbol: 'RUSD',
        rail: 'FIBER',
      },
    );
    expect(rusdOrder.paymentLinkId).toBe(signup.storeQrLink!.id);
    await payFiberUntilPaid(fiberHub, fiberPayer, rusdOrder.invoiceAddress!, rusdOrder.paymentHash!);
    expect((await verifier.verifyOrder(rusdOrder.id)).verdict).toBe('CREDITED');

    const ckbOrder = await orderService.createOrder({
      merchantId,
      channel: 'LINK',
      amountNgnKobo: 160_000n,
      assetSymbol: 'CKB',
      rail: 'FIBER',
    });
    await payFiberUntilPaid(fiberHub, fiberPayer, ckbOrder.invoiceAddress!, ckbOrder.paymentHash!);
    expect((await verifier.verifyOrder(ckbOrder.id)).verdict).toBe('CREDITED');

    // Withdrawal MUST reject until user connects an external CKB/MetaMask wallet
    await expect(
      withdrawalService.requestWithdrawal({
        merchantId,
        destinationType: 'BANK',
        assetSymbol: 'RUSD',
        amountAsset: 1_00000000n,
        bankCode: '058',
        bankAccountNumber: '0123456789',
        bankAccountName: 'Kemi Adebayo',
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    // Connect MetaMask EVM wallet -> deterministic CKB OmniLock address
    const evmAddress = `0x${randomBytes(20).toString('hex')}`;
    const connected = await authService.connectWallet(signup.user.id, {
      evmAddress,
      walletProvider: 'MetaMask',
    });
    expect(connected.user.walletConnected).toBe(true);
    expect(connected.user.walletType).toBe('EVM_OMNILOCK');
    expect(connected.user.evmAddress).toBe(evmAddress.toLowerCase());
    expect(connected.user.walletProvider).toBe('MetaMask');
    expect(connected.user.walletAddress).toMatch(/^ckt1/);
    expect(connected.merchants[0]?.walletAddress).toBe(connected.user.walletAddress);

    // Inline BANK withdrawal without pre-registered bank profile succeeds now
    const bankWithdrawal = await withdrawalService.requestWithdrawal({
      merchantId,
      destinationType: 'BANK',
      assetSymbol: 'RUSD',
      amountAsset: 1_00000000n,
      bankCode: '058',
      bankAccountNumber: '0123456789',
      bankAccountName: 'Kemi Adebayo',
    });
    expect(bankWithdrawal.status).toBe('COMPLETED');
    expect(bankWithdrawal.executionMode).toBe('SIMULATED');
    expect(bankWithdrawal.destinationRef?.bankCode).toBe('058');
    expect(bankWithdrawal.destinationRef?.bankAccountNumber).toBe('0123456789');
    expect(bankWithdrawal.destinationRef?.walletAddress).toBe(connected.user.walletAddress);
    expect(bankWithdrawal.stampDutyNgnKobo).toBe(2400n);
    expect(bankWithdrawal.vatNgnKobo).toBe(0n);

    // Real CKB L1 withdrawal to the MetaMask-derived ckt1... OmniLock wallet address
    const l1Withdrawal = await withdrawalService.requestWithdrawal({
      merchantId,
      destinationType: 'WALLET',
      assetSymbol: 'CKB',
      amountAsset: 80_00000000n,
    });
    expect(l1Withdrawal.status).toBe('COMPLETED');
    expect(l1Withdrawal.executionMode).toBe('LIVE');
    expect(l1Withdrawal.l1TxHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(l1Withdrawal.destinationRef?.walletAddress).toBe(connected.user.walletAddress);
    const l1Status = await mineDevnetAndConfirmTx(devnet.ckb.rpc_url, l1Withdrawal.l1TxHash!);
    expect(l1Status).toBe('committed');

    // Switch to native CKB wallet and disconnect cleanly
    const nativeSigner = new ccc.SignerCkbPrivateKey(
      ckbPayoutClient.client,
      `0x${randomBytes(32).toString('hex')}`,
    );
    const nativeCkbAddress = await nativeSigner.getRecommendedAddress();
    const switched = await authService.connectWallet(signup.user.id, {
      walletAddress: nativeCkbAddress,
      walletProvider: 'JoyID',
    });
    expect(switched.user.walletConnected).toBe(true);
    expect(switched.user.walletType).toBe('CKB_NATIVE');
    expect(switched.user.evmAddress).toBeNull();
    expect(switched.user.walletAddress).toBe(nativeCkbAddress);
    expect(switched.merchants[0]?.walletAddress).toBe(nativeCkbAddress);

    const disconnected = await authService.disconnectWallet(signup.user.id);
    expect(disconnected.user.walletConnected).toBe(false);
    expect(disconnected.user.walletAddress).toBeNull();
    expect(disconnected.merchants[0]?.walletAddress).toBeNull();

    // Wallet-first signInWithWallet: zero email required, auto Store QR + payout unlocked immediately
    const walletEvm = `0x${randomBytes(20).toString('hex')}`;
    const walletShopLogin = await authService.signInWithWallet({
      evmAddress: walletEvm,
      walletProvider: 'MetaMask',
      shopName: `Wallet First Shop ${uniq}`,
    });
    expect(walletShopLogin.isNewUser).toBe(true);
    expect(walletShopLogin.user.email).toBeNull();
    expect(walletShopLogin.user.walletConnected).toBe(true);
    expect(walletShopLogin.user.walletType).toBe('EVM_OMNILOCK');
    expect(walletShopLogin.merchant?.walletAddress).toBe(walletShopLogin.user.walletAddress);
    expect(walletShopLogin.storeQrLink?.amountNgnKobo).toBeNull();

    const returning = await authService.signInWithWallet({
      evmAddress: walletEvm,
      walletProvider: 'MetaMask',
    });
    expect(returning.isNewUser).toBe(false);
    expect(returning.user.id).toBe(walletShopLogin.user.id);
    expect(returning.merchants).toHaveLength(1);
  }, 60_000);

  it('creates fixed/open Payment Links, enforces order idempotency, and issues Store API keys', async () => {
    const uniq = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const ownerSignup = await authService.signupWithEmail({
      email: `merchant-${uniq}@fiberpay.test`,
      password: 'merchant-password-1',
      role: 'MERCHANT',
      shopName: `Jollof Express ${uniq}`,
    });
    const customerSignup = await authService.signupWithEmail({
      email: `buyer-${uniq}@fiberpay.test`,
      password: 'customer-password-1',
      role: 'CUSTOMER',
    });

    const merchantId = ownerSignup.merchant!.id;
    expect(ownerSignup.storeQrLink).not.toBeNull();
    expect(ownerSignup.storeQrLink!.slug).toBe(ownerSignup.merchant!.slug);
    expect(ownerSignup.storeQrLink!.amountNgnKobo).toBeNull();
    const keyRes = await authService.issueStoreKey(merchantId);
    expect(keyRes.storeKey).toMatch(/^fp_dev_/);
    const authMerchant = await authService.authenticateStoreKey(keyRes.storeKey);
    expect(authMerchant.id).toBe(merchantId);
    await expect(authService.authenticateStoreKey('fp_dev_invalid')).rejects.toBeInstanceOf(
      AuthError,
    );

    const openLink = await paymentLinkService.createPaymentLink({
      merchantId,
      title: 'Pay What You Ordered',
      amountNgnKobo: null,
      assetSymbol: 'CKB',
      defaultRail: 'FIBER',
    });
    expect(openLink.amountNgnKobo).toBeNull();

    // Open-amount link without amount fails cleanly
    await expect(
      paymentLinkService.createOrderFromPaymentLink(openLink.slug, {
        payerUserId: customerSignup.user.id,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    const linkOrder = await paymentLinkService.createOrderFromPaymentLink(openLink.slug, {
      amountNgnKobo: 160_000n,
      payerUserId: customerSignup.user.id,
      idempotencyKey: `link-idem-${uniq}`,
    });
    expect(linkOrder.paymentLinkId).toBe(openLink.id);
    expect(linkOrder.payerUserId).toBe(customerSignup.user.id);

    // Same idempotency key returns identical order without creating new invoice
    const replayed = await orderService.createOrder({
      merchantId,
      channel: 'LINK',
      amountNgnKobo: 160_000n,
      assetSymbol: 'CKB',
      rail: 'FIBER',
      idempotencyKey: `link-idem-${uniq}`,
    });
    expect(replayed.id).toBe(linkOrder.id);

    // Different amount on same idempotency key conflicts
    await expect(
      orderService.createOrder({
        merchantId,
        channel: 'LINK',
        amountNgnKobo: 320_000n,
        assetSymbol: 'CKB',
        rail: 'FIBER',
        idempotencyKey: `link-idem-${uniq}`,
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    await payFiberUntilPaid(fiberHub, fiberPayer, linkOrder.invoiceAddress!, linkOrder.paymentHash!);
    expect((await verifier.verifyOrder(linkOrder.id)).verdict).toBe('CREDITED');

    const buyerOrders = await orderService.listPayerOrders(customerSignup.user.id);
    expect(buyerOrders.some((o) => o.id === linkOrder.id && o.status === 'PAID')).toBe(true);
  }, 45_000);
});
