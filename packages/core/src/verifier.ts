import {
  findOrderForUpdate,
  getOrderById,
  insertCreditOnce,
  insertVerificationEvent,
  isUniqueViolation,
  updateOrderStatus,
  withTransaction,
  type LedgerEntryRecord,
  type OrderRecord,
  type Pool,
  type VerificationVerdict,
} from '@fiberpay/db';
import {
  decodeU128Hex,
  extractInvoiceAttrs,
  normalizePubkey,
  type FiberRpcClient,
  type GetInvoiceResult,
  type HexString,
  type Pubkey,
} from '@fiberpay/fiber-client';
import { computeSwapFeeAsset } from './fx-quote.js';

export class OrderNotFoundError extends Error {
  readonly orderId: string;

  constructor(orderId: string) {
    super(`Order not found: ${orderId}`);
    this.name = 'OrderNotFoundError';
    this.orderId = orderId;
  }
}

export interface StrictOrderVerifierConfig {
  pool: Pool;
  fiberClient: FiberRpcClient;
  expectedHubPubkey?: string;
}

export interface VerifyOrderOptions {
  now?: Date;
}

export interface VerifyOrderResult {
  verdict: VerificationVerdict;
  credited: boolean;
  order: OrderRecord;
  ledgerEntry?: LedgerEntryRecord;
  anomalyReason?: string;
  observedStatus?: string;
}

function verdictForTerminalOrder(order: OrderRecord, observedStatus?: string): VerifyOrderResult {
  switch (order.status) {
    case 'PAID':
      return {
        verdict: 'ALREADY_CREDITED',
        credited: false,
        order,
        observedStatus,
      };
    case 'UNDER_REVIEW':
      return {
        verdict: 'ANOMALY',
        credited: false,
        order,
        anomalyReason: order.anomalyReason ?? 'Order already flagged UNDER_REVIEW',
        observedStatus,
      };
    case 'EXPIRED':
      return {
        verdict: 'EXPIRED',
        credited: false,
        order,
        observedStatus,
      };
    case 'CANCELLED':
      return {
        verdict: 'CANCELLED',
        credited: false,
        order,
        observedStatus,
      };
    default:
      return {
        verdict: 'PENDING',
        credited: false,
        order,
        observedStatus,
      };
  }
}

export class StrictOrderVerifier {
  private readonly pool: Pool;
  private readonly fiberClient: FiberRpcClient;
  private cachedHubPubkey: Pubkey | null;
  private hubPubkeyPromise: Promise<Pubkey> | null = null;

  constructor(config: StrictOrderVerifierConfig) {
    this.pool = config.pool;
    this.fiberClient = config.fiberClient;
    this.cachedHubPubkey = config.expectedHubPubkey
      ? normalizePubkey(config.expectedHubPubkey)
      : null;
  }

  async getExpectedHubPubkey(): Promise<Pubkey> {
    if (this.cachedHubPubkey) {
      return this.cachedHubPubkey;
    }
    if (!this.hubPubkeyPromise) {
      this.hubPubkeyPromise = this.fiberClient
        .nodeInfo()
        .then((info) => {
          const normalized = normalizePubkey(info.pubkey);
          this.cachedHubPubkey = normalized;
          return normalized;
        })
        .finally(() => {
          this.hubPubkeyPromise = null;
        });
    }
    return this.hubPubkeyPromise;
  }

  private evaluatePaidInvoice(
    order: OrderRecord,
    res: GetInvoiceResult,
    expectedHubPubkey: Pubkey,
    now: Date,
  ): string[] {
    const failures: string[] = [];
    const expectedPaymentHash = order.paymentHash?.toLowerCase() ?? '';

    let attrs: ReturnType<typeof extractInvoiceAttrs>;
    try {
      attrs = extractInvoiceAttrs(res.invoice);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return [`MALFORMED_INVOICE_ATTRS: ${msg}`];
    }

    // (a) Merchant/Payee & Order Binding
    if (res.invoice.data.payment_hash.toLowerCase() !== expectedPaymentHash) {
      failures.push(
        `PAYMENT_HASH_MISMATCH: expected ${expectedPaymentHash}, got ${res.invoice.data.payment_hash.toLowerCase()}`,
      );
    }
    if (res.invoice_address !== order.invoiceAddress) {
      failures.push('INVOICE_ADDRESS_MISMATCH: invoice_address does not match order binding');
    }
    if (!attrs.payeePublicKey || attrs.payeePublicKey.toLowerCase() !== expectedHubPubkey) {
      failures.push(
        `PAYEE_PUBKEY_MISMATCH: expected ${expectedHubPubkey}, got ${attrs.payeePublicKey ?? 'null'}`,
      );
    }
    const requiredOrderTag = `order:${order.id}`;
    if (!attrs.description || !attrs.description.includes(requiredOrderTag)) {
      failures.push(
        `ORDER_BINDING_MISMATCH: description missing ${requiredOrderTag} (got ${JSON.stringify(attrs.description)})`,
      );
    }

    // (b) Exact Asset Script
    const actualUdtHex = attrs.udtScriptHex ? attrs.udtScriptHex.toLowerCase() : null;
    if (order.expectedAssetScriptMoleculeHex !== null) {
      const expectedUdtHex = order.expectedAssetScriptMoleculeHex.toLowerCase();
      if (actualUdtHex !== expectedUdtHex) {
        failures.push(
          `ASSET_SCRIPT_MISMATCH: expected ${expectedUdtHex}, got ${actualUdtHex ?? 'null (native CKB)'}`,
        );
      }
    } else if (actualUdtHex !== null) {
      failures.push(
        `ASSET_SCRIPT_MISMATCH: expected native CKB (null), got UDT script ${actualUdtHex}`,
      );
    }

    // (c) Exact Amount (uint128 base units)
    let actualAmount: bigint;
    try {
      actualAmount = decodeU128Hex(res.invoice.amount ?? '0x0');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failures.push(`AMOUNT_DECODE_ERROR: ${msg}`);
      actualAmount = -1n;
    }
    const expectedAmount = BigInt(order.expectedAmount);
    if (actualAmount >= 0n && actualAmount !== expectedAmount) {
      failures.push(`AMOUNT_MISMATCH: expected ${expectedAmount.toString(10)}, got ${actualAmount.toString(10)}`);
    }

    // (d) Valid Expiry Window
    if (now.getTime() > order.expiresAt.getTime()) {
      failures.push(
        `ORDER_EXPIRY_EXCEEDED: checkedAt=${now.toISOString()} > expiresAt=${order.expiresAt.toISOString()}`,
      );
    }
    if (attrs.expiresAtMs !== null && BigInt(now.getTime()) > attrs.expiresAtMs) {
      failures.push(
        `INVOICE_EXPIRY_EXCEEDED: checkedAtMs=${now.getTime()} > invoiceExpiresAtMs=${attrs.expiresAtMs.toString(10)}`,
      );
    }

    return failures;
  }

  private async markUnderReview(
    orderId: string,
    paymentHash: string | null,
    observedStatus: string | null,
    anomalyReason: string,
    rawInvoice: Record<string, unknown> | null,
  ): Promise<VerifyOrderResult> {
    return withTransaction(this.pool, async (tx) => {
      const locked = await findOrderForUpdate(tx, orderId);
      if (!locked) {
        throw new OrderNotFoundError(orderId);
      }
      if (locked.status !== 'PENDING') {
        return verdictForTerminalOrder(locked, observedStatus ?? undefined);
      }
      const updated = await updateOrderStatus(tx, locked.id, {
        status: 'UNDER_REVIEW',
        anomalyReason,
      });
      await insertVerificationEvent(tx, {
        orderId: locked.id,
        paymentHash,
        observedStatus,
        verdict: 'ANOMALY',
        reason: anomalyReason,
        rawInvoice,
      });
      return {
        verdict: 'ANOMALY',
        credited: false,
        anomalyReason,
        order: updated!,
        observedStatus: observedStatus ?? undefined,
      };
    });
  }

  private async transitionPendingStatus(
    orderId: string,
    targetStatus: 'EXPIRED' | 'CANCELLED',
    verdict: 'EXPIRED' | 'CANCELLED',
    observedStatus: string,
    reason: string,
    rawInvoice: Record<string, unknown>,
  ): Promise<VerifyOrderResult> {
    return withTransaction(this.pool, async (tx) => {
      const locked = await findOrderForUpdate(tx, orderId);
      if (!locked) {
        throw new OrderNotFoundError(orderId);
      }
      if (locked.status !== 'PENDING') {
        return verdictForTerminalOrder(locked, observedStatus);
      }
      const updated = await updateOrderStatus(tx, locked.id, {
        status: targetStatus,
      });
      await insertVerificationEvent(tx, {
        orderId: locked.id,
        paymentHash: locked.paymentHash,
        observedStatus,
        verdict,
        reason,
        rawInvoice,
      });
      return {
        verdict,
        credited: false,
        order: updated!,
        observedStatus,
      };
    });
  }

  async verifyOrder(orderId: string, opts?: VerifyOrderOptions): Promise<VerifyOrderResult> {
    const now = opts?.now ?? new Date();
    if (Number.isNaN(now.getTime())) {
      throw new RangeError('opts.now must be a valid Date');
    }

    const order = await getOrderById(this.pool, orderId);
    if (!order) {
      throw new OrderNotFoundError(orderId);
    }

    if (order.status !== 'PENDING') {
      return verdictForTerminalOrder(order);
    }

    if (!order.paymentHash || !order.invoiceAddress) {
      return this.markUnderReview(
        order.id,
        order.paymentHash,
        null,
        'ORDER_MISSING_INVOICE_BINDING: missing payment_hash or invoice_address',
        null,
      );
    }

    let res: GetInvoiceResult;
    try {
      res = await this.fiberClient.getInvoice(order.paymentHash as HexString);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await insertVerificationEvent(this.pool, {
        orderId: order.id,
        paymentHash: order.paymentHash,
        observedStatus: null,
        verdict: 'ERROR',
        reason: message,
        rawInvoice: null,
      }).catch(() => {
        // Preserve original RPC error if event insert also fails.
      });
      throw err;
    }

    const rawInvoice = res as unknown as Record<string, unknown>;

    if (res.status === 'Open' || res.status === 'Received') {
      if (now.getTime() > order.expiresAt.getTime()) {
        return this.transitionPendingStatus(
          order.id,
          'EXPIRED',
          'EXPIRED',
          res.status,
          `Order expired at ${order.expiresAt.toISOString()} while invoice remained ${res.status}`,
          rawInvoice,
        );
      }

      await insertVerificationEvent(this.pool, {
        orderId: order.id,
        paymentHash: order.paymentHash,
        observedStatus: res.status,
        verdict: 'PENDING',
        reason: `Invoice status is ${res.status}`,
        rawInvoice,
      });

      return {
        verdict: 'PENDING',
        credited: false,
        order,
        observedStatus: res.status,
      };
    }

    if (res.status === 'Cancelled') {
      return this.transitionPendingStatus(
        order.id,
        'CANCELLED',
        'CANCELLED',
        res.status,
        'Fiber invoice status is Cancelled',
        rawInvoice,
      );
    }

    if (res.status === 'Expired') {
      return this.transitionPendingStatus(
        order.id,
        'EXPIRED',
        'EXPIRED',
        res.status,
        'Fiber invoice status is Expired',
        rawInvoice,
      );
    }

    if (res.status !== 'Paid') {
      return this.markUnderReview(
        order.id,
        order.paymentHash,
        res.status,
        `UNEXPECTED_INVOICE_STATUS: ${String(res.status)}`,
        rawInvoice,
      );
    }

    const expectedHubPubkey = await this.getExpectedHubPubkey();
    const failures = this.evaluatePaidInvoice(order, res, expectedHubPubkey, now);

    return withTransaction(this.pool, async (tx) => {
      const locked = await findOrderForUpdate(tx, order.id);
      if (!locked) {
        throw new OrderNotFoundError(order.id);
      }

      if (locked.status === 'PAID') {
        await insertVerificationEvent(tx, {
          orderId: locked.id,
          paymentHash: locked.paymentHash,
          observedStatus: res.status,
          verdict: 'ALREADY_CREDITED',
          reason: 'Order already PAID before lock acquisition',
          rawInvoice,
        });
        return {
          verdict: 'ALREADY_CREDITED',
          credited: false,
          order: locked,
          observedStatus: res.status,
        };
      }

      if (locked.status !== 'PENDING') {
        return verdictForTerminalOrder(locked, res.status);
      }

      if (failures.length > 0) {
        const anomalyReason = failures.join('; ');
        const updated = await updateOrderStatus(tx, locked.id, {
          status: 'UNDER_REVIEW',
          anomalyReason,
        });
        await insertVerificationEvent(tx, {
          orderId: locked.id,
          paymentHash: locked.paymentHash,
          observedStatus: res.status,
          verdict: 'ANOMALY',
          reason: anomalyReason,
          rawInvoice,
        });
        return {
          verdict: 'ANOMALY',
          credited: false,
          anomalyReason,
          order: updated!,
          observedStatus: res.status,
        };
      }

      const swapFee = computeSwapFeeAsset(
        BigInt(locked.expectedAmount),
        locked.rail,
        locked.swapSpreadBps,
      );

      await tx.query('SAVEPOINT sp_credit_once');
      try {
        const ledgerEntry = await insertCreditOnce(tx, {
          merchantId: locked.merchantId,
          orderId: locked.id,
          paymentHash: locked.paymentHash!,
          assetSymbol: locked.assetSymbol,
          assetScript: locked.expectedAssetScript,
          amount: locked.expectedAmount,
          swapFee,
        });
        await tx.query('RELEASE SAVEPOINT sp_credit_once');

        const updated = await updateOrderStatus(tx, locked.id, {
          status: 'PAID',
          settledAt: now,
        });
        await insertVerificationEvent(tx, {
          orderId: locked.id,
          paymentHash: locked.paymentHash,
          observedStatus: res.status,
          verdict: 'CREDITED',
          reason: 'Verified payee, order binding, Molecule asset script, uint128 amount, and expiry',
          rawInvoice,
        });

        return {
          verdict: 'CREDITED',
          credited: true,
          order: updated!,
          ledgerEntry,
          observedStatus: res.status,
        };
      } catch (err) {
        if (isUniqueViolation(err)) {
          await tx.query('ROLLBACK TO SAVEPOINT sp_credit_once');
          const latest = (await getOrderById(tx, locked.id)) ?? locked;
          await insertVerificationEvent(tx, {
            orderId: locked.id,
            paymentHash: locked.paymentHash,
            observedStatus: res.status,
            verdict: 'ALREADY_CREDITED',
            reason: 'Unique constraint 23505 prevented duplicate credit',
            rawInvoice,
          });
          return {
            verdict: 'ALREADY_CREDITED',
            credited: false,
            order: latest,
            observedStatus: res.status,
          };
        }
        throw err;
      }
    });
  }
}
