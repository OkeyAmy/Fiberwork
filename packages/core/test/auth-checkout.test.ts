import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { ccc } from '@ckb-ccc/core';
import { createDbPool, runMigrations, type Pool } from '@fiberpay/db';
import { CkbL1PayoutClient, FiberRpcClient, type HexString } from '@fiberpay/fiber-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuthError,
  AuthService,
  IdempotencyConflictError,
} from '../src/auth.js';

const requireFromHere = createRequire(import.meta.url);
const cccEntryPath = requireFromHere.resolve('@ckb-ccc/core');
const { Wallet: EthersWallet } = requireFromHere(
  requireFromHere.resolve('ethers', { paths: [cccEntryPath] }),
) as { Wallet: { createRandom(): { address: string; signMessage(msg: string): Promise<string> } } };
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

  it('signs in with MetaMask OmniLock (signed nonce, zero email), blocks unsigned/replay, auto-creates Store QR, gates disconnected payouts, and pays bank + L1 CKB', async () => {
    const uniq = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const evmWallet = EthersWallet.createRandom();
    const evmAddress = evmWallet.address;

    // Unsigned login MUST fail with AuthError
    await expect(
      authService.signInWithWallet({
        evmAddress,
        walletProvider: 'MetaMask',
        role: 'BOTH',
        shopName: `Kemi Shop ${uniq}`,
      }),
    ).rejects.toBeInstanceOf(AuthError);

    const ch1 = await authService.createWalletChallenge({ evmAddress, origin: 'http://localhost:3001' });
    const sig1 = await evmWallet.signMessage(ch1.message);

    // Wrong wallet signature on ch1 MUST fail and NOT consume ch1
    const otherWallet = EthersWallet.createRandom();
    const badSig = await otherWallet.signMessage(ch1.message);
    await expect(
      authService.signInWithWallet({
        evmAddress,
        walletProvider: 'MetaMask',
        nonce: ch1.nonce,
        signature: badSig,
      }),
    ).rejects.toBeInstanceOf(AuthError);

    const login = await authService.signInWithWallet({
      evmAddress,
      walletProvider: 'MetaMask',
      nonce: ch1.nonce,
      signature: sig1,
      role: 'BOTH',
      shopName: `Kemi Shop ${uniq}`,
    });

    // Replaying the same nonce+signature MUST fail with AuthError
    await expect(
      authService.signInWithWallet({
        evmAddress,
        walletProvider: 'MetaMask',
        nonce: ch1.nonce,
        signature: sig1,
      }),
    ).rejects.toBeInstanceOf(AuthError);

    expect(login.isNewUser).toBe(true);
    expect(login.token).toMatch(/^fp_sess_/);
    expect(login.user.walletAddress).toMatch(/^ckt1/);
    expect(login.user.walletType).toBe('EVM_OMNILOCK');
    expect(login.user.evmAddress).toBe(evmAddress.toLowerCase());
    expect(login.user.walletProvider).toBe('MetaMask');
    expect(login.user.walletConnected).toBe(true);
    expect(login.merchant).not.toBeNull();
    expect(login.merchant!.slug).toBeTruthy();
    expect(login.merchant!.ownerUserId).toBe(login.user.id);
    expect(login.merchant!.walletAddress).toBe(login.user.walletAddress);
    expect(login.merchant!.bankCode).toBeNull();
    expect(login.merchant!.bankAccountNumber).toBeNull();
    expect(login.storeQrLink).not.toBeNull();
    expect(login.storeQrLink!.slug).toBe(login.merchant!.slug);
    expect(login.storeQrLink!.amountNgnKobo).toBeNull();
    expect(login.storeQrLink!.active).toBe(true);

    expect((await authService.authenticateSession(login.token)).user.id).toBe(login.user.id);

    const merchantId = login.merchant!.id;

    // Customer pays open-amount auto Store QR using whatever price they bought in store
    const rusdOrder = await paymentLinkService.createOrderFromPaymentLink(
      login.storeQrLink!.slug,
      {
        amountNgnKobo: 160_000n,
        assetSymbol: 'RUSD',
        rail: 'FIBER',
      },
    );
    expect(rusdOrder.paymentLinkId).toBe(login.storeQrLink!.id);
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

    // Disconnecting wallet clears merchant wallet and MUST block withdrawals
    const disconnected = await authService.disconnectWallet(login.user.id);
    expect(disconnected.user.walletConnected).toBe(false);
    expect(disconnected.merchants[0]?.walletAddress).toBeNull();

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

    // Returning wallet sign-in with fresh signed challenge restores session & re-links shop payout wallet
    const ch2 = await authService.createWalletChallenge({ evmAddress, origin: 'http://localhost:3001' });
    const sig2 = await evmWallet.signMessage(ch2.message);
    const restored = await authService.signInWithWallet({
      evmAddress,
      walletProvider: 'MetaMask',
      nonce: ch2.nonce,
      signature: sig2,
    });
    expect(restored.isNewUser).toBe(false);
    expect(restored.user.id).toBe(login.user.id);
    expect(restored.merchants[0]?.walletAddress).toBe(login.user.walletAddress);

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
    expect(bankWithdrawal.destinationRef?.walletAddress).toBe(login.user.walletAddress);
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
    expect(l1Withdrawal.destinationRef?.walletAddress).toBe(login.user.walletAddress);
    const l1Status = await mineDevnetAndConfirmTx(devnet.ckb.rpc_url, l1Withdrawal.l1TxHash!);
    expect(l1Status).toBe('committed');

    // Switch to native CKB wallet with real CKB secp256k1 signature proof
    const nativeSigner = new ccc.SignerCkbPrivateKey(
      ckbPayoutClient.client,
      `0x${randomBytes(32).toString('hex')}`,
    );
    const nativeCkbAddress = await nativeSigner.getRecommendedAddress();
    const nativePubkey = ccc.hexFrom(ccc.bytesFrom(nativeSigner.publicKey));
    const chCkb = await authService.createWalletChallenge({
      walletPubkey: nativePubkey,
      walletAddress: nativeCkbAddress,
      origin: 'http://localhost:3001',
    });
    const ckbSig = await nativeSigner.signMessageRaw(chCkb.message);
    const switched = await authService.connectWallet(login.user.id, {
      walletPubkey: nativePubkey,
      walletAddress: nativeCkbAddress,
      walletProvider: 'CKB Signer',
      nonce: chCkb.nonce,
      signature: ckbSig,
    });
    expect(switched.user.walletConnected).toBe(true);
    expect(switched.user.walletType).toBe('CKB_NATIVE');
    expect(switched.user.evmAddress).toBeNull();
    expect(switched.user.walletPubkey).toBe(nativePubkey.toLowerCase());
    expect(switched.user.walletAddress).toBe(nativeCkbAddress);
    expect(switched.merchants[0]?.walletAddress).toBe(nativeCkbAddress);
  }, 60_000);

  it('creates fixed/open Payment Links, enforces order idempotency, and issues Store API keys', async () => {
    const uniq = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const ownerWallet = EthersWallet.createRandom();
    const ownerCh = await authService.createWalletChallenge({ evmAddress: ownerWallet.address });
    const ownerLogin = await authService.signInWithWallet({
      evmAddress: ownerWallet.address,
      walletProvider: 'MetaMask',
      nonce: ownerCh.nonce,
      signature: await ownerWallet.signMessage(ownerCh.message),
      role: 'MERCHANT',
      shopName: `Jollof Express ${uniq}`,
    });
    const customerWallet = EthersWallet.createRandom();
    const customerCh = await authService.createWalletChallenge({ evmAddress: customerWallet.address });
    const customerLogin = await authService.signInWithWallet({
      evmAddress: customerWallet.address,
      walletProvider: 'MetaMask',
      nonce: customerCh.nonce,
      signature: await customerWallet.signMessage(customerCh.message),
      role: 'CUSTOMER',
    });

    const merchantId = ownerLogin.merchant!.id;
    expect(ownerLogin.storeQrLink).not.toBeNull();
    expect(ownerLogin.storeQrLink!.slug).toBe(ownerLogin.merchant!.slug);
    expect(ownerLogin.storeQrLink!.amountNgnKobo).toBeNull();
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
        payerUserId: customerLogin.user.id,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    const linkOrder = await paymentLinkService.createOrderFromPaymentLink(openLink.slug, {
      amountNgnKobo: 160_000n,
      payerUserId: customerLogin.user.id,
      idempotencyKey: `link-idem-${uniq}`,
    });
    expect(linkOrder.paymentLinkId).toBe(openLink.id);
    expect(linkOrder.payerUserId).toBe(customerLogin.user.id);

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

    const buyerOrders = await orderService.listPayerOrders(customerLogin.user.id);
    expect(buyerOrders.some((o) => o.id === linkOrder.id && o.status === 'PAID')).toBe(true);
  }, 45_000);
});
