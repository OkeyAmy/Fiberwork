import { randomBytes, randomUUID } from 'node:crypto';
import {
  createMerchant,
  createOrder,
  createPaymentLink,
  createWithdrawal,
  findMerchantForUpdate,
  findOrderByIdempotencyKey,
  findOrderForUpdate,
  getAssetBySymbol,
  getMerchantAssetBalance,
  getMerchantById,
  getMerchantBySlug,
  getMerchantBalances,
  getOrderById,
  getPaymentLinkBySlug,
  getWithdrawalById,
  insertVerificationEvent,
  insertWithdrawalDebit,
  isUniqueViolation,
  listLedgerByMerchant,
  listMerchants,
  listOrdersByMerchant,
  listOrdersByPayerUser,
  listPaymentLinksByMerchant,
  listWithdrawalsByMerchant,
  parsePositiveInt64,
  parsePositiveUint128String,
  slugSchema,
  updateMerchantPayoutProfile,
  updateOrderStatus,
  updatePaymentLink,
  updateWithdrawalStatus,
  withTransaction,
  type AssetRecord,
  type ExecutionMode,
  type KybStatus,
  type LedgerEntryRecord,
  type LedgerEntryType,
  type MerchantBalance,
  type MerchantRecord,
  type OrderChannel,
  type OrderRail,
  type OrderRecord,
  type OrderStatus,
  type PaymentLinkRecord,
  type Pool,
  type SwapMode,
  type UpdateMerchantPayoutProfileInput,
  type WithdrawalDestinationType,
  type WithdrawalRecord,
  type WithdrawalStatus,
} from '@fiberpay/db';
import {
  CkbL1PayoutClient,
  ScriptSchema,
  encodeScriptMoleculeHex,
  encodeU128Hex,
  encodeU64Hex,
  type CkbPayoutNetwork,
  type Currency,
  type FiberRpcClient,
  type HexString,
  type Script,
  type UdtDep,
} from '@fiberpay/fiber-client';
import {
  convertAssetToNgnKobo,
  loadFxRatesConfig,
  quoteOrder,
  type FxRatesConfig,
} from './fx-quote.js';
import { OrderNotFoundError } from './verifier.js';
import {
  IdempotencyConflictError,
  InsufficientBalanceError,
  MerchantNotFoundError,
  OrderStateError,
  PaymentLinkNotFoundError,
  UnsupportedAssetError,
  ValidationError,
} from './errors.js';
import { buildStoreSlug } from './auth.js';

export {
  InsufficientBalanceError,
  MerchantNotFoundError,
  OrderStateError,
  UnsupportedAssetError,
  ValidationError,
};

// ============================================================================
// Structural Interfaces for Parallel A4 Adapters (CrossChainSwapHub & OffRamp)
// ============================================================================

export interface CreateLightningSwapOrderInput {
  orderId: string;
  amountNgnKobo: bigint;
  assetSymbol: string;
  expectedAmountAsset: bigint;
  amountSats: bigint;
  feeSats: bigint;
  spreadBps: number;
  expirySeconds: number;
  description: string;
  udtTypeScript: Script | null;
}

export interface CreateLightningSwapOrderResult {
  fiberInvoiceAddress: string;
  lightningInvoice: string;
  paymentHash: HexString;
  mode: SwapMode;
}

export interface LightningSwapCoordinator {
  createLightningSwapOrder(
    input: CreateLightningSwapOrderInput,
  ): Promise<CreateLightningSwapOrderResult>;
  cancelSwap?(orderId: string): Promise<void>;
}

export interface BankAccountVerificationInput {
  bankCode: string;
  accountNumber: string;
  accountName?: string | null;
}

export interface BankAccountVerificationResult {
  verified: boolean;
  bankCode: string;
  accountNumber: string;
  accountName: string;
  bankName?: string;
  providerRef?: string;
  reason?: string;
}

export interface NairaPayoutQuoteInput {
  amountNgnKobo: bigint;
  assetSymbol?: string;
  amountAsset?: bigint;
}

export interface NairaPayoutQuote {
  grossAmountNgnKobo: bigint;
  stampDutyNgnKobo: bigint;
  vatNgnKobo: bigint;
  netAmountNgnKobo: bigint;
}

export interface InitiateNairaPayoutInput {
  withdrawalId: string;
  merchantId: string;
  bankCode: string;
  accountNumber: string;
  accountName: string;
  amountNgnKobo: bigint;
  assetSymbol: string;
  amountAsset: bigint;
  narration?: string;
}

export interface InitiateNairaPayoutResult {
  providerRef: string;
  executionMode: ExecutionMode;
  status: WithdrawalStatus;
  grossAmountNgnKobo: bigint;
  stampDutyNgnKobo: bigint;
  vatNgnKobo: bigint;
  netAmountNgnKobo: bigint;
  failureReason?: string | null;
}

export interface OffRampGateway {
  readonly providerName: string;
  readonly executionMode: ExecutionMode;
  verifyBankAccount(
    input: BankAccountVerificationInput,
  ): Promise<BankAccountVerificationResult>;
  quoteNairaPayout(input: NairaPayoutQuoteInput): Promise<NairaPayoutQuote> | NairaPayoutQuote;
  initiatePayout(input: InitiateNairaPayoutInput): Promise<InitiateNairaPayoutResult>;
}

// Domain Errors (defined in ./errors.ts and re-exported above)

// ============================================================================
// Shared Helpers
// ============================================================================

function resolveNetworkFromEnv(): CkbPayoutNetwork {
  const raw = (process.env.CKB_NETWORK ?? process.env.FIBER_NETWORK ?? 'devnet').trim();
  if (raw === 'devnet' || raw === 'testnet' || raw === 'mainnet') {
    return raw;
  }
  return 'devnet';
}

function resolveCurrency(explicit?: Currency): Currency {
  const raw = (explicit ?? process.env.FIBER_CURRENCY ?? 'Fibd').trim();
  if (raw === 'Fibb' || raw === 'Fibt' || raw === 'Fibd') {
    return raw;
  }
  throw new ValidationError(`Invalid FIBER_CURRENCY: ${raw}`);
}

function syncAssetToPayoutClient(client: CkbL1PayoutClient, asset: AssetRecord): void {
  if (!asset.typeScript) {
    return;
  }
  const typeScript = ScriptSchema.parse(asset.typeScript);
  const moleculeHex = asset.typeScriptMoleculeHex
    ? (asset.typeScriptMoleculeHex.toLowerCase() as HexString)
    : encodeScriptMoleculeHex(typeScript);

  client.assetRegistry.register({
    symbol: asset.symbol,
    name: asset.name,
    decimals: asset.decimals,
    minimumUnitName: `${asset.symbol.toLowerCase()}_units`,
    typeScript,
    moleculeHex,
    cellDeps: (asset.cellDeps ?? []) as UdtDep[],
  });
}

// ============================================================================
// MerchantService
// ============================================================================

export interface MerchantServiceConfig {
  pool: Pool;
  ckbPayoutClient?: CkbL1PayoutClient;
  offRampGateway?: OffRampGateway;
}

export interface RegisterMerchantInput {
  id?: string;
  slug?: string;
  businessName: string;
  category?: string;
  bankCode?: string | null;
  bankAccountNumber?: string | null;
  bankAccountName?: string | null;
  bankDetailsRef?: Record<string, unknown> | null;
  walletAddress?: string | null;
  kybStatus?: KybStatus;
  ownerUserId?: string | null;
}

export class MerchantService {
  private readonly pool: Pool;
  private readonly ckbPayoutClient: CkbL1PayoutClient;
  private readonly offRampGateway?: OffRampGateway;

  constructor(config: MerchantServiceConfig) {
    this.pool = config.pool;
    this.ckbPayoutClient =
      config.ckbPayoutClient ??
      new CkbL1PayoutClient({
        network: resolveNetworkFromEnv(),
        rpcUrl: process.env.CKB_RPC_URL,
      });
    this.offRampGateway = config.offRampGateway;
  }

  private async validateWalletAddressIfSet(
    walletAddress: string | null | undefined,
  ): Promise<string | null | undefined> {
    if (walletAddress === undefined || walletAddress === null) {
      return walletAddress;
    }
    const trimmed = walletAddress.trim();
    if (!trimmed) {
      return null;
    }
    const res = await this.ckbPayoutClient.validateAddress(trimmed);
    if (!res.valid) {
      throw new ValidationError(`Invalid CKB wallet address: ${res.error}`);
    }
    return res.address;
  }

  private async verifyBankProfileIfSet(input: {
    bankCode: string | null;
    bankAccountNumber: string | null;
    bankAccountName: string | null;
    bankDetailsRef: Record<string, unknown> | null;
  }): Promise<{
    bankCode: string | null;
    bankAccountNumber: string | null;
    bankAccountName: string | null;
    bankDetailsRef: Record<string, unknown> | null;
  }> {
    const code = input.bankCode?.trim() || null;
    const acct = input.bankAccountNumber?.trim() || null;
    if (!code && !acct) {
      return {
        bankCode: null,
        bankAccountNumber: null,
        bankAccountName: input.bankAccountName ?? null,
        bankDetailsRef: input.bankDetailsRef ?? null,
      };
    }
    if (!code || !acct) {
      throw new ValidationError('Both bankCode and bankAccountNumber are required for bank payout');
    }
    if (!this.offRampGateway) {
      throw new ValidationError(
        'OffRampGateway must be configured to verify Naira bank payout details',
      );
    }
    const verification = await this.offRampGateway.verifyBankAccount({
      bankCode: code,
      accountNumber: acct,
      accountName: input.bankAccountName,
    });
    if (!verification.verified) {
      throw new ValidationError(
        `Bank account verification failed: ${verification.reason ?? 'unverified account'}`,
      );
    }
    return {
      bankCode: verification.bankCode,
      bankAccountNumber: verification.accountNumber,
      bankAccountName: verification.accountName,
      bankDetailsRef: {
        ...(input.bankDetailsRef ?? {}),
        provider: this.offRampGateway.providerName,
        bankName: verification.bankName ?? null,
        providerRef: verification.providerRef ?? null,
        verified: true,
      },
    };
  }

  async registerMerchant(input: RegisterMerchantInput): Promise<MerchantRecord> {
    const walletAddress = await this.validateWalletAddressIfSet(input.walletAddress);
    const bank = await this.verifyBankProfileIfSet({
      bankCode: input.bankCode ?? null,
      bankAccountNumber: input.bankAccountNumber ?? null,
      bankAccountName: input.bankAccountName ?? null,
      bankDetailsRef: input.bankDetailsRef ?? null,
    });

    const slug = input.slug ? slugSchema.parse(input.slug) : buildStoreSlug(input.businessName);

    return withTransaction(this.pool, async (tx) => {
      const merchant = await createMerchant(tx, {
        id: input.id,
        slug,
        businessName: input.businessName,
        category: input.category?.trim() || 'General Retail',
        walletAddress: walletAddress ?? null,
        bankCode: bank.bankCode,
        bankAccountNumber: bank.bankAccountNumber,
        bankAccountName: bank.bankAccountName,
        bankDetailsRef: bank.bankDetailsRef,
        kybStatus: input.kybStatus,
        ownerUserId: input.ownerUserId ?? null,
      });

      const rusd = await getAssetBySymbol(tx, 'RUSD');
      const defaultAsset = rusd?.enabled ? 'RUSD' : 'CKB';
      await createPaymentLink(tx, {
        merchantId: merchant.id,
        slug,
        title: `${merchant.businessName} Store QR`,
        description: 'Scan and enter the total for your purchase',
        amountNgnKobo: null,
        assetSymbol: defaultAsset,
        defaultRail: 'FIBER',
        active: true,
      });

      return merchant;
    });
  }

  async getMerchant(merchantId: string): Promise<MerchantRecord | null> {
    return getMerchantById(this.pool, merchantId);
  }

  async getMerchantBySlug(slug: string): Promise<MerchantRecord | null> {
    return getMerchantBySlug(this.pool, slug);
  }

  async listMerchants(options?: { limit?: number; offset?: number }): Promise<MerchantRecord[]> {
    return listMerchants(this.pool, options);
  }

  async updatePayoutProfile(
    merchantId: string,
    patch: UpdateMerchantPayoutProfileInput,
  ): Promise<MerchantRecord> {
    const existing = await getMerchantById(this.pool, merchantId);
    if (!existing) {
      throw new MerchantNotFoundError(merchantId);
    }

    const nextPatch: UpdateMerchantPayoutProfileInput = { ...patch };

    if (patch.walletAddress !== undefined) {
      nextPatch.walletAddress = await this.validateWalletAddressIfSet(patch.walletAddress);
    }

    if (
      patch.bankCode !== undefined ||
      patch.bankAccountNumber !== undefined ||
      patch.bankAccountName !== undefined ||
      patch.bankDetailsRef !== undefined
    ) {
      const bank = await this.verifyBankProfileIfSet({
        bankCode: patch.bankCode !== undefined ? patch.bankCode : existing.bankCode,
        bankAccountNumber:
          patch.bankAccountNumber !== undefined
            ? patch.bankAccountNumber
            : existing.bankAccountNumber,
        bankAccountName:
          patch.bankAccountName !== undefined ? patch.bankAccountName : existing.bankAccountName,
        bankDetailsRef:
          patch.bankDetailsRef !== undefined ? patch.bankDetailsRef : existing.bankDetailsRef,
      });
      nextPatch.bankCode = bank.bankCode;
      nextPatch.bankAccountNumber = bank.bankAccountNumber;
      nextPatch.bankAccountName = bank.bankAccountName;
      nextPatch.bankDetailsRef = bank.bankDetailsRef;
    }

    const updated = await updateMerchantPayoutProfile(this.pool, merchantId, nextPatch);
    if (!updated) {
      throw new MerchantNotFoundError(merchantId);
    }
    return updated;
  }
}

// ============================================================================
// OrderService
// ============================================================================

export interface OrderServiceConfig {
  pool: Pool;
  fiberHub: FiberRpcClient;
  rates?: FxRatesConfig;
  currency?: Currency;
  swapCoordinator?: LightningSwapCoordinator;
}

export interface CreateOrderServiceInput {
  merchantId: string;
  channel: OrderChannel;
  amountNgnKobo: bigint | string;
  assetSymbol: string;
  rail?: OrderRail;
  swapSpreadBps?: number;
  paymentLinkId?: string | null;
  payerUserId?: string | null;
  externalOrderRef?: string | null;
  successUrl?: string | null;
  idempotencyKey?: string | null;
}

export class OrderService {
  private readonly pool: Pool;
  private readonly fiberHub: FiberRpcClient;
  private readonly rates?: FxRatesConfig;
  private readonly currency: Currency;
  private readonly swapCoordinator?: LightningSwapCoordinator;

  constructor(config: OrderServiceConfig) {
    this.pool = config.pool;
    this.fiberHub = config.fiberHub;
    this.rates = config.rates;
    this.currency = resolveCurrency(config.currency);
    this.swapCoordinator = config.swapCoordinator;
  }

  async createOrder(input: CreateOrderServiceInput): Promise<OrderRecord> {
    const merchant = await getMerchantById(this.pool, input.merchantId);
    if (!merchant) {
      throw new MerchantNotFoundError(input.merchantId);
    }

    const symbol = input.assetSymbol.trim().toUpperCase();
    const asset = await getAssetBySymbol(this.pool, symbol);
    if (!asset || !asset.enabled) {
      throw new UnsupportedAssetError(input.assetSymbol);
    }

    const rail: OrderRail = input.rail ?? 'FIBER';
    const amountNgnKobo = parsePositiveInt64(input.amountNgnKobo, 'amountNgnKobo');
    const idempotencyKey = input.idempotencyKey?.trim() || null;

    if (idempotencyKey) {
      const existing = await findOrderByIdempotencyKey(this.pool, merchant.id, idempotencyKey);
      if (existing) {
        if (
          existing.amountNgnKobo !== amountNgnKobo ||
          existing.assetSymbol !== asset.symbol ||
          existing.rail !== rail
        ) {
          throw new IdempotencyConflictError(idempotencyKey);
        }
        return existing;
      }
    }

    const quote = quoteOrder({
      amountNgnKobo,
      assetSymbol: asset.symbol,
      rail,
      swapSpreadBps: input.swapSpreadBps,
      channel: input.channel,
      decimals: asset.decimals,
      rates: this.rates ?? loadFxRatesConfig(),
    });

    const orderId = randomUUID();
    const description = `fiberpay:merchant:${merchant.id}:order:${orderId}`;
    const udtTypeScript = asset.typeScript ? ScriptSchema.parse(asset.typeScript) : null;
    const externalOrderRef = input.externalOrderRef?.trim() || null;
    const successUrl = input.successUrl?.trim() || null;

    if (rail === 'FIBER') {
      const inv = await this.fiberHub.newInvoice({
        amount: encodeU128Hex(quote.expectedAmountAsset),
        currency: this.currency,
        description,
        expiry: encodeU64Hex(quote.expirySeconds),
        udt_type_script: udtTypeScript ?? undefined,
        hash_algorithm: 'sha256',
        allow_mpp: true,
        allow_trampoline_routing: true,
      });

      try {
        return await createOrder(this.pool, {
          id: orderId,
          merchantId: merchant.id,
          channel: input.channel,
          amountNgnKobo: quote.amountNgnKobo,
          assetSymbol: asset.symbol,
          expectedAssetScript: asset.typeScript,
          expectedAssetScriptMoleculeHex: asset.typeScriptMoleculeHex,
          expectedAmount: quote.expectedAmountAsset,
          paymentHash: inv.invoice.data.payment_hash.toLowerCase(),
          invoiceAddress: inv.invoice_address,
          lightningInvoice: null,
          rail: 'FIBER',
          swapSpreadBps: quote.swapSpreadBps,
          fxRateNgnPerUnit: quote.fxRateNgnPerUnit,
          status: 'PENDING',
          paymentLinkId: input.paymentLinkId ?? null,
          payerUserId: input.payerUserId ?? null,
          externalOrderRef,
          successUrl,
          idempotencyKey,
          expiresAt: quote.expiresAt,
        });
      } catch (err) {
        if (idempotencyKey && isUniqueViolation(err)) {
          const raceWinner = await findOrderByIdempotencyKey(this.pool, merchant.id, idempotencyKey);
          if (raceWinner) {
            if (
              raceWinner.amountNgnKobo !== amountNgnKobo ||
              raceWinner.assetSymbol !== asset.symbol ||
              raceWinner.rail !== rail
            ) {
              throw new IdempotencyConflictError(idempotencyKey);
            }
            return raceWinner;
          }
        }
        throw err;
      }
    }

    if (!this.swapCoordinator) {
      throw new ValidationError('LightningSwapCoordinator is required for LIGHTNING rail orders');
    }

    // Persist parent orders row before invoking swapCoordinator so swap_orders FK (order_id -> orders.id) holds.
    try {
      await createOrder(this.pool, {
        id: orderId,
        merchantId: merchant.id,
        channel: input.channel,
        amountNgnKobo: quote.amountNgnKobo,
        assetSymbol: asset.symbol,
        expectedAssetScript: asset.typeScript,
        expectedAssetScriptMoleculeHex: asset.typeScriptMoleculeHex,
        expectedAmount: quote.expectedAmountAsset,
        paymentHash: null,
        invoiceAddress: null,
        lightningInvoice: null,
        rail: 'LIGHTNING',
        swapSpreadBps: quote.swapSpreadBps,
        fxRateNgnPerUnit: quote.fxRateNgnPerUnit,
        status: 'PENDING',
        paymentLinkId: input.paymentLinkId ?? null,
        payerUserId: input.payerUserId ?? null,
        externalOrderRef,
        successUrl,
        idempotencyKey,
        expiresAt: quote.expiresAt,
      });
    } catch (err) {
      if (idempotencyKey && isUniqueViolation(err)) {
        const raceWinner = await findOrderByIdempotencyKey(this.pool, merchant.id, idempotencyKey);
        if (raceWinner) {
          if (
            raceWinner.amountNgnKobo !== amountNgnKobo ||
            raceWinner.assetSymbol !== asset.symbol ||
            raceWinner.rail !== rail
          ) {
            throw new IdempotencyConflictError(idempotencyKey);
          }
          return raceWinner;
        }
      }
      throw err;
    }

    try {
      const swap = await this.swapCoordinator.createLightningSwapOrder({
        orderId,
        amountNgnKobo: quote.amountNgnKobo,
        assetSymbol: asset.symbol,
        expectedAmountAsset: quote.expectedAmountAsset,
        amountSats: quote.amountSats,
        feeSats: quote.feeSats,
        spreadBps: quote.swapSpreadBps,
        expirySeconds: quote.expirySeconds,
        description,
        udtTypeScript,
      });

      const updated = await updateOrderStatus(this.pool, orderId, {
        status: 'PENDING',
        paymentHash: swap.paymentHash.toLowerCase(),
        invoiceAddress: swap.fiberInvoiceAddress,
        lightningInvoice: swap.lightningInvoice,
      });
      return updated!;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await updateOrderStatus(this.pool, orderId, {
        status: 'CANCELLED',
        anomalyReason: `LIGHTNING_SWAP_CREATE_FAILED: ${msg}`,
      }).catch(() => {
        // Preserve original error.
      });
      throw err;
    }
  }

  async getOrder(orderId: string): Promise<OrderRecord | null> {
    return getOrderById(this.pool, orderId);
  }

  async listMerchantOrders(
    merchantId: string,
    options?: { status?: OrderStatus; limit?: number; offset?: number },
  ): Promise<OrderRecord[]> {
    return listOrdersByMerchant(this.pool, merchantId, options);
  }

  async listPayerOrders(
    payerUserId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<OrderRecord[]> {
    return listOrdersByPayerUser(this.pool, payerUserId, options);
  }

  async cancelOrder(orderId: string): Promise<OrderRecord> {
    return withTransaction(this.pool, async (tx) => {
      const locked = await findOrderForUpdate(tx, orderId);
      if (!locked) {
        throw new OrderNotFoundError(orderId);
      }
      if (locked.status !== 'PENDING') {
        throw new OrderStateError(`Cannot cancel order ${orderId} in status ${locked.status}`);
      }

      if (locked.rail === 'LIGHTNING' && this.swapCoordinator?.cancelSwap) {
        await this.swapCoordinator.cancelSwap(locked.id);
      } else if (locked.paymentHash) {
        const current = await this.fiberHub.getInvoice(locked.paymentHash as HexString);
        if (current.status === 'Paid' || current.status === 'Received') {
          throw new OrderStateError(
            `Cannot cancel order ${orderId}: Fiber invoice is already ${current.status}`,
          );
        }
        if (current.status === 'Open') {
          await this.fiberHub.cancelInvoice(locked.paymentHash as HexString);
        }
      }

      const updated = await updateOrderStatus(tx, locked.id, { status: 'CANCELLED' });
      await insertVerificationEvent(tx, {
        orderId: locked.id,
        paymentHash: locked.paymentHash,
        observedStatus: 'Cancelled',
        verdict: 'CANCELLED',
        reason: 'Cancelled by OrderService.cancelOrder',
        rawInvoice: null,
      });
      return updated!;
    });
  }
}

// ============================================================================
// LedgerService
// ============================================================================

export interface LedgerServiceConfig {
  pool: Pool;
}

export class LedgerService {
  private readonly pool: Pool;

  constructor(config: LedgerServiceConfig) {
    this.pool = config.pool;
  }

  async getMerchantLedger(
    merchantId: string,
    options?: { assetSymbol?: string; type?: LedgerEntryType; limit?: number; offset?: number },
  ): Promise<LedgerEntryRecord[]> {
    const merchant = await getMerchantById(this.pool, merchantId);
    if (!merchant) {
      throw new MerchantNotFoundError(merchantId);
    }
    return listLedgerByMerchant(this.pool, merchantId, options);
  }

  async getMerchantBalances(
    merchantId: string,
    options?: { assetSymbol?: string },
  ): Promise<MerchantBalance[]> {
    const merchant = await getMerchantById(this.pool, merchantId);
    if (!merchant) {
      throw new MerchantNotFoundError(merchantId);
    }
    return getMerchantBalances(this.pool, merchantId, options);
  }

  async getMerchantAssetBalance(
    merchantId: string,
    assetSymbol: string,
  ): Promise<MerchantBalance> {
    const merchant = await getMerchantById(this.pool, merchantId);
    if (!merchant) {
      throw new MerchantNotFoundError(merchantId);
    }
    return getMerchantAssetBalance(this.pool, merchantId, assetSymbol.trim().toUpperCase());
  }
}

// ============================================================================
// WithdrawalService
// ============================================================================

export interface WithdrawalServiceConfig {
  pool: Pool;
  ckbPayoutClient: CkbL1PayoutClient;
  offRampGateway?: OffRampGateway;
  rates?: FxRatesConfig;
}

export interface RequestWithdrawalInput {
  merchantId: string;
  destinationType: WithdrawalDestinationType;
  assetSymbol: string;
  amountAsset: bigint | string;
  bankCode?: string | null;
  bankAccountNumber?: string | null;
  bankAccountName?: string | null;
  walletAddress?: string | null;
}

export class WithdrawalService {
  private readonly pool: Pool;
  private readonly ckbPayoutClient: CkbL1PayoutClient;
  private readonly offRampGateway?: OffRampGateway;
  private readonly rates?: FxRatesConfig;

  constructor(config: WithdrawalServiceConfig) {
    this.pool = config.pool;
    this.ckbPayoutClient = config.ckbPayoutClient;
    this.offRampGateway = config.offRampGateway;
    this.rates = config.rates;
  }

  async getWithdrawal(withdrawalId: string): Promise<WithdrawalRecord | null> {
    return getWithdrawalById(this.pool, withdrawalId);
  }

  async listMerchantWithdrawals(
    merchantId: string,
    options?: { status?: WithdrawalStatus; limit?: number; offset?: number },
  ): Promise<WithdrawalRecord[]> {
    return listWithdrawalsByMerchant(this.pool, merchantId, options);
  }

  async requestWithdrawal(input: RequestWithdrawalInput): Promise<WithdrawalRecord> {
    const amountAssetStr = parsePositiveUint128String(input.amountAsset, 'amountAsset');
    const amountAsset = BigInt(amountAssetStr);
    const symbol = input.assetSymbol.trim().toUpperCase();

    const asset = await getAssetBySymbol(this.pool, symbol);
    if (!asset || !asset.enabled) {
      throw new UnsupportedAssetError(input.assetSymbol);
    }

    if (input.destinationType === 'WALLET') {
      syncAssetToPayoutClient(this.ckbPayoutClient, asset);
    } else if (input.destinationType === 'BANK' && !this.offRampGateway) {
      throw new ValidationError('OffRampGateway is required for BANK withdrawals');
    }

    const { withdrawal, merchantSnapshot, nairaQuote, targetWalletAddress, resolvedBank } =
      await withTransaction(this.pool, async (tx) => {
        const merchant = await findMerchantForUpdate(tx, input.merchantId);
        if (!merchant) {
          throw new MerchantNotFoundError(input.merchantId);
        }

        const rawWalletAddress =
          input.walletAddress?.trim() || merchant.walletAddress?.trim() || null;
        if (!rawWalletAddress) {
          throw new ValidationError(
            'Connect a CKB wallet address before requesting a withdrawal',
          );
        }
        const walletCheck = await this.ckbPayoutClient.validateAddress(rawWalletAddress);
        if (!walletCheck.valid) {
          throw new ValidationError(`Invalid CKB wallet address: ${walletCheck.error}`);
        }
        const connectedWallet = walletCheck.address;

        let verifiedBank: BankAccountVerificationResult | null = null;

        if (input.destinationType === 'WALLET') {
          // Pre-validate address & minimum cell occupied capacity before debiting ledger.
          await this.ckbPayoutClient.buildUnsignedPayoutTx({
            toAddress: connectedWallet,
            assetSymbol: asset.symbol,
            amount: amountAsset,
            cellDeps: (asset.cellDeps ?? undefined) as UdtDep[] | undefined,
          });
        } else {
          const bankCode = input.bankCode?.trim() || merchant.bankCode?.trim() || null;
          const bankAccountNumber =
            input.bankAccountNumber?.trim() || merchant.bankAccountNumber?.trim() || null;
          const bankAccountName =
            input.bankAccountName?.trim() ||
            merchant.bankAccountName?.trim() ||
            merchant.businessName;

          if (!bankCode || !bankAccountNumber) {
            throw new ValidationError(
              'Select a bank and enter a 10-digit account number to withdraw to bank',
            );
          }

          verifiedBank = await this.offRampGateway!.verifyBankAccount({
            bankCode,
            accountNumber: bankAccountNumber,
            accountName: bankAccountName,
          });
          if (!verifiedBank.verified) {
            throw new ValidationError(verifiedBank.reason ?? 'Invalid bank account details');
          }
        }

        const balance = await getMerchantAssetBalance(tx, merchant.id, asset.symbol);
        const available = BigInt(balance.availableBalance);
        if (available < amountAsset) {
          throw new InsufficientBalanceError(merchant.id, asset.symbol, available, amountAsset);
        }

        let amountNgnKobo: bigint | null = null;
        let stampDutyNgnKobo = 0n;
        let vatNgnKobo = 0n;
        let netAmountNgnKobo: bigint | null = null;
        let destinationRef: Record<string, unknown> | null = null;
        let initialExecutionMode: ExecutionMode = 'DRY_RUN';

        if (input.destinationType === 'BANK' && verifiedBank) {
          const rates = this.rates ?? loadFxRatesConfig();
          const grossKobo = convertAssetToNgnKobo(
            asset.symbol,
            amountAsset,
            rates,
            asset.decimals,
          );
          if (grossKobo <= 0n) {
            throw new RangeError('Withdrawal amount is too small to quote at least 1 kobo');
          }
          const quote = await this.offRampGateway!.quoteNairaPayout({
            amountNgnKobo: grossKobo,
            assetSymbol: asset.symbol,
            amountAsset,
          });
          if (quote.vatNgnKobo !== 0n) {
            throw new ValidationError(
              'OffRampGateway returned non-zero VAT violating NRS Circular 2026/21',
            );
          }
          amountNgnKobo = quote.grossAmountNgnKobo;
          stampDutyNgnKobo = quote.stampDutyNgnKobo;
          vatNgnKobo = quote.vatNgnKobo;
          netAmountNgnKobo = quote.netAmountNgnKobo;
          initialExecutionMode = this.offRampGateway!.executionMode;
          destinationRef = {
            bankCode: verifiedBank.bankCode,
            bankName: verifiedBank.bankName ?? null,
            bankAccountNumber: verifiedBank.accountNumber,
            bankAccountName: verifiedBank.accountName,
            walletAddress: connectedWallet,
            provider: this.offRampGateway!.providerName,
          };
        } else {
          destinationRef = {
            walletAddress: connectedWallet,
            network: this.ckbPayoutClient.network,
          };
        }

        const created = await createWithdrawal(tx, {
          merchantId: merchant.id,
          destinationType: input.destinationType,
          assetSymbol: asset.symbol,
          amountAsset,
          amountNgnKobo,
          stampDutyNgnKobo,
          vatNgnKobo,
          netAmountNgnKobo,
          destinationRef,
          executionMode: initialExecutionMode,
          status: 'PROCESSING',
        });

        await insertWithdrawalDebit(tx, {
          merchantId: merchant.id,
          withdrawalId: created.id,
          assetSymbol: asset.symbol,
          assetScript: asset.typeScript,
          amount: amountAsset,
          swapFee: 0n,
        });

        return {
          withdrawal: created,
          merchantSnapshot: merchant,
          nairaQuote: amountNgnKobo,
          targetWalletAddress: connectedWallet,
          resolvedBank: verifiedBank,
        };
      });

    if (input.destinationType === 'WALLET') {
      try {
        const payoutRes = await this.ckbPayoutClient.executePayout({
          toAddress: targetWalletAddress,
          assetSymbol: asset.symbol,
          amount: amountAsset,
          cellDeps: (asset.cellDeps ?? undefined) as UdtDep[] | undefined,
        });

        if (payoutRes.mode === 'LIVE' && payoutRes.txHash) {
          const completed = await updateWithdrawalStatus(this.pool, withdrawal.id, {
            status: 'COMPLETED',
            executionMode: 'LIVE',
            l1TxHash: payoutRes.txHash,
            failureReason: null,
            completedAt: new Date(),
          });
          return completed!;
        }

        const dryRunMarked = await updateWithdrawalStatus(this.pool, withdrawal.id, {
          status: 'FAILED',
          executionMode: 'DRY_RUN',
          l1TxHash: null,
          failureReason:
            payoutRes.reason ?? 'CKB L1 payout returned DRY_RUN (transaction not broadcast)',
        });
        return dryRunMarked!;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        await updateWithdrawalStatus(this.pool, withdrawal.id, {
          status: 'FAILED',
          executionMode: 'DRY_RUN',
          l1TxHash: null,
          failureReason: reason,
        }).catch(() => {
          // Preserve original error.
        });
        throw err;
      }
    }

    try {
      const bankRes = await this.offRampGateway!.initiatePayout({
        withdrawalId: withdrawal.id,
        merchantId: merchantSnapshot.id,
        bankCode: resolvedBank!.bankCode,
        accountNumber: resolvedBank!.accountNumber,
        accountName: resolvedBank!.accountName,
        amountNgnKobo: nairaQuote!,
        assetSymbol: asset.symbol,
        amountAsset,
        narration: `FiberPay withdrawal ${withdrawal.id}`,
      });

      if (bankRes.vatNgnKobo !== 0n) {
        throw new ValidationError(
          'OffRampGateway returned non-zero VAT violating NRS Circular 2026/21',
        );
      }

      const updated = await updateWithdrawalStatus(this.pool, withdrawal.id, {
        status: bankRes.status,
        providerRef: bankRes.providerRef,
        executionMode: bankRes.executionMode,
        failureReason: bankRes.failureReason ?? null,
        completedAt: bankRes.status === 'COMPLETED' ? new Date() : null,
      });
      return updated!;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await updateWithdrawalStatus(this.pool, withdrawal.id, {
        status: 'FAILED',
        executionMode: this.offRampGateway!.executionMode,
        failureReason: reason,
      }).catch(() => {
        // Preserve original error.
      });
      throw err;
    }
  }
}

// ============================================================================
// PaymentLinkService
// ============================================================================

export interface PaymentLinkServiceConfig {
  pool: Pool;
  orderService: OrderService;
}

export interface CreatePaymentLinkServiceInput {
  merchantId: string;
  title: string;
  description?: string | null;
  amountNgnKobo?: bigint | string | null;
  assetSymbol?: string;
  defaultRail?: OrderRail;
  slug?: string;
  successUrl?: string | null;
}

export interface UpdatePaymentLinkServiceInput {
  title?: string;
  description?: string | null;
  amountNgnKobo?: bigint | string | null;
  assetSymbol?: string;
  defaultRail?: OrderRail;
  active?: boolean;
  successUrl?: string | null;
}

export interface CreateOrderFromLinkInput {
  amountNgnKobo?: bigint | string | null;
  rail?: OrderRail;
  payerUserId?: string | null;
  idempotencyKey?: string | null;
}

function buildSlugFromTitle(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  const prefix = base && /^[a-z0-9]/.test(base) ? base : 'pay';
  return `${prefix}-${randomBytes(3).toString('hex')}`;
}

export class PaymentLinkService {
  private readonly pool: Pool;
  private readonly orderService: OrderService;

  constructor(config: PaymentLinkServiceConfig) {
    this.pool = config.pool;
    this.orderService = config.orderService;
  }

  async createPaymentLink(input: CreatePaymentLinkServiceInput): Promise<PaymentLinkRecord> {
    const merchant = await getMerchantById(this.pool, input.merchantId);
    if (!merchant) {
      throw new MerchantNotFoundError(input.merchantId);
    }

    const symbol = (input.assetSymbol ?? 'RUSD').trim().toUpperCase();
    const asset = await getAssetBySymbol(this.pool, symbol);
    if (!asset || !asset.enabled) {
      throw new UnsupportedAssetError(input.assetSymbol ?? symbol);
    }

    const title = input.title.trim();
    if (!title) {
      throw new ValidationError('Payment link title is required');
    }

    const rawSlug = input.slug?.trim().toLowerCase() || buildSlugFromTitle(title);
    const parsedSlug = slugSchema.safeParse(rawSlug);
    if (!parsedSlug.success) {
      throw new ValidationError(
        'Payment link slug must be 3-64 lowercase alphanumeric or hyphen characters',
      );
    }

    const amountNgnKobo =
      input.amountNgnKobo !== undefined && input.amountNgnKobo !== null
        ? parsePositiveInt64(input.amountNgnKobo, 'amountNgnKobo')
        : null;

    return createPaymentLink(this.pool, {
      merchantId: merchant.id,
      slug: parsedSlug.data,
      title,
      description: input.description?.trim() || null,
      amountNgnKobo,
      assetSymbol: asset.symbol,
      defaultRail: input.defaultRail ?? 'FIBER',
      active: true,
      successUrl: input.successUrl?.trim() || null,
    });
  }

  async getPaymentLinkBySlug(slug: string): Promise<PaymentLinkRecord | null> {
    const parsed = slugSchema.safeParse(slug.trim().toLowerCase());
    if (!parsed.success) {
      return null;
    }
    return getPaymentLinkBySlug(this.pool, parsed.data);
  }

  async listMerchantPaymentLinks(
    merchantId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<PaymentLinkRecord[]> {
    const merchant = await getMerchantById(this.pool, merchantId);
    if (!merchant) {
      throw new MerchantNotFoundError(merchantId);
    }
    return listPaymentLinksByMerchant(this.pool, merchant.id, options);
  }

  async updatePaymentLink(
    slug: string,
    patch: UpdatePaymentLinkServiceInput,
  ): Promise<PaymentLinkRecord> {
    const existing = await this.getPaymentLinkBySlug(slug);
    if (!existing) {
      throw new PaymentLinkNotFoundError(slug);
    }

    let nextAssetSymbol: string | undefined;
    if (patch.assetSymbol !== undefined) {
      const symbol = patch.assetSymbol.trim().toUpperCase();
      const asset = await getAssetBySymbol(this.pool, symbol);
      if (!asset || !asset.enabled) {
        throw new UnsupportedAssetError(patch.assetSymbol);
      }
      nextAssetSymbol = asset.symbol;
    }

    const updated = await updatePaymentLink(this.pool, existing.slug, {
      title: patch.title,
      description: patch.description,
      amountNgnKobo: patch.amountNgnKobo,
      assetSymbol: nextAssetSymbol,
      defaultRail: patch.defaultRail,
      active: patch.active,
      successUrl: patch.successUrl,
    });
    return updated!;
  }

  async createOrderFromPaymentLink(
    slug: string,
    input: CreateOrderFromLinkInput = {},
  ): Promise<OrderRecord> {
    const link = await this.getPaymentLinkBySlug(slug);
    if (!link) {
      throw new PaymentLinkNotFoundError(slug);
    }
    if (!link.active) {
      throw new OrderStateError(`Payment link '${link.slug}' is inactive`);
    }

    let finalAmountKobo: bigint;
    if (link.amountNgnKobo !== null) {
      if (input.amountNgnKobo !== undefined && input.amountNgnKobo !== null) {
        const provided = parsePositiveInt64(input.amountNgnKobo, 'amountNgnKobo');
        if (provided !== link.amountNgnKobo) {
          throw new ValidationError('Fixed payment link amount cannot be overridden');
        }
      }
      finalAmountKobo = link.amountNgnKobo;
    } else {
      if (input.amountNgnKobo === undefined || input.amountNgnKobo === null) {
        throw new ValidationError('Enter a Naira amount for this payment link');
      }
      finalAmountKobo = parsePositiveInt64(input.amountNgnKobo, 'amountNgnKobo');
    }

    return this.orderService.createOrder({
      merchantId: link.merchantId,
      channel: 'LINK',
      amountNgnKobo: finalAmountKobo,
      assetSymbol: link.assetSymbol,
      rail: input.rail ?? link.defaultRail,
      paymentLinkId: link.id,
      payerUserId: input.payerUserId ?? null,
      successUrl: link.successUrl,
      idempotencyKey: input.idempotencyKey ?? null,
    });
  }
}
