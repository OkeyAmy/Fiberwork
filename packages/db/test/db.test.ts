import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  clearMerchantsWalletByOwner,
  createDbPool,
  createMerchant,
  createOrder,
  createPaymentLink,
  createSession,
  createSwapOrder,
  createUser,
  createWithdrawal,
  deleteSessionByTokenHash,
  findMerchantByStoreKeyHash,
  findMerchantForUpdate,
  findOrderByIdempotencyKey,
  findOrderForUpdate,
  getAssetBySymbol,
  getMerchantAssetBalance,
  getMerchantBalances,
  getMerchantBySlug,
  getOrderById,
  getPaymentLinkBySlug,
  getSessionByTokenHash,
  getSwapOrderByOrderId,
  getSwapOrderByPaymentHash,
  getUserByEmail,
  getUserByWalletAddress,
  insertCreditOnce,
  insertVerificationEvent,
  insertWithdrawalDebit,
  isMutationBlockedError,
  isUniqueViolation,
  listAssets,
  listLedgerByMerchant,
  listMerchantsByOwner,
  listOrdersByMerchant,
  listOrdersByPayerUser,
  listPaymentLinksByMerchant,
  listVerificationEventsByOrder,
  listWithdrawalsByMerchant,
  MAX_UINT128,
  pgErrorCode,
  runMigrations,
  setMerchantStoreKey,
  setMerchantsWalletByOwner,
  updateMerchantPayoutProfile,
  updateOrderStatus,
  updatePaymentLink,
  updateSwapOrderStatus,
  updateUserWallet,
  updateWithdrawalStatus,
  withTransaction,
  type Pool,
} from '../src/index.js';

function randomPaymentHash(): string {
  return `0x${randomBytes(32).toString('hex')}`;
}

const TESTNET_RUSD = {
  code_hash: '0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a',
  hash_type: 'type' as const,
  args: '0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b',
  moleculeHex:
    '0x550000001000000030000000310000001142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a0120000000878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b',
  cellDepTypeIdArgs: '0x97d30b723c0b2c66e9cb8d4d0df4ab5d7222cbb00d4a9a2055ce2e5d7f0d8b0f',
};

const DEVNET_RUSD = {
  code_hash: '0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95',
  hash_type: 'data2' as const,
  args: '0x32e555f3ff8e135cece1351a6a2971518392c1e30375c1e006ad0ce8eac07947',
  moleculeHex:
    '0x5500000010000000300000003100000050bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95042000000032e555f3ff8e135cece1351a6a2971518392c1e30375c1e006ad0ce8eac07947',
};

describe('@fiberpay/db Postgres 17 tamper-evident ledger', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createDbPool();
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('runs migrations idempotently and seeds CKB + RUSD', async () => {
    const secondRun = await runMigrations(pool);
    expect(secondRun.applied).toEqual([]);
    expect(secondRun.skipped).toContain('001_initial_schema.sql');

    const assets = await listAssets(pool, { enabledOnly: true });
    const symbols = assets.map((a) => a.symbol);
    expect(symbols).toContain('CKB');
    expect(symbols).toContain('RUSD');

    const ckb = await getAssetBySymbol(pool, 'CKB');
    expect(ckb).not.toBeNull();
    expect(ckb?.decimals).toBe(8);
    expect(ckb?.typeScript).toBeNull();
    expect(ckb?.typeScriptMoleculeHex).toBeNull();

    const rusd = await getAssetBySymbol(pool, 'RUSD');
    expect(rusd).not.toBeNull();
    expect(rusd?.enabled).toBe(true);
    expect(rusd?.decimals).toBe(8);
    expect(rusd?.typeScript).not.toBeNull();
    expect(Array.isArray(rusd?.cellDeps)).toBe(true);
    expect((rusd?.cellDeps ?? []).length).toBeGreaterThan(0);

    const codeHash = rusd?.typeScript?.code_hash;
    expect([TESTNET_RUSD.code_hash, DEVNET_RUSD.code_hash]).toContain(codeHash);

    if (codeHash === TESTNET_RUSD.code_hash) {
      expect(rusd?.typeScript).toEqual({
        code_hash: TESTNET_RUSD.code_hash,
        hash_type: TESTNET_RUSD.hash_type,
        args: TESTNET_RUSD.args,
      });
      expect(rusd?.typeScriptMoleculeHex).toBe(TESTNET_RUSD.moleculeHex);
      expect(rusd?.cellDeps).toEqual([
        {
          type_id: {
            code_hash: '0x00000000000000000000000000000000000000000000000000545950455f4944',
            hash_type: 'type',
            args: TESTNET_RUSD.cellDepTypeIdArgs,
          },
        },
      ]);
    } else {
      expect(rusd?.typeScript).toEqual({
        code_hash: DEVNET_RUSD.code_hash,
        hash_type: DEVNET_RUSD.hash_type,
        args: DEVNET_RUSD.args,
      });
      expect(rusd?.typeScriptMoleculeHex).toBe(DEVNET_RUSD.moleculeHex);
      const firstDep = (rusd?.cellDeps?.[0] ?? {}) as {
        cell_dep?: { dep_type?: string; out_point?: { tx_hash?: string; index?: string } };
      };
      expect(firstDep.cell_dep?.dep_type).toBe('code');
      expect(firstDep.cell_dep?.out_point?.index).toBe('0x9');
      expect(firstDep.cell_dep?.out_point?.tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
    }
  });

  it('enforces unique payment_hash (23505) and unique order_id single-credit constraints', async () => {
    const merchant = await createMerchant(pool, {
      businessName: 'Zuri Electronics',
      category: 'Retail',
      kybStatus: 'VERIFIED',
    });
    const rusd = await getAssetBySymbol(pool, 'RUSD');

    const hashA = randomPaymentHash();
    const hashB = randomPaymentHash();
    const expiresAt = new Date(Date.now() + 15 * 60_000);

    const order1 = await createOrder(pool, {
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 500_000n,
      assetSymbol: 'RUSD',
      expectedAssetScript: rusd?.typeScript ?? null,
      expectedAssetScriptMoleculeHex: rusd?.typeScriptMoleculeHex ?? null,
      expectedAmount: '31250000',
      paymentHash: hashA,
      invoiceAddress: 'fibt1order1',
      rail: 'FIBER',
      swapSpreadBps: 0,
      fxRateNgnPerUnit: '1600.00000000',
      expiresAt,
    });

    const order2 = await createOrder(pool, {
      merchantId: merchant.id,
      channel: 'LINK',
      amountNgnKobo: 500_000n,
      assetSymbol: 'RUSD',
      expectedAmount: '31250000',
      paymentHash: hashB,
      invoiceAddress: 'fibt1order2',
      rail: 'FIBER',
      swapSpreadBps: 0,
      expiresAt,
    });

    const credit1 = await insertCreditOnce(pool, {
      merchantId: merchant.id,
      orderId: order1.id,
      paymentHash: hashA,
      assetSymbol: 'RUSD',
      amount: '31250000',
      swapFee: '0',
    });
    expect(credit1.type).toBe('CREDIT');
    expect(credit1.amount).toBe('31250000');

    // Duplicate payment_hash on a different order must fail with 23505
    let dupHashErr: unknown;
    try {
      await insertCreditOnce(pool, {
        merchantId: merchant.id,
        orderId: order2.id,
        paymentHash: hashA,
        assetSymbol: 'RUSD',
        amount: '31250000',
      });
    } catch (err) {
      dupHashErr = err;
    }
    expect(pgErrorCode(dupHashErr)).toBe('23505');
    expect(isUniqueViolation(dupHashErr)).toBe(true);

    // Duplicate order_id even with a fresh payment_hash must fail with 23505
    let dupOrderErr: unknown;
    try {
      await insertCreditOnce(pool, {
        merchantId: merchant.id,
        orderId: order1.id,
        paymentHash: hashB,
        assetSymbol: 'RUSD',
        amount: '31250000',
      });
    } catch (err) {
      dupOrderErr = err;
    }
    expect(pgErrorCode(dupOrderErr)).toBe('23505');
    expect(isUniqueViolation(dupOrderErr)).toBe(true);
  });

  it('blocks UPDATE and DELETE mutations on ledger_entries via trigger', async () => {
    const merchant = await createMerchant(pool, {
      businessName: 'Mama Nkechi Provisions',
      category: 'Grocery',
    });
    const hash = randomPaymentHash();
    const order = await createOrder(pool, {
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 150_000n,
      assetSymbol: 'CKB',
      expectedAmount: '1000000000',
      paymentHash: hash,
      expiresAt: new Date(Date.now() + 10 * 60_000),
    });

    const entry = await insertCreditOnce(pool, {
      merchantId: merchant.id,
      orderId: order.id,
      paymentHash: hash,
      assetSymbol: 'CKB',
      amount: '1000000000',
    });

    let updateErr: unknown;
    try {
      await pool.query('UPDATE ledger_entries SET amount = $1 WHERE id = $2', ['999', entry.id]);
    } catch (err) {
      updateErr = err;
    }
    expect(isMutationBlockedError(updateErr)).toBe(true);
    expect((updateErr as Error).message).toMatch(/append-only/i);

    let deleteErr: unknown;
    try {
      await pool.query('DELETE FROM ledger_entries WHERE id = $1', [entry.id]);
    } catch (err) {
      deleteErr = err;
    }
    expect(isMutationBlockedError(deleteErr)).toBe(true);
    expect((deleteErr as Error).message).toMatch(/append-only/i);
  });

  it('preserves uint128 precision (99999999999999999999999999) and BIGINT kobo without float truncation', async () => {
    const hugeUint128 = '99999999999999999999999999';
    const secondCredit = '12345678901234567890123456';
    const debitAmount = '22222222222222222222222222';
    const expectedAvailable = (
      BigInt(hugeUint128) +
      BigInt(secondCredit) -
      BigInt(debitAmount)
    ).toString(10);
    const largeKobo = 9_007_199_254_740_993n; // > Number.MAX_SAFE_INTEGER

    const merchant = await createMerchant(pool, {
      businessName: 'Lagos Bullion Desk',
      category: 'Wholesale',
    });

    const hash1 = randomPaymentHash();
    const hash2 = randomPaymentHash();
    const expiresAt = new Date(Date.now() + 30 * 60_000);

    const order1 = await createOrder(pool, {
      merchantId: merchant.id,
      channel: 'LINK',
      amountNgnKobo: largeKobo,
      assetSymbol: 'RUSD',
      expectedAmount: hugeUint128,
      paymentHash: hash1,
      expiresAt,
    });
    expect(order1.amountNgnKobo).toBe(largeKobo);
    expect(order1.expectedAmount).toBe(hugeUint128);

    const fetchedOrder1 = await getOrderById(pool, order1.id);
    expect(fetchedOrder1?.amountNgnKobo).toBe(largeKobo);
    expect(fetchedOrder1?.expectedAmount).toBe(hugeUint128);

    const order2 = await createOrder(pool, {
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 100_000n,
      assetSymbol: 'RUSD',
      expectedAmount: secondCredit,
      paymentHash: hash2,
      expiresAt,
    });

    await withTransaction(pool, async (client) => {
      const lockedOrder1 = await findOrderForUpdate(client, order1.id);
      expect(lockedOrder1?.expectedAmount).toBe(hugeUint128);

      await insertCreditOnce(client, {
        merchantId: merchant.id,
        orderId: order1.id,
        paymentHash: hash1,
        assetSymbol: 'RUSD',
        amount: hugeUint128,
      });
      await updateOrderStatus(client, order1.id, {
        status: 'PAID',
        settledAt: new Date(),
      });

      await insertCreditOnce(client, {
        merchantId: merchant.id,
        orderId: order2.id,
        paymentHash: hash2,
        assetSymbol: 'RUSD',
        amount: secondCredit,
      });
      await updateOrderStatus(client, order2.id, {
        status: 'PAID',
        settledAt: new Date(),
      });

      const lockedMerchant = await findMerchantForUpdate(client, merchant.id);
      expect(lockedMerchant?.id).toBe(merchant.id);

      const withdrawal = await createWithdrawal(client, {
        merchantId: merchant.id,
        destinationType: 'WALLET',
        assetSymbol: 'RUSD',
        amountAsset: debitAmount,
        executionMode: 'DRY_RUN',
        status: 'PENDING',
      });

      await insertWithdrawalDebit(client, {
        merchantId: merchant.id,
        withdrawalId: withdrawal.id,
        assetSymbol: 'RUSD',
        amount: debitAmount,
      });

      await updateWithdrawalStatus(client, withdrawal.id, {
        status: 'COMPLETED',
        providerRef: 'sim-payout-1',
        completedAt: new Date(),
      });
    });

    const balances = await getMerchantBalances(pool, merchant.id);
    expect(balances).toHaveLength(1);
    expect(balances[0]).toEqual({
      assetSymbol: 'RUSD',
      creditedTotal: (BigInt(hugeUint128) + BigInt(secondCredit)).toString(10),
      withdrawnTotal: debitAmount,
      swapFeeTotal: '0',
      availableBalance: expectedAvailable,
    });

    const rusdBal = await getMerchantAssetBalance(pool, merchant.id, 'RUSD');
    expect(rusdBal.availableBalance).toBe(expectedAvailable);

    const ckbBal = await getMerchantAssetBalance(pool, merchant.id, 'CKB');
    expect(ckbBal.availableBalance).toBe('0');

    // Verify MAX_UINT128 is accepted and MAX_UINT128 + 1 is rejected
    const maxOrder = await createOrder(pool, {
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 100n,
      assetSymbol: 'CKB',
      expectedAmount: MAX_UINT128.toString(10),
      paymentHash: randomPaymentHash(),
      expiresAt,
    });
    expect(maxOrder.expectedAmount).toBe(MAX_UINT128.toString(10));

    await expect(
      createOrder(pool, {
        merchantId: merchant.id,
        channel: 'QR',
        amountNgnKobo: 100n,
        assetSymbol: 'CKB',
        expectedAmount: (MAX_UINT128 + 1n).toString(10),
        paymentHash: randomPaymentHash(),
        expiresAt,
      }),
    ).rejects.toThrow(/uint128/i);
  });

  it('supports merchant profile updates, swap_orders, withdrawals, and verification_events', async () => {
    const merchant = await createMerchant(pool, {
      businessName: 'Abuja Coffee Co',
      category: 'Cafe',
    });

    const updatedMerchant = await updateMerchantPayoutProfile(pool, merchant.id, {
      bankCode: '058',
      bankAccountNumber: '0123456789',
      bankAccountName: 'Abuja Coffee Co Ltd',
      walletAddress: 'ckt1qyqexampleaddress',
      kybStatus: 'VERIFIED',
    });
    expect(updatedMerchant?.kybStatus).toBe('VERIFIED');
    expect(updatedMerchant?.bankCode).toBe('058');

    const hash = randomPaymentHash();
    const order = await createOrder(pool, {
      merchantId: merchant.id,
      channel: 'QR',
      amountNgnKobo: 250_000n,
      assetSymbol: 'RUSD',
      expectedAmount: '15625000',
      paymentHash: hash,
      rail: 'LIGHTNING',
      swapSpreadBps: 40,
      lightningInvoice: 'lnbc2500u1example',
      invoiceAddress: 'fibt1example',
      expiresAt: new Date(Date.now() + 10 * 60_000),
    });

    const swap = await createSwapOrder(pool, {
      orderId: order.id,
      mode: 'FNN_CCH',
      paymentHash: hash,
      lightningInvoice: 'lnbc2500u1example',
      fiberInvoice: 'fibt1example',
      amountSats: 25_000n,
      feeSats: 100n,
      spreadBps: 40,
    });
    expect(swap.spreadBps).toBe(40);
    expect(swap.amountSats).toBe(25_000n);

    const settledSwap = await updateSwapOrderStatus(pool, order.id, {
      status: 'SETTLED',
      feeSats: 100n,
    });
    expect(settledSwap?.status).toBe('SETTLED');
    expect((await getSwapOrderByOrderId(pool, order.id))?.id).toBe(swap.id);
    expect((await getSwapOrderByPaymentHash(pool, hash))?.id).toBe(swap.id);

    // Spread outside 30..50 must fail both validation and SQL CHECK
    await expect(
      pool.query(
        `
          INSERT INTO swap_orders (order_id, mode, payment_hash, amount_sats, spread_bps)
          VALUES ($1, 'FNN_CCH', $2, 1000, 10)
        `,
        [randomUUID(), randomPaymentHash()],
      ),
    ).rejects.toThrow();

    // VAT != 0 must fail SQL CHECK
    await expect(
      pool.query(
        `
          INSERT INTO withdrawals (merchant_id, destination_type, asset_symbol, amount_asset, vat_ngn_kobo)
          VALUES ($1, 'BANK', 'RUSD', '100', 75)
        `,
        [merchant.id],
      ),
    ).rejects.toThrow();

    await insertVerificationEvent(pool, {
      orderId: order.id,
      paymentHash: hash,
      observedStatus: 'Paid',
      verdict: 'CREDITED',
      reason: 'Exact match verified',
      rawInvoice: { status: 'Paid', amount: '15625000' },
    });

    const events = await listVerificationEventsByOrder(pool, order.id);
    expect(events).toHaveLength(1);
    expect(events[0].verdict).toBe('CREDITED');

    const orders = await listOrdersByMerchant(pool, merchant.id);
    expect(orders).toHaveLength(1);

    const ledger = await listLedgerByMerchant(pool, merchant.id);
    expect(ledger).toEqual([]);

    const withdrawals = await listWithdrawalsByMerchant(pool, merchant.id);
    expect(withdrawals).toEqual([]);
  });

  it('supports users, sessions, payment_links, merchant store keys, and uq_orders_merchant_idempotency', async () => {
    const secondRun = await runMigrations(pool);
    expect(secondRun.skipped).toContain('002_users_wallets_checkout.sql');
    expect(secondRun.skipped).toContain('003_external_wallets_and_store_slug.sql');
    expect(secondRun.skipped).toContain('004_wallet_first_auth.sql');

    const uniqueSuffix = randomBytes(4).toString('hex');
    const walletOnlyAddr = `ckt1qyqwalletfirst${uniqueSuffix}`;
    const walletUser = await createUser(pool, {
      email: null,
      passwordHash: null,
      role: 'MERCHANT',
      displayName: 'MetaMask Store',
      walletAddress: walletOnlyAddr,
      walletType: 'EVM_OMNILOCK',
      evmAddress: `0x${randomBytes(20).toString('hex')}`,
      walletProvider: 'MetaMask',
      walletConnected: true,
    });
    expect(walletUser.email).toBeNull();
    expect(walletUser.walletConnected).toBe(true);
    expect((await getUserByWalletAddress(pool, walletOnlyAddr))?.id).toBe(walletUser.id);

    const user = await createUser(pool, {
      email: `owner-${uniqueSuffix}@fiberpay.test`,
      passwordHash: 'scrypt:deadbeef:cafe',
      role: 'BOTH',
      displayName: 'Tunde Shopkeeper',
    });
    expect(user.walletAddress).toBeNull();
    expect(user.walletConnected).toBe(false);
    expect((await getUserByEmail(pool, user.email!.toUpperCase()))?.id).toBe(user.id);

    const tokenHash = randomBytes(32).toString('hex');
    const sess = await createSession(pool, {
      userId: user.id,
      tokenHash,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    expect((await getSessionByTokenHash(pool, tokenHash))?.id).toBe(sess.id);

    const storeSlug = `store-${uniqueSuffix}`;
    const merchant = await createMerchant(pool, {
      slug: storeSlug,
      businessName: `Store ${uniqueSuffix}`,
      category: 'Retail',
      ownerUserId: user.id,
    });
    expect(merchant.ownerUserId).toBe(user.id);
    expect(merchant.slug).toBe(storeSlug);
    expect((await getMerchantBySlug(pool, storeSlug))?.id).toBe(merchant.id);
    expect((await listMerchantsByOwner(pool, user.id)).map((m) => m.id)).toContain(merchant.id);

    const keyHash = randomBytes(32).toString('hex');
    const withKey = await setMerchantStoreKey(pool, merchant.id, {
      storeKeyPrefix: 'fp_dev_123456',
      storeKeyHash: keyHash,
    });
    expect(withKey?.storeKeyPrefix).toBe('fp_dev_123456');
    expect((await findMerchantByStoreKeyHash(pool, keyHash))?.id).toBe(merchant.id);

    const ckbAddr = `ckt1qyqtestwallet${uniqueSuffix}`;
    const connectedUser = await updateUserWallet(pool, user.id, {
      walletAddress: ckbAddr,
      evmAddress: '0xd8da6bf26964af9d7eed9e03e53415d37aa96045',
      walletProvider: 'metamask',
      walletType: 'EVM_OMNILOCK',
      walletConnected: true,
    });
    expect(connectedUser?.walletConnected).toBe(true);
    expect(connectedUser?.walletType).toBe('EVM_OMNILOCK');
    const updatedShops = await setMerchantsWalletByOwner(pool, user.id, ckbAddr);
    expect(updatedShops[0]?.walletAddress).toBe(ckbAddr);

    const clearedShops = await clearMerchantsWalletByOwner(pool, user.id);
    expect(clearedShops[0]?.walletAddress).toBeNull();
    const disconnectedUser = await updateUserWallet(pool, user.id, {
      walletAddress: null,
      evmAddress: null,
      walletProvider: null,
      walletType: null,
      walletConnected: false,
    });
    expect(disconnectedUser?.walletAddress).toBeNull();
    expect(disconnectedUser?.walletConnected).toBe(false);

    const link = await createPaymentLink(pool, {
      merchantId: merchant.id,
      slug: `coffee-${uniqueSuffix}`,
      title: 'Iced Latte',
      description: 'Counter payment link',
      amountNgnKobo: 250_000n,
      assetSymbol: 'RUSD',
      defaultRail: 'FIBER',
      successUrl: 'https://shop.example/thanks',
    });
    expect((await getPaymentLinkBySlug(pool, link.slug))?.id).toBe(link.id);
    expect((await listPaymentLinksByMerchant(pool, merchant.id)).map((l) => l.id)).toContain(
      link.id,
    );

    const deactivated = await updatePaymentLink(pool, link.slug, { active: false });
    expect(deactivated?.active).toBe(false);

    const idemOrder = await createOrder(pool, {
      merchantId: merchant.id,
      channel: 'LINK',
      amountNgnKobo: 250_000n,
      assetSymbol: 'RUSD',
      expectedAmount: '15625000',
      paymentHash: randomPaymentHash(),
      paymentLinkId: link.id,
      payerUserId: user.id,
      externalOrderRef: 'CART-991',
      successUrl: 'https://shop.example/thanks',
      idempotencyKey: `idem-${uniqueSuffix}`,
      expiresAt: new Date(Date.now() + 900_000),
    });
    expect(idemOrder.paymentLinkId).toBe(link.id);
    expect(idemOrder.payerUserId).toBe(user.id);
    expect(idemOrder.externalOrderRef).toBe('CART-991');
    expect((await findOrderByIdempotencyKey(pool, merchant.id, `idem-${uniqueSuffix}`))?.id).toBe(
      idemOrder.id,
    );
    expect((await listOrdersByPayerUser(pool, user.id)).map((o) => o.id)).toContain(idemOrder.id);

    let dupIdemErr: unknown;
    try {
      await createOrder(pool, {
        merchantId: merchant.id,
        channel: 'LINK',
        amountNgnKobo: 250_000n,
        assetSymbol: 'RUSD',
        expectedAmount: '15625000',
        paymentHash: randomPaymentHash(),
        idempotencyKey: `idem-${uniqueSuffix}`,
        expiresAt: new Date(Date.now() + 900_000),
      });
    } catch (err) {
      dupIdemErr = err;
    }
    expect(pgErrorCode(dupIdemErr)).toBe('23505');
    expect(await deleteSessionByTokenHash(pool, tokenHash)).toBe(true);
    expect(await getSessionByTokenHash(pool, tokenHash)).toBeNull();
  });
});
