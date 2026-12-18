import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { ccc } from '@ckb-ccc/core';
import type { HexString } from '@fiberpay/fiber-client';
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
  expect([200, 201]).toContain(loginRes.statusCode);
  return {
    ...loginRes.json(),
    nonce: ch.nonce,
    signature,
    message: ch.message,
  };
}

describe('Adversarial Security Suite (Auth, Nonce Replay, IDOR, Privilege Escalation, XSS/CORS)', () => {
  let app: FiberPayApp;
  const adminKey = `fp_admin_${randomBytes(16).toString('hex')}`;

  beforeAll(async () => {
    const config = loadApiConfig({
      env: {
        ...process.env,
        ADMIN_API_KEY: adminKey,
        APP_ORIGIN: 'https://fiberpay.example',
      },
    });
    app = await buildApp({
      config,
      runMigrationsOnStart: true,
      enablePoller: false,
      logger: false,
    });
  }, 30_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('blocks unsigned login, raw CKB address login, forged signatures, nonce replay, and cross-address nonce theft', async () => {
    const alice = EthersWallet.createRandom();
    const bob = EthersWallet.createRandom();

    // 1. Unsigned EVM login -> 401
    const noSig = await app.inject({
      method: 'POST',
      url: '/api/auth/wallet-login',
      payload: { evmAddress: alice.address, walletProvider: 'MetaMask' },
    });
    expect(noSig.statusCode).toBe(401);

    // 2. Raw unverified CKB address login -> 401
    const client = await app.ctx.ckbPayoutClient.getActiveClient();
    const ckbSigner = new ccc.SignerCkbPrivateKey(client, `0x${randomBytes(32).toString('hex')}`);
    const rawCkbAddr = await ckbSigner.getRecommendedAddress();
    const rawCkbLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/wallet-login',
      payload: { walletAddress: rawCkbAddr, walletProvider: 'RawPaste' },
    });
    expect(rawCkbLogin.statusCode).toBe(401);

    // 3. Challenge issued for Alice, signed by Bob -> 401
    const chRes = await app.inject({
      method: 'POST',
      url: '/api/auth/challenge',
      payload: { evmAddress: alice.address },
    });
    expect(chRes.statusCode).toBe(201);
    const ch = chRes.json() as { nonce: string; message: string };
    const bobSigOnAliceChallenge = await bob.signMessage(ch.message);

    const forgedRes = await app.inject({
      method: 'POST',
      url: '/api/auth/wallet-login',
      payload: {
        evmAddress: alice.address,
        nonce: ch.nonce,
        signature: bobSigOnAliceChallenge,
      },
    });
    expect(forgedRes.statusCode).toBe(401);

    // 4. Cross-address nonce substitution (Bob uses Alice's nonce with Bob's own address) -> 401
    const subRes = await app.inject({
      method: 'POST',
      url: '/api/auth/wallet-login',
      payload: {
        evmAddress: bob.address,
        nonce: ch.nonce,
        signature: bobSigOnAliceChallenge,
      },
    });
    expect(subRes.statusCode).toBe(401);

    // 5. Legitimate Alice signs ch.message -> 201 (forged attempt did NOT burn Alice's nonce!)
    const aliceSig = await alice.signMessage(ch.message);
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/auth/wallet-login',
      payload: {
        evmAddress: alice.address,
        nonce: ch.nonce,
        signature: aliceSig,
      },
    });
    expect(okRes.statusCode).toBe(201);

    // 6. Replaying Alice's exact valid nonce + signature -> 401
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/auth/wallet-login',
      payload: {
        evmAddress: alice.address,
        nonce: ch.nonce,
        signature: aliceSig,
      },
    });
    expect(replayRes.statusCode).toBe(401);

    // 7. Native CKB secp256k1 signed challenge succeeds and rejects replay
    const ckbPubkey = ccc.hexFrom(ccc.bytesFrom(ckbSigner.publicKey));
    const ckbChRes = await app.inject({
      method: 'POST',
      url: '/api/auth/challenge',
      payload: { walletPubkey: ckbPubkey, walletAddress: rawCkbAddr },
    });
    expect(ckbChRes.statusCode).toBe(201);
    const ckbCh = ckbChRes.json() as { nonce: string; message: string };
    const ckbSig = await ckbSigner.signMessageRaw(ckbCh.message);

    const ckbOk = await app.inject({
      method: 'POST',
      url: '/api/auth/wallet-login',
      payload: {
        walletPubkey: ckbPubkey,
        walletAddress: rawCkbAddr,
        walletProvider: 'CKB Signer',
        nonce: ckbCh.nonce,
        signature: ckbSig,
      },
    });
    expect(ckbOk.statusCode).toBe(201);
    expect(ckbOk.json().user.walletAddress).toBe(rawCkbAddr);

    const ckbReplay = await app.inject({
      method: 'POST',
      url: '/api/auth/wallet-login',
      payload: {
        walletPubkey: ckbPubkey,
        walletAddress: rawCkbAddr,
        nonce: ckbCh.nonce,
        signature: ckbSig,
      },
    });
    expect(ckbReplay.statusCode).toBe(401);
  });

  it('blocks unauthenticated access and cross-merchant IDOR on withdrawals, merchants, store keys, payment links, and orders', async () => {
    const uniq = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const aliceWallet = EthersWallet.createRandom();
    const bobWallet = EthersWallet.createRandom();

    const alice = await signedWalletLogin(app, aliceWallet, { shopName: `Alice Shop ${uniq}` });
    const bob = await signedWalletLogin(app, bobWallet, { shopName: `Bob Shop ${uniq}` });

    const aliceMerchantId = alice.merchant.id as string;
    const aliceSlug = alice.storeQrLink.slug as string;
    const aliceHeaders = { authorization: `Bearer ${alice.token}` };
    const bobHeaders = { authorization: `Bearer ${bob.token}` };

    // Alice saves bank details (should NEVER leak on public customer endpoints)
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/merchants/${aliceMerchantId}/payout-profile`,
      headers: aliceHeaders,
      payload: {
        bankCode: '058',
        bankAccountNumber: '0123456789',
        bankAccountName: 'Alice Secret Name',
        kybStatus: 'VERIFIED', // Attempt KYB self-approval -> MUST be stripped/ignored
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().merchant.kybStatus).toBe('PENDING');

    // Alice creates an order
    const ordRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: aliceHeaders,
      payload: {
        merchantId: aliceMerchantId,
        channel: 'QR',
        amountNgn: '1600',
        assetSymbol: 'RUSD',
        rail: 'FIBER',
      },
    });
    expect(ordRes.statusCode).toBe(201);
    const aliceOrderId = ordRes.json().order.id as string;

    // --- UNAUTHENTICATED ATTACKS (ALL MUST BE 401) ---
    expect((await app.inject({ method: 'GET', url: '/api/merchants' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/merchants/${aliceMerchantId}` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/merchants/${aliceMerchantId}/balance` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/merchants/${aliceMerchantId}/ledger` })).statusCode).toBe(401);
    expect(
      (await app.inject({
        method: 'PATCH',
        url: `/api/merchants/${aliceMerchantId}/payout-profile`,
        payload: { businessName: 'Hacked' },
      })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: 'POST', url: `/api/merchants/${aliceMerchantId}/store-key` })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({
        method: 'POST',
        url: '/api/withdrawals',
        payload: {
          merchantId: aliceMerchantId,
          destinationType: 'BANK',
          assetSymbol: 'RUSD',
          amountAsset: '100000000',
          bankCode: '058',
          bankAccountNumber: '0123456789',
        },
      })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: `/api/withdrawals?merchantId=${aliceMerchantId}` })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: `/api/orders?merchantId=${aliceMerchantId}` })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: 'POST', url: `/api/orders/${aliceOrderId}/cancel` })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({
        method: 'POST',
        url: '/api/payment-links',
        payload: { merchantId: aliceMerchantId, title: 'Rogue Link', assetSymbol: 'RUSD' },
      })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({
        method: 'PATCH',
        url: `/api/payment-links/${aliceSlug}`,
        payload: { active: false },
      })).statusCode,
    ).toBe(401);

    // --- CROSS-MERCHANT IDOR ATTACKS BY BOB (ALL MUST BE 403) ---
    // Bob's GET /api/merchants MUST NOT include Alice's merchant
    const bobList = await app.inject({ method: 'GET', url: '/api/merchants', headers: bobHeaders });
    expect(bobList.statusCode).toBe(200);
    expect(bobList.json().merchants.some((m: { id: string }) => m.id === aliceMerchantId)).toBe(false);

    expect(
      (await app.inject({ method: 'GET', url: `/api/merchants/${aliceMerchantId}`, headers: bobHeaders })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: 'GET', url: `/api/merchants/${aliceMerchantId}/balance`, headers: bobHeaders })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: 'GET', url: `/api/merchants/${aliceMerchantId}/ledger`, headers: bobHeaders })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({
        method: 'PATCH',
        url: `/api/merchants/${aliceMerchantId}/payout-profile`,
        headers: bobHeaders,
        payload: { businessName: 'Bob Hijacked' },
      })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({
        method: 'POST',
        url: `/api/merchants/${aliceMerchantId}/store-key`,
        headers: bobHeaders,
      })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({
        method: 'POST',
        url: '/api/withdrawals',
        headers: bobHeaders,
        payload: {
          merchantId: aliceMerchantId,
          destinationType: 'BANK',
          assetSymbol: 'RUSD',
          amountAsset: '100000000',
          bankCode: '058',
          bankAccountNumber: '0123456789',
        },
      })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({
        method: 'GET',
        url: `/api/withdrawals?merchantId=${aliceMerchantId}`,
        headers: bobHeaders,
      })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({
        method: 'GET',
        url: `/api/orders?merchantId=${aliceMerchantId}`,
        headers: bobHeaders,
      })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({
        method: 'POST',
        url: `/api/orders/${aliceOrderId}/cancel`,
        headers: bobHeaders,
      })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({
        method: 'POST',
        url: '/api/payment-links',
        headers: bobHeaders,
        payload: { merchantId: aliceMerchantId, title: 'Bob Rogue Link', assetSymbol: 'RUSD' },
      })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({
        method: 'PATCH',
        url: `/api/payment-links/${aliceSlug}`,
        headers: bobHeaders,
        payload: { active: false },
      })).statusCode,
    ).toBe(403);

    // --- PUBLIC ENDPOINTS MUST NOT LEAK PRIVATE MERCHANT DATA ---
    const pubLink = await app.inject({ method: 'GET', url: `/api/payment-links/${aliceSlug}` });
    expect(pubLink.statusCode).toBe(200);
    expect(pubLink.json().merchant.businessName).toBe(`Alice Shop ${uniq}`);
    expect(pubLink.json().merchant.bankAccountNumber).toBeUndefined();
    expect(pubLink.json().merchant.bankCode).toBeUndefined();
    expect(pubLink.json().merchant.walletAddress).toBeUndefined();
    expect(pubLink.json().merchant.ownerUserId).toBeUndefined();

    const pubOrder = await app.inject({ method: 'GET', url: `/api/orders/${aliceOrderId}` });
    expect(pubOrder.statusCode).toBe(200);
    expect(pubOrder.json().merchant.bankAccountNumber).toBeUndefined();
    expect(pubOrder.json().merchant.walletAddress).toBeUndefined();
  });

  it('scopes GET /api/payer/orders to the signed-in payer and validates paging', async () => {
    const unauth = await app.inject({ method: 'GET', url: '/api/payer/orders' });
    expect(unauth.statusCode).toBe(401);

    const payer = await signedWalletLogin(app, EthersWallet.createRandom());
    const headers = { authorization: `Bearer ${payer.token}` };

    const res = await app.inject({ method: 'GET', url: '/api/payer/orders?limit=10', headers });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ orders: [], limit: 10, offset: 0 });

    const bad = await app.inject({ method: 'GET', url: '/api/payer/orders?limit=0', headers });
    expect(bad.statusCode).toBe(400);
  }, 30_000);

  it('blocks unauthenticated POST /api/assets, javascript: redirect URLs, and untrusted CORS origins', async () => {
    const aliceWallet = EthersWallet.createRandom();
    const alice = await signedWalletLogin(app, aliceWallet, { shopName: `URL Check ${Date.now()}` });
    const aliceHeaders = { authorization: `Bearer ${alice.token}` };

    // 1. POST /api/assets without admin key -> 401; wrong key -> 403; valid admin key -> 201
    const sym = `SEC${Date.now().toString().slice(-5)}`;
    const payload = {
      symbol: sym,
      name: 'Admin Only Token',
      decimals: 8,
      typeScript: {
        code_hash: `0x${'cd'.repeat(32)}` as HexString,
        hash_type: 'data2' as const,
        args: `0x${randomBytes(32).toString('hex')}` as HexString,
      },
    };
    expect((await app.inject({ method: 'POST', url: '/api/assets', payload })).statusCode).toBe(401);
    expect(
      (await app.inject({
        method: 'POST',
        url: '/api/assets',
        headers: { authorization: 'Bearer wrong-admin-key-123456' },
        payload,
      })).statusCode,
    ).toBe(403);
    const adminOk = await app.inject({
      method: 'POST',
      url: '/api/assets',
      headers: { authorization: `Bearer ${adminKey}` },
      payload,
    });
    expect(adminOk.statusCode).toBe(201);
    await app.ctx.pool.query('DELETE FROM assets_whitelist WHERE symbol = $1', [sym]);

    // 2. javascript: / data: successUrl blocked with 400
    const badLink = await app.inject({
      method: 'POST',
      url: '/api/payment-links',
      headers: aliceHeaders,
      payload: {
        merchantId: alice.merchant.id,
        title: 'Bad URL Link',
        assetSymbol: 'RUSD',
        successUrl: 'javascript:alert(document.cookie)',
      },
    });
    expect(badLink.statusCode).toBe(400);

    const badOrder = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: aliceHeaders,
      payload: {
        merchantId: alice.merchant.id,
        amountNgn: '1600',
        assetSymbol: 'RUSD',
        successUrl: 'data:text/html,<script>alert(1)</script>',
      },
    });
    expect(badOrder.statusCode).toBe(400);

    // 3. Untrusted CORS origin is NOT reflected
    const evilCors = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'https://evil.attacker.example' },
    });
    expect(evilCors.headers['access-control-allow-origin']).toBeUndefined();

    const goodCors = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'https://fiberpay.example' },
    });
    expect(goodCors.headers['access-control-allow-origin']).toBe('https://fiberpay.example');
  });
});
