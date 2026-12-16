import { z } from 'zod';
import {
  parseNonNegativeInt64,
  parsePositiveInt64,
  parsePositiveUint128String,
  parseUint128String,
  type QueryExecutor,
} from './client.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX32_RE = /^0x[0-9a-f]{64}$/;
const HEX_BYTES_RE = /^0x[0-9a-f]+$/;
const POSITIVE_DECIMAL_8DP_RE = /^\d+(?:\.\d{1,8})?$/;

const uuidSchema = z.string().regex(UUID_RE, 'Expected valid UUID');
const hex32Schema = z.string().regex(HEX32_RE, 'Expected 0x-prefixed 32-byte lowercase hex');
const hexBytesSchema = z.string().regex(HEX_BYTES_RE, 'Expected 0x-prefixed lowercase hex');
const nonEmptyTextSchema = z.string().trim().min(1);

export const kybStatusSchema = z.enum(['PENDING', 'VERIFIED', 'REJECTED']);
export const userRoleSchema = z.enum(['CUSTOMER', 'MERCHANT', 'BOTH']);
export const walletTypeSchema = z.enum([
  'CONNECTED_EXTERNAL',
  'EVM_OMNILOCK',
  'CKB_NATIVE',
]);
export const slugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{2,63}$/, 'Expected lowercase slug (3-64 chars: a-z, 0-9, -)');
export const orderChannelSchema = z.enum(['QR', 'LINK']);
export const orderRailSchema = z.enum(['FIBER', 'LIGHTNING']);
export const orderStatusSchema = z.enum([
  'PENDING',
  'PAID',
  'UNDER_REVIEW',
  'EXPIRED',
  'CANCELLED',
]);
export const ledgerEntryTypeSchema = z.enum(['CREDIT', 'WITHDRAWAL']);
export const withdrawalDestinationTypeSchema = z.enum(['BANK', 'WALLET']);
export const executionModeSchema = z.enum(['LIVE', 'SIMULATED', 'DRY_RUN']);
export const withdrawalStatusSchema = z.enum(['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED']);
export const swapModeSchema = z.enum(['FNN_CCH', 'HOLD_INVOICE_LND', 'HOLD_INVOICE_SIMULATED']);
export const swapOrderStatusSchema = z.enum([
  'OPEN',
  'LIGHTNING_ACCEPTED',
  'FIBER_HELD',
  'SETTLED',
  'CANCELLED',
  'EXPIRED',
  'FAILED',
]);
export const verificationVerdictSchema = z.enum([
  'PENDING',
  'CREDITED',
  'ALREADY_CREDITED',
  'ANOMALY',
  'EXPIRED',
  'CANCELLED',
  'ERROR',
]);

export type KybStatus = z.infer<typeof kybStatusSchema>;
export type UserRole = z.infer<typeof userRoleSchema>;
export type WalletType = z.infer<typeof walletTypeSchema>;
export type OrderChannel = z.infer<typeof orderChannelSchema>;
export type OrderRail = z.infer<typeof orderRailSchema>;
export type OrderStatus = z.infer<typeof orderStatusSchema>;
export type LedgerEntryType = z.infer<typeof ledgerEntryTypeSchema>;
export type WithdrawalDestinationType = z.infer<typeof withdrawalDestinationTypeSchema>;
export type ExecutionMode = z.infer<typeof executionModeSchema>;
export type WithdrawalStatus = z.infer<typeof withdrawalStatusSchema>;
export type SwapMode = z.infer<typeof swapModeSchema>;
export type SwapOrderStatus = z.infer<typeof swapOrderStatusSchema>;
export type VerificationVerdict = z.infer<typeof verificationVerdictSchema>;

export type HashType = 'data' | 'type' | 'data1' | 'data2';

export interface CkbScript {
  code_hash: string;
  hash_type: HashType;
  args: string;
}

export const ckbScriptSchema = z.object({
  code_hash: hex32Schema,
  hash_type: z.enum(['data', 'type', 'data1', 'data2']),
  args: z.string().regex(/^0x[0-9a-f]*$/),
});

export interface UserRecord {
  id: string;
  role: UserRole;
  displayName: string | null;
  walletAddress: string | null;
  walletPubkey: string | null;
  encryptedWalletKey: string | null;
  walletType: WalletType | null;
  evmAddress: string | null;
  walletProvider: string | null;
  walletConnected: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface SessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  createdAt: Date;
}

export interface PaymentLinkRecord {
  id: string;
  merchantId: string;
  slug: string;
  title: string;
  description: string | null;
  amountNgnKobo: bigint | null;
  assetSymbol: string;
  defaultRail: OrderRail;
  active: boolean;
  successUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MerchantRecord {
  id: string;
  slug: string | null;
  businessName: string;
  category: string;
  bankCode: string | null;
  bankAccountNumber: string | null;
  bankAccountName: string | null;
  bankDetailsRef: Record<string, unknown> | null;
  walletAddress: string | null;
  kybStatus: KybStatus;
  ownerUserId: string | null;
  storeKeyPrefix: string | null;
  storeKeyHash: string | null;
  successUrl: string | null;
  cancelUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AssetRecord {
  symbol: string;
  name: string;
  decimals: number;
  typeScript: CkbScript | null;
  typeScriptMoleculeHex: string | null;
  cellDeps: unknown[] | null;
  enabled: boolean;
  createdAt: Date;
}

export interface OrderRecord {
  id: string;
  merchantId: string;
  channel: OrderChannel;
  amountNgnKobo: bigint;
  assetSymbol: string;
  expectedAssetScript: CkbScript | null;
  expectedAssetScriptMoleculeHex: string | null;
  expectedAmount: string;
  paymentHash: string | null;
  invoiceAddress: string | null;
  lightningInvoice: string | null;
  rail: OrderRail;
  swapSpreadBps: number;
  fxRateNgnPerUnit: string | null;
  status: OrderStatus;
  anomalyReason: string | null;
  paymentLinkId: string | null;
  payerUserId: string | null;
  externalOrderRef: string | null;
  successUrl: string | null;
  idempotencyKey: string | null;
  expiresAt: Date;
  settledAt: Date | null;
  createdAt: Date;
}

export interface LedgerEntryRecord {
  id: string;
  merchantId: string;
  orderId: string | null;
  withdrawalId: string | null;
  paymentHash: string | null;
  type: LedgerEntryType;
  assetSymbol: string;
  assetScript: CkbScript | null;
  amount: string;
  swapFee: string;
  createdAt: Date;
}

export interface MerchantBalance {
  assetSymbol: string;
  creditedTotal: string;
  withdrawnTotal: string;
  swapFeeTotal: string;
  availableBalance: string;
}

export interface WithdrawalRecord {
  id: string;
  merchantId: string;
  destinationType: WithdrawalDestinationType;
  assetSymbol: string;
  amountAsset: string;
  amountNgnKobo: bigint | null;
  stampDutyNgnKobo: bigint;
  vatNgnKobo: bigint;
  netAmountNgnKobo: bigint | null;
  destinationRef: Record<string, unknown> | null;
  providerRef: string | null;
  l1TxHash: string | null;
  executionMode: ExecutionMode;
  status: WithdrawalStatus;
  failureReason: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

export interface SwapOrderRecord {
  id: string;
  orderId: string;
  mode: SwapMode;
  paymentHash: string;
  encryptedPreimage: string | null;
  lightningInvoice: string | null;
  fiberInvoice: string | null;
  amountSats: bigint;
  feeSats: bigint;
  spreadBps: number;
  status: SwapOrderStatus;
  lndRef: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VerificationEventRecord {
  id: string;
  orderId: string;
  paymentHash: string | null;
  observedStatus: string | null;
  verdict: VerificationVerdict;
  reason: string | null;
  rawInvoice: Record<string, unknown> | null;
  checkedAt: Date;
}

interface UserRow {
  id: string;
  role: UserRole;
  display_name: string | null;
  wallet_address: string | null;
  wallet_pubkey: string | null;
  encrypted_wallet_key: string | null;
  wallet_type: WalletType | null;
  evm_address: string | null;
  wallet_provider: string | null;
  wallet_connected: boolean;
  created_at: Date;
  updated_at: Date;
}

interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: Date;
  created_at: Date;
}

interface PaymentLinkRow {
  id: string;
  merchant_id: string;
  slug: string;
  title: string;
  description: string | null;
  amount_ngn_kobo: string | null;
  asset_symbol: string;
  default_rail: OrderRail;
  active: boolean;
  success_url: string | null;
  created_at: Date;
  updated_at: Date;
}

interface MerchantRow {
  id: string;
  slug: string | null;
  business_name: string;
  category: string;
  bank_code: string | null;
  bank_account_number: string | null;
  bank_account_name: string | null;
  bank_details_ref: Record<string, unknown> | null;
  wallet_address: string | null;
  kyb_status: KybStatus;
  owner_user_id: string | null;
  store_key_prefix: string | null;
  store_key_hash: string | null;
  success_url: string | null;
  cancel_url: string | null;
  created_at: Date;
  updated_at: Date;
}

interface AssetRow {
  symbol: string;
  name: string;
  decimals: number;
  type_script: CkbScript | null;
  type_script_molecule_hex: string | null;
  cell_deps: unknown[] | null;
  enabled: boolean;
  created_at: Date;
}

interface OrderRow {
  id: string;
  merchant_id: string;
  channel: OrderChannel;
  amount_ngn_kobo: string;
  asset_symbol: string;
  expected_asset_script: CkbScript | null;
  expected_asset_script_molecule_hex: string | null;
  expected_amount: string;
  payment_hash: string | null;
  invoice_address: string | null;
  lightning_invoice: string | null;
  rail: OrderRail;
  swap_spread_bps: number;
  fx_rate_ngn_per_unit: string | null;
  status: OrderStatus;
  anomaly_reason: string | null;
  payment_link_id: string | null;
  payer_user_id: string | null;
  external_order_ref: string | null;
  success_url: string | null;
  idempotency_key: string | null;
  expires_at: Date;
  settled_at: Date | null;
  created_at: Date;
}

interface LedgerEntryRow {
  id: string;
  merchant_id: string;
  order_id: string | null;
  withdrawal_id: string | null;
  payment_hash: string | null;
  type: LedgerEntryType;
  asset_symbol: string;
  asset_script: CkbScript | null;
  amount: string;
  swap_fee: string;
  created_at: Date;
}

interface BalanceRow {
  asset_symbol: string;
  credited_total: string;
  withdrawn_total: string;
  swap_fee_total: string;
  available_balance: string;
}

interface WithdrawalRow {
  id: string;
  merchant_id: string;
  destination_type: WithdrawalDestinationType;
  asset_symbol: string;
  amount_asset: string;
  amount_ngn_kobo: string | null;
  stamp_duty_ngn_kobo: string;
  vat_ngn_kobo: string;
  net_amount_ngn_kobo: string | null;
  destination_ref: Record<string, unknown> | null;
  provider_ref: string | null;
  l1_tx_hash: string | null;
  execution_mode: ExecutionMode;
  status: WithdrawalStatus;
  failure_reason: string | null;
  created_at: Date;
  completed_at: Date | null;
}

interface SwapOrderRow {
  id: string;
  order_id: string;
  mode: SwapMode;
  payment_hash: string;
  encrypted_preimage: string | null;
  lightning_invoice: string | null;
  fiber_invoice: string | null;
  amount_sats: string;
  fee_sats: string;
  spread_bps: number;
  status: SwapOrderStatus;
  lnd_ref: string | null;
  created_at: Date;
  updated_at: Date;
}

interface VerificationEventRow {
  id: string;
  order_id: string;
  payment_hash: string | null;
  observed_status: string | null;
  verdict: VerificationVerdict;
  reason: string | null;
  raw_invoice: Record<string, unknown> | null;
  checked_at: Date;
}

function mapUserRow(row: UserRow): UserRecord {
  return {
    id: row.id,
    role: row.role,
    displayName: row.display_name,
    walletAddress: row.wallet_address,
    walletPubkey: row.wallet_pubkey,
    encryptedWalletKey: row.encrypted_wallet_key,
    walletType: row.wallet_type,
    evmAddress: row.evm_address ?? null,
    walletProvider: row.wallet_provider ?? null,
    walletConnected: row.wallet_connected,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

function mapPaymentLinkRow(row: PaymentLinkRow): PaymentLinkRecord {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    amountNgnKobo: row.amount_ngn_kobo !== null ? BigInt(row.amount_ngn_kobo) : null,
    assetSymbol: row.asset_symbol,
    defaultRail: row.default_rail,
    active: row.active,
    successUrl: row.success_url,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMerchantRow(row: MerchantRow): MerchantRecord {
  return {
    id: row.id,
    slug: row.slug ?? null,
    businessName: row.business_name,
    category: row.category,
    bankCode: row.bank_code,
    bankAccountNumber: row.bank_account_number,
    bankAccountName: row.bank_account_name,
    bankDetailsRef: row.bank_details_ref,
    walletAddress: row.wallet_address,
    kybStatus: row.kyb_status,
    ownerUserId: row.owner_user_id ?? null,
    storeKeyPrefix: row.store_key_prefix ?? null,
    storeKeyHash: row.store_key_hash ?? null,
    successUrl: row.success_url ?? null,
    cancelUrl: row.cancel_url ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAssetRow(row: AssetRow): AssetRecord {
  return {
    symbol: row.symbol,
    name: row.name,
    decimals: row.decimals,
    typeScript: row.type_script,
    typeScriptMoleculeHex: row.type_script_molecule_hex,
    cellDeps: row.cell_deps,
    enabled: row.enabled,
    createdAt: row.created_at,
  };
}

function mapOrderRow(row: OrderRow): OrderRecord {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    channel: row.channel,
    amountNgnKobo: BigInt(row.amount_ngn_kobo),
    assetSymbol: row.asset_symbol,
    expectedAssetScript: row.expected_asset_script,
    expectedAssetScriptMoleculeHex: row.expected_asset_script_molecule_hex,
    expectedAmount: row.expected_amount,
    paymentHash: row.payment_hash,
    invoiceAddress: row.invoice_address,
    lightningInvoice: row.lightning_invoice,
    rail: row.rail,
    swapSpreadBps: row.swap_spread_bps,
    fxRateNgnPerUnit: row.fx_rate_ngn_per_unit,
    status: row.status,
    anomalyReason: row.anomaly_reason,
    paymentLinkId: row.payment_link_id ?? null,
    payerUserId: row.payer_user_id ?? null,
    externalOrderRef: row.external_order_ref ?? null,
    successUrl: row.success_url ?? null,
    idempotencyKey: row.idempotency_key ?? null,
    expiresAt: row.expires_at,
    settledAt: row.settled_at,
    createdAt: row.created_at,
  };
}

function mapLedgerEntryRow(row: LedgerEntryRow): LedgerEntryRecord {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    orderId: row.order_id,
    withdrawalId: row.withdrawal_id,
    paymentHash: row.payment_hash,
    type: row.type,
    assetSymbol: row.asset_symbol,
    assetScript: row.asset_script,
    amount: row.amount,
    swapFee: row.swap_fee,
    createdAt: row.created_at,
  };
}

function mapBalanceRow(row: BalanceRow): MerchantBalance {
  return {
    assetSymbol: row.asset_symbol,
    creditedTotal: row.credited_total,
    withdrawnTotal: row.withdrawn_total,
    swapFeeTotal: row.swap_fee_total,
    availableBalance: row.available_balance,
  };
}

function mapWithdrawalRow(row: WithdrawalRow): WithdrawalRecord {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    destinationType: row.destination_type,
    assetSymbol: row.asset_symbol,
    amountAsset: row.amount_asset,
    amountNgnKobo: row.amount_ngn_kobo !== null ? BigInt(row.amount_ngn_kobo) : null,
    stampDutyNgnKobo: BigInt(row.stamp_duty_ngn_kobo),
    vatNgnKobo: BigInt(row.vat_ngn_kobo),
    netAmountNgnKobo: row.net_amount_ngn_kobo !== null ? BigInt(row.net_amount_ngn_kobo) : null,
    destinationRef: row.destination_ref,
    providerRef: row.provider_ref,
    l1TxHash: row.l1_tx_hash,
    executionMode: row.execution_mode,
    status: row.status,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

function mapSwapOrderRow(row: SwapOrderRow): SwapOrderRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    mode: row.mode,
    paymentHash: row.payment_hash,
    encryptedPreimage: row.encrypted_preimage,
    lightningInvoice: row.lightning_invoice,
    fiberInvoice: row.fiber_invoice,
    amountSats: BigInt(row.amount_sats),
    feeSats: BigInt(row.fee_sats),
    spreadBps: row.spread_bps,
    status: row.status,
    lndRef: row.lnd_ref,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapVerificationEventRow(row: VerificationEventRow): VerificationEventRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    paymentHash: row.payment_hash,
    observedStatus: row.observed_status,
    verdict: row.verdict,
    reason: row.reason,
    rawInvoice: row.raw_invoice,
    checkedAt: row.checked_at,
  };
}

function validatePositiveDecimal8Dp(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!POSITIVE_DECIMAL_8DP_RE.test(trimmed) || !/[1-9]/.test(trimmed)) {
    throw new RangeError(`${fieldName} must be a positive decimal string with at most 8 fractional digits`);
  }
  return trimmed;
}

function normalizePagination(options?: { limit?: number; offset?: number }): {
  limit: number;
  offset: number;
} {
  const limit = options?.limit ?? 100;
  const offset = options?.offset ?? 0;
  if (!Number.isInteger(limit) || limit <= 0 || limit > 1000) {
    throw new RangeError('limit must be an integer between 1 and 1000');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError('offset must be a non-negative integer');
  }
  return { limit, offset };
}

function buildUpdateClause(
  updates: Array<[column: string, value: unknown, cast?: string]>,
): { setSql: string; values: unknown[] } {
  const assignments: string[] = [];
  const values: unknown[] = [];
  for (const [column, value, cast] of updates) {
    values.push(value);
    const param = `$${values.length}${cast ?? ''}`;
    assignments.push(`${column} = ${param}`);
  }
  return { setSql: assignments.join(', '), values };
}

// ============================================================================
// Merchants
// ============================================================================

export interface CreateMerchantInput {
  id?: string;
  slug?: string | null;
  businessName: string;
  category: string;
  bankCode?: string | null;
  bankAccountNumber?: string | null;
  bankAccountName?: string | null;
  bankDetailsRef?: Record<string, unknown> | null;
  walletAddress?: string | null;
  kybStatus?: KybStatus;
  ownerUserId?: string | null;
  storeKeyPrefix?: string | null;
  storeKeyHash?: string | null;
  successUrl?: string | null;
  cancelUrl?: string | null;
}

export async function createMerchant(
  exec: QueryExecutor,
  input: CreateMerchantInput,
): Promise<MerchantRecord> {
  const id = input.id !== undefined ? uuidSchema.parse(input.id) : null;
  const slug =
    input.slug !== undefined && input.slug !== null
      ? slugSchema.parse(input.slug.trim().toLowerCase())
      : null;
  const businessName = nonEmptyTextSchema.parse(input.businessName);
  const category = nonEmptyTextSchema.parse(input.category);
  const kybStatus = kybStatusSchema.parse(input.kybStatus ?? 'PENDING');
  const ownerUserId =
    input.ownerUserId !== undefined && input.ownerUserId !== null
      ? uuidSchema.parse(input.ownerUserId)
      : null;

  const res = await exec.query<MerchantRow>(
    `
      INSERT INTO merchants (
        id,
        slug,
        business_name,
        category,
        bank_code,
        bank_account_number,
        bank_account_name,
        bank_details_ref,
        wallet_address,
        kyb_status,
        owner_user_id,
        store_key_prefix,
        store_key_hash,
        success_url,
        cancel_url
      )
      VALUES (
        COALESCE($1::uuid, gen_random_uuid()),
        $2,
        $3,
        $4,
        $5,
        $6,
        $7,
        $8::jsonb,
        $9,
        $10,
        $11::uuid,
        $12,
        $13,
        $14,
        $15
      )
      RETURNING *
    `,
    [
      id,
      slug,
      businessName,
      category,
      input.bankCode ?? null,
      input.bankAccountNumber ?? null,
      input.bankAccountName ?? null,
      input.bankDetailsRef ? JSON.stringify(input.bankDetailsRef) : null,
      input.walletAddress ?? null,
      kybStatus,
      ownerUserId,
      input.storeKeyPrefix ?? null,
      input.storeKeyHash ?? null,
      input.successUrl ?? null,
      input.cancelUrl ?? null,
    ],
  );
  return mapMerchantRow(res.rows[0]);
}

export async function getMerchantBySlug(
  exec: QueryExecutor,
  slug: string,
): Promise<MerchantRecord | null> {
  const cleanSlug = slugSchema.parse(slug.trim().toLowerCase());
  const res = await exec.query<MerchantRow>('SELECT * FROM merchants WHERE slug = $1', [cleanSlug]);
  return res.rows[0] ? mapMerchantRow(res.rows[0]) : null;
}

export async function getMerchantById(
  exec: QueryExecutor,
  merchantId: string,
): Promise<MerchantRecord | null> {
  const id = uuidSchema.parse(merchantId);
  const res = await exec.query<MerchantRow>('SELECT * FROM merchants WHERE id = $1', [id]);
  return res.rows[0] ? mapMerchantRow(res.rows[0]) : null;
}

export async function findMerchantForUpdate(
  exec: QueryExecutor,
  merchantId: string,
): Promise<MerchantRecord | null> {
  const id = uuidSchema.parse(merchantId);
  const res = await exec.query<MerchantRow>(
    'SELECT * FROM merchants WHERE id = $1 FOR UPDATE',
    [id],
  );
  return res.rows[0] ? mapMerchantRow(res.rows[0]) : null;
}

export async function listMerchants(
  exec: QueryExecutor,
  options?: { limit?: number; offset?: number },
): Promise<MerchantRecord[]> {
  const { limit, offset } = normalizePagination(options);
  const res = await exec.query<MerchantRow>(
    'SELECT * FROM merchants ORDER BY created_at DESC LIMIT $1 OFFSET $2',
    [limit, offset],
  );
  return res.rows.map(mapMerchantRow);
}

export interface UpdateMerchantPayoutProfileInput {
  businessName?: string;
  category?: string;
  bankCode?: string | null;
  bankAccountNumber?: string | null;
  bankAccountName?: string | null;
  bankDetailsRef?: Record<string, unknown> | null;
  walletAddress?: string | null;
  kybStatus?: KybStatus;
  ownerUserId?: string | null;
  successUrl?: string | null;
  cancelUrl?: string | null;
}

export async function updateMerchantPayoutProfile(
  exec: QueryExecutor,
  merchantId: string,
  patch: UpdateMerchantPayoutProfileInput,
): Promise<MerchantRecord | null> {
  const id = uuidSchema.parse(merchantId);
  const updates: Array<[string, unknown, string?]> = [];

  if (patch.businessName !== undefined) {
    updates.push(['business_name', nonEmptyTextSchema.parse(patch.businessName)]);
  }
  if (patch.category !== undefined) {
    updates.push(['category', nonEmptyTextSchema.parse(patch.category)]);
  }
  if (patch.bankCode !== undefined) {
    updates.push(['bank_code', patch.bankCode]);
  }
  if (patch.bankAccountNumber !== undefined) {
    updates.push(['bank_account_number', patch.bankAccountNumber]);
  }
  if (patch.bankAccountName !== undefined) {
    updates.push(['bank_account_name', patch.bankAccountName]);
  }
  if (patch.bankDetailsRef !== undefined) {
    updates.push([
      'bank_details_ref',
      patch.bankDetailsRef ? JSON.stringify(patch.bankDetailsRef) : null,
      '::jsonb',
    ]);
  }
  if (patch.walletAddress !== undefined) {
    updates.push(['wallet_address', patch.walletAddress]);
  }
  if (patch.kybStatus !== undefined) {
    updates.push(['kyb_status', kybStatusSchema.parse(patch.kybStatus)]);
  }
  if (patch.ownerUserId !== undefined) {
    updates.push([
      'owner_user_id',
      patch.ownerUserId === null ? null : uuidSchema.parse(patch.ownerUserId),
      '::uuid',
    ]);
  }
  if (patch.successUrl !== undefined) {
    updates.push(['success_url', patch.successUrl]);
  }
  if (patch.cancelUrl !== undefined) {
    updates.push(['cancel_url', patch.cancelUrl]);
  }

  if (updates.length === 0) {
    return getMerchantById(exec, id);
  }

  const { setSql, values } = buildUpdateClause(updates);
  values.push(id);
  const res = await exec.query<MerchantRow>(
    `
      UPDATE merchants
      SET ${setSql}, updated_at = NOW()
      WHERE id = $${values.length}
      RETURNING *
    `,
    values,
  );
  return res.rows[0] ? mapMerchantRow(res.rows[0]) : null;
}

export async function listMerchantsByOwner(
  exec: QueryExecutor,
  ownerUserId: string,
  options?: { limit?: number; offset?: number },
): Promise<MerchantRecord[]> {
  const userId = uuidSchema.parse(ownerUserId);
  const { limit, offset } = normalizePagination(options);
  const res = await exec.query<MerchantRow>(
    'SELECT * FROM merchants WHERE owner_user_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3',
    [userId, limit, offset],
  );
  return res.rows.map(mapMerchantRow);
}

export async function findMerchantByStoreKeyHash(
  exec: QueryExecutor,
  storeKeyHash: string,
): Promise<MerchantRecord | null> {
  const cleanHash = nonEmptyTextSchema.parse(storeKeyHash);
  const res = await exec.query<MerchantRow>(
    'SELECT * FROM merchants WHERE store_key_hash = $1',
    [cleanHash],
  );
  return res.rows[0] ? mapMerchantRow(res.rows[0]) : null;
}

export async function setMerchantStoreKey(
  exec: QueryExecutor,
  merchantId: string,
  keyInfo: { storeKeyPrefix: string; storeKeyHash: string },
): Promise<MerchantRecord | null> {
  const id = uuidSchema.parse(merchantId);
  const storeKeyPrefix = nonEmptyTextSchema.parse(keyInfo.storeKeyPrefix);
  const storeKeyHash = nonEmptyTextSchema.parse(keyInfo.storeKeyHash);
  const res = await exec.query<MerchantRow>(
    `
      UPDATE merchants
      SET store_key_prefix = $1, store_key_hash = $2, updated_at = NOW()
      WHERE id = $3
      RETURNING *
    `,
    [storeKeyPrefix, storeKeyHash, id],
  );
  return res.rows[0] ? mapMerchantRow(res.rows[0]) : null;
}

export async function setMerchantsWalletByOwner(
  exec: QueryExecutor,
  ownerUserId: string,
  walletAddress: string,
): Promise<MerchantRecord[]> {
  const userId = uuidSchema.parse(ownerUserId);
  const addr = nonEmptyTextSchema.parse(walletAddress);
  const res = await exec.query<MerchantRow>(
    `
      UPDATE merchants
      SET wallet_address = $1, updated_at = NOW()
      WHERE owner_user_id = $2
      RETURNING *
    `,
    [addr, userId],
  );
  return res.rows.map(mapMerchantRow);
}

export async function clearMerchantsWalletByOwner(
  exec: QueryExecutor,
  ownerUserId: string,
): Promise<MerchantRecord[]> {
  const userId = uuidSchema.parse(ownerUserId);
  const res = await exec.query<MerchantRow>(
    `
      UPDATE merchants
      SET wallet_address = NULL, updated_at = NOW()
      WHERE owner_user_id = $1
      RETURNING *
    `,
    [userId],
  );
  return res.rows.map(mapMerchantRow);
}

// ============================================================================
// Assets Whitelist
// ============================================================================

export interface UpsertAssetInput {
  symbol: string;
  name: string;
  decimals: number;
  typeScript?: CkbScript | null;
  typeScriptMoleculeHex?: string | null;
  cellDeps?: unknown[] | null;
  enabled?: boolean;
}

export async function upsertAsset(
  exec: QueryExecutor,
  input: UpsertAssetInput,
): Promise<AssetRecord> {
  const symbol = nonEmptyTextSchema.parse(input.symbol);
  const name = nonEmptyTextSchema.parse(input.name);
  const decimals = z.number().int().min(0).max(18).parse(input.decimals);
  const typeScript = input.typeScript ? ckbScriptSchema.parse(input.typeScript) : null;
  const typeScriptMoleculeHex =
    input.typeScriptMoleculeHex !== undefined && input.typeScriptMoleculeHex !== null
      ? hexBytesSchema.parse(input.typeScriptMoleculeHex)
      : null;
  const enabled = input.enabled ?? true;

  const res = await exec.query<AssetRow>(
    `
      INSERT INTO assets_whitelist (
        symbol,
        name,
        decimals,
        type_script,
        type_script_molecule_hex,
        cell_deps,
        enabled
      )
      VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7)
      ON CONFLICT (symbol) DO UPDATE SET
        name = EXCLUDED.name,
        decimals = EXCLUDED.decimals,
        type_script = EXCLUDED.type_script,
        type_script_molecule_hex = EXCLUDED.type_script_molecule_hex,
        cell_deps = EXCLUDED.cell_deps,
        enabled = EXCLUDED.enabled
      RETURNING *
    `,
    [
      symbol,
      name,
      decimals,
      typeScript ? JSON.stringify(typeScript) : null,
      typeScriptMoleculeHex,
      input.cellDeps ? JSON.stringify(input.cellDeps) : null,
      enabled,
    ],
  );
  return mapAssetRow(res.rows[0]);
}

export async function getAssetBySymbol(
  exec: QueryExecutor,
  symbol: string,
): Promise<AssetRecord | null> {
  const cleanSymbol = nonEmptyTextSchema.parse(symbol);
  const res = await exec.query<AssetRow>(
    'SELECT * FROM assets_whitelist WHERE symbol = $1',
    [cleanSymbol],
  );
  return res.rows[0] ? mapAssetRow(res.rows[0]) : null;
}

export async function listAssets(
  exec: QueryExecutor,
  options?: { enabledOnly?: boolean },
): Promise<AssetRecord[]> {
  const enabledOnly = options?.enabledOnly ?? false;
  const res = await exec.query<AssetRow>(
    enabledOnly
      ? 'SELECT * FROM assets_whitelist WHERE enabled = TRUE ORDER BY symbol ASC'
      : 'SELECT * FROM assets_whitelist ORDER BY symbol ASC',
  );
  return res.rows.map(mapAssetRow);
}

// ============================================================================
// Orders
// ============================================================================

export interface CreateOrderInput {
  id?: string;
  merchantId: string;
  channel: OrderChannel;
  amountNgnKobo: bigint | string;
  assetSymbol: string;
  expectedAssetScript?: CkbScript | null;
  expectedAssetScriptMoleculeHex?: string | null;
  expectedAmount: string | bigint;
  paymentHash?: string | null;
  invoiceAddress?: string | null;
  lightningInvoice?: string | null;
  rail?: OrderRail;
  swapSpreadBps?: number;
  fxRateNgnPerUnit?: string | null;
  status?: OrderStatus;
  anomalyReason?: string | null;
  paymentLinkId?: string | null;
  payerUserId?: string | null;
  externalOrderRef?: string | null;
  successUrl?: string | null;
  idempotencyKey?: string | null;
  expiresAt: Date | string;
}

export async function createOrder(
  exec: QueryExecutor,
  input: CreateOrderInput,
): Promise<OrderRecord> {
  const id = input.id !== undefined ? uuidSchema.parse(input.id) : null;
  const merchantId = uuidSchema.parse(input.merchantId);
  const channel = orderChannelSchema.parse(input.channel);
  const amountNgnKobo = parsePositiveInt64(input.amountNgnKobo, 'amountNgnKobo');
  const assetSymbol = nonEmptyTextSchema.parse(input.assetSymbol);
  const expectedAssetScript = input.expectedAssetScript
    ? ckbScriptSchema.parse(input.expectedAssetScript)
    : null;
  const expectedAssetScriptMoleculeHex =
    input.expectedAssetScriptMoleculeHex !== undefined &&
    input.expectedAssetScriptMoleculeHex !== null
      ? hexBytesSchema.parse(input.expectedAssetScriptMoleculeHex)
      : null;
  const expectedAmount = parsePositiveUint128String(input.expectedAmount, 'expectedAmount');
  const paymentHash =
    input.paymentHash !== undefined && input.paymentHash !== null
      ? hex32Schema.parse(input.paymentHash)
      : null;
  const rail = orderRailSchema.parse(input.rail ?? 'FIBER');
  const swapSpreadBps = z.number().int().min(0).max(500).parse(input.swapSpreadBps ?? 0);
  const fxRateNgnPerUnit =
    input.fxRateNgnPerUnit !== undefined && input.fxRateNgnPerUnit !== null
      ? validatePositiveDecimal8Dp(input.fxRateNgnPerUnit, 'fxRateNgnPerUnit')
      : null;
  const status = orderStatusSchema.parse(input.status ?? 'PENDING');
  const paymentLinkId =
    input.paymentLinkId !== undefined && input.paymentLinkId !== null
      ? uuidSchema.parse(input.paymentLinkId)
      : null;
  const payerUserId =
    input.payerUserId !== undefined && input.payerUserId !== null
      ? uuidSchema.parse(input.payerUserId)
      : null;
  const externalOrderRef = input.externalOrderRef?.trim() || null;
  const successUrl = input.successUrl?.trim() || null;
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const expiresAt = input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
  if (Number.isNaN(expiresAt.getTime())) {
    throw new RangeError('expiresAt must be a valid Date or ISO timestamp');
  }

  const res = await exec.query<OrderRow>(
    `
      INSERT INTO orders (
        id,
        merchant_id,
        channel,
        amount_ngn_kobo,
        asset_symbol,
        expected_asset_script,
        expected_asset_script_molecule_hex,
        expected_amount,
        payment_hash,
        invoice_address,
        lightning_invoice,
        rail,
        swap_spread_bps,
        fx_rate_ngn_per_unit,
        status,
        anomaly_reason,
        payment_link_id,
        payer_user_id,
        external_order_ref,
        success_url,
        idempotency_key,
        expires_at
      )
      VALUES (
        COALESCE($1::uuid, gen_random_uuid()),
        $2,
        $3,
        $4,
        $5,
        $6::jsonb,
        $7,
        $8,
        $9,
        $10,
        $11,
        $12,
        $13,
        $14,
        $15,
        $16,
        $17::uuid,
        $18::uuid,
        $19,
        $20,
        $21,
        $22
      )
      RETURNING *
    `,
    [
      id,
      merchantId,
      channel,
      amountNgnKobo.toString(10),
      assetSymbol,
      expectedAssetScript ? JSON.stringify(expectedAssetScript) : null,
      expectedAssetScriptMoleculeHex,
      expectedAmount,
      paymentHash,
      input.invoiceAddress ?? null,
      input.lightningInvoice ?? null,
      rail,
      swapSpreadBps,
      fxRateNgnPerUnit,
      status,
      input.anomalyReason ?? null,
      paymentLinkId,
      payerUserId,
      externalOrderRef,
      successUrl,
      idempotencyKey,
      expiresAt,
    ],
  );
  return mapOrderRow(res.rows[0]);
}

export async function getOrderById(
  exec: QueryExecutor,
  orderId: string,
): Promise<OrderRecord | null> {
  const id = uuidSchema.parse(orderId);
  const res = await exec.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  return res.rows[0] ? mapOrderRow(res.rows[0]) : null;
}

export async function getOrderByPaymentHash(
  exec: QueryExecutor,
  paymentHash: string,
): Promise<OrderRecord | null> {
  const hash = hex32Schema.parse(paymentHash);
  const res = await exec.query<OrderRow>('SELECT * FROM orders WHERE payment_hash = $1', [hash]);
  return res.rows[0] ? mapOrderRow(res.rows[0]) : null;
}

export async function findOrderForUpdate(
  exec: QueryExecutor,
  orderId: string,
): Promise<OrderRecord | null> {
  const id = uuidSchema.parse(orderId);
  const res = await exec.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
  return res.rows[0] ? mapOrderRow(res.rows[0]) : null;
}

export async function findOrderByPaymentHashForUpdate(
  exec: QueryExecutor,
  paymentHash: string,
): Promise<OrderRecord | null> {
  const hash = hex32Schema.parse(paymentHash);
  const res = await exec.query<OrderRow>(
    'SELECT * FROM orders WHERE payment_hash = $1 FOR UPDATE',
    [hash],
  );
  return res.rows[0] ? mapOrderRow(res.rows[0]) : null;
}

export interface UpdateOrderStatusInput {
  status: OrderStatus;
  anomalyReason?: string | null;
  settledAt?: Date | string | null;
  paymentHash?: string | null;
  invoiceAddress?: string | null;
  lightningInvoice?: string | null;
}

export async function updateOrderStatus(
  exec: QueryExecutor,
  orderId: string,
  patch: UpdateOrderStatusInput,
): Promise<OrderRecord | null> {
  const id = uuidSchema.parse(orderId);
  const updates: Array<[string, unknown, string?]> = [
    ['status', orderStatusSchema.parse(patch.status)],
  ];

  if (patch.anomalyReason !== undefined) {
    updates.push(['anomaly_reason', patch.anomalyReason]);
  }
  if (patch.settledAt !== undefined) {
    const settledAt =
      patch.settledAt === null
        ? null
        : patch.settledAt instanceof Date
          ? patch.settledAt
          : new Date(patch.settledAt);
    if (settledAt !== null && Number.isNaN(settledAt.getTime())) {
      throw new RangeError('settledAt must be a valid Date or ISO timestamp');
    }
    updates.push(['settled_at', settledAt]);
  }
  if (patch.paymentHash !== undefined) {
    updates.push([
      'payment_hash',
      patch.paymentHash === null ? null : hex32Schema.parse(patch.paymentHash),
    ]);
  }
  if (patch.invoiceAddress !== undefined) {
    updates.push(['invoice_address', patch.invoiceAddress]);
  }
  if (patch.lightningInvoice !== undefined) {
    updates.push(['lightning_invoice', patch.lightningInvoice]);
  }

  const { setSql, values } = buildUpdateClause(updates);
  values.push(id);
  const res = await exec.query<OrderRow>(
    `UPDATE orders SET ${setSql} WHERE id = $${values.length} RETURNING *`,
    values,
  );
  return res.rows[0] ? mapOrderRow(res.rows[0]) : null;
}

export async function listOrdersByMerchant(
  exec: QueryExecutor,
  merchantId: string,
  options?: { status?: OrderStatus; limit?: number; offset?: number },
): Promise<OrderRecord[]> {
  const mId = uuidSchema.parse(merchantId);
  const { limit, offset } = normalizePagination(options);
  const status = options?.status ? orderStatusSchema.parse(options.status) : null;

  const res = await exec.query<OrderRow>(
    `
      SELECT *
      FROM orders
      WHERE merchant_id = $1
        AND ($2::text IS NULL OR status = $2)
      ORDER BY created_at DESC
      LIMIT $3 OFFSET $4
    `,
    [mId, status, limit, offset],
  );
  return res.rows.map(mapOrderRow);
}

export async function findOrderByIdempotencyKey(
  exec: QueryExecutor,
  merchantId: string,
  idempotencyKey: string,
): Promise<OrderRecord | null> {
  const mId = uuidSchema.parse(merchantId);
  const key = nonEmptyTextSchema.parse(idempotencyKey);
  const res = await exec.query<OrderRow>(
    'SELECT * FROM orders WHERE merchant_id = $1 AND idempotency_key = $2',
    [mId, key],
  );
  return res.rows[0] ? mapOrderRow(res.rows[0]) : null;
}

export async function listOrdersByPayerUser(
  exec: QueryExecutor,
  payerUserId: string,
  options?: { limit?: number; offset?: number },
): Promise<OrderRecord[]> {
  const userId = uuidSchema.parse(payerUserId);
  const { limit, offset } = normalizePagination(options);
  const res = await exec.query<OrderRow>(
    `
      SELECT *
      FROM orders
      WHERE payer_user_id = $1
      ORDER BY created_at DESC
      LIMIT $2 OFFSET $3
    `,
    [userId, limit, offset],
  );
  return res.rows.map(mapOrderRow);
}

// ============================================================================
// Ledger Entries & Balances (Append-Only)
// ============================================================================

export interface InsertCreditInput {
  id?: string;
  merchantId: string;
  orderId: string;
  paymentHash: string;
  assetSymbol: string;
  assetScript?: CkbScript | null;
  amount: string | bigint;
  swapFee?: string | bigint;
}

/**
 * Inserts a CREDIT row into append-only ledger_entries.
 * Throws Postgres unique_violation (23505) if paymentHash or orderId was already credited.
 */
export async function insertCreditOnce(
  exec: QueryExecutor,
  input: InsertCreditInput,
): Promise<LedgerEntryRecord> {
  const id = input.id !== undefined ? uuidSchema.parse(input.id) : null;
  const merchantId = uuidSchema.parse(input.merchantId);
  const orderId = uuidSchema.parse(input.orderId);
  const paymentHash = hex32Schema.parse(input.paymentHash);
  const assetSymbol = nonEmptyTextSchema.parse(input.assetSymbol);
  const assetScript = input.assetScript ? ckbScriptSchema.parse(input.assetScript) : null;
  const amount = parsePositiveUint128String(input.amount, 'amount');
  const swapFee = parseUint128String(input.swapFee ?? '0', 'swapFee');

  const res = await exec.query<LedgerEntryRow>(
    `
      INSERT INTO ledger_entries (
        id,
        merchant_id,
        order_id,
        withdrawal_id,
        payment_hash,
        type,
        asset_symbol,
        asset_script,
        amount,
        swap_fee
      )
      VALUES (
        COALESCE($1::uuid, gen_random_uuid()),
        $2,
        $3,
        NULL,
        $4,
        'CREDIT',
        $5,
        $6::jsonb,
        $7,
        $8
      )
      RETURNING *
    `,
    [
      id,
      merchantId,
      orderId,
      paymentHash,
      assetSymbol,
      assetScript ? JSON.stringify(assetScript) : null,
      amount,
      swapFee,
    ],
  );
  return mapLedgerEntryRow(res.rows[0]);
}

export interface InsertWithdrawalDebitInput {
  id?: string;
  merchantId: string;
  withdrawalId: string;
  assetSymbol: string;
  assetScript?: CkbScript | null;
  amount: string | bigint;
  swapFee?: string | bigint;
}

export async function insertWithdrawalDebit(
  exec: QueryExecutor,
  input: InsertWithdrawalDebitInput,
): Promise<LedgerEntryRecord> {
  const id = input.id !== undefined ? uuidSchema.parse(input.id) : null;
  const merchantId = uuidSchema.parse(input.merchantId);
  const withdrawalId = uuidSchema.parse(input.withdrawalId);
  const assetSymbol = nonEmptyTextSchema.parse(input.assetSymbol);
  const assetScript = input.assetScript ? ckbScriptSchema.parse(input.assetScript) : null;
  const amount = parsePositiveUint128String(input.amount, 'amount');
  const swapFee = parseUint128String(input.swapFee ?? '0', 'swapFee');

  const res = await exec.query<LedgerEntryRow>(
    `
      INSERT INTO ledger_entries (
        id,
        merchant_id,
        order_id,
        withdrawal_id,
        payment_hash,
        type,
        asset_symbol,
        asset_script,
        amount,
        swap_fee
      )
      VALUES (
        COALESCE($1::uuid, gen_random_uuid()),
        $2,
        NULL,
        $3,
        NULL,
        'WITHDRAWAL',
        $4,
        $5::jsonb,
        $6,
        $7
      )
      RETURNING *
    `,
    [
      id,
      merchantId,
      withdrawalId,
      assetSymbol,
      assetScript ? JSON.stringify(assetScript) : null,
      amount,
      swapFee,
    ],
  );
  return mapLedgerEntryRow(res.rows[0]);
}

export async function listLedgerByMerchant(
  exec: QueryExecutor,
  merchantId: string,
  options?: { assetSymbol?: string; type?: LedgerEntryType; limit?: number; offset?: number },
): Promise<LedgerEntryRecord[]> {
  const mId = uuidSchema.parse(merchantId);
  const { limit, offset } = normalizePagination(options);
  const assetSymbol = options?.assetSymbol ? nonEmptyTextSchema.parse(options.assetSymbol) : null;
  const type = options?.type ? ledgerEntryTypeSchema.parse(options.type) : null;

  const res = await exec.query<LedgerEntryRow>(
    `
      SELECT *
      FROM ledger_entries
      WHERE merchant_id = $1
        AND ($2::text IS NULL OR asset_symbol = $2)
        AND ($3::text IS NULL OR type = $3)
      ORDER BY created_at DESC, id DESC
      LIMIT $4 OFFSET $5
    `,
    [mId, assetSymbol, type, limit, offset],
  );
  return res.rows.map(mapLedgerEntryRow);
}

export async function getMerchantBalances(
  exec: QueryExecutor,
  merchantId: string,
  options?: { assetSymbol?: string },
): Promise<MerchantBalance[]> {
  const mId = uuidSchema.parse(merchantId);
  const assetSymbol = options?.assetSymbol ? nonEmptyTextSchema.parse(options.assetSymbol) : null;

  const res = await exec.query<BalanceRow>(
    `
      SELECT
        asset_symbol,
        COALESCE(SUM(CASE WHEN type = 'CREDIT' THEN amount ELSE 0 END), 0) AS credited_total,
        COALESCE(SUM(CASE WHEN type = 'WITHDRAWAL' THEN amount ELSE 0 END), 0) AS withdrawn_total,
        COALESCE(SUM(swap_fee), 0) AS swap_fee_total,
        (
          COALESCE(SUM(CASE WHEN type = 'CREDIT' THEN amount ELSE 0 END), 0)
          - COALESCE(SUM(CASE WHEN type = 'WITHDRAWAL' THEN amount ELSE 0 END), 0)
        ) AS available_balance
      FROM ledger_entries
      WHERE merchant_id = $1
        AND ($2::text IS NULL OR asset_symbol = $2)
      GROUP BY asset_symbol
      ORDER BY asset_symbol ASC
    `,
    [mId, assetSymbol],
  );
  return res.rows.map(mapBalanceRow);
}

export async function getMerchantAssetBalance(
  exec: QueryExecutor,
  merchantId: string,
  assetSymbol: string,
): Promise<MerchantBalance> {
  const cleanSymbol = nonEmptyTextSchema.parse(assetSymbol);
  const balances = await getMerchantBalances(exec, merchantId, { assetSymbol: cleanSymbol });
  return (
    balances[0] ?? {
      assetSymbol: cleanSymbol,
      creditedTotal: '0',
      withdrawnTotal: '0',
      swapFeeTotal: '0',
      availableBalance: '0',
    }
  );
}

// ============================================================================
// Withdrawals
// ============================================================================

export interface CreateWithdrawalInput {
  id?: string;
  merchantId: string;
  destinationType: WithdrawalDestinationType;
  assetSymbol: string;
  amountAsset: string | bigint;
  amountNgnKobo?: bigint | string | null;
  stampDutyNgnKobo?: bigint | string;
  vatNgnKobo?: bigint | string;
  netAmountNgnKobo?: bigint | string | null;
  destinationRef?: Record<string, unknown> | null;
  providerRef?: string | null;
  l1TxHash?: string | null;
  executionMode?: ExecutionMode;
  status?: WithdrawalStatus;
  failureReason?: string | null;
}

export async function createWithdrawal(
  exec: QueryExecutor,
  input: CreateWithdrawalInput,
): Promise<WithdrawalRecord> {
  const id = input.id !== undefined ? uuidSchema.parse(input.id) : null;
  const merchantId = uuidSchema.parse(input.merchantId);
  const destinationType = withdrawalDestinationTypeSchema.parse(input.destinationType);
  const assetSymbol = nonEmptyTextSchema.parse(input.assetSymbol);
  const amountAsset = parsePositiveUint128String(input.amountAsset, 'amountAsset');
  const amountNgnKobo =
    input.amountNgnKobo !== undefined && input.amountNgnKobo !== null
      ? parseNonNegativeInt64(input.amountNgnKobo, 'amountNgnKobo').toString(10)
      : null;
  const stampDutyNgnKobo = parseNonNegativeInt64(
    input.stampDutyNgnKobo ?? 0n,
    'stampDutyNgnKobo',
  ).toString(10);
  const vatNgnKobo = parseNonNegativeInt64(input.vatNgnKobo ?? 0n, 'vatNgnKobo');
  if (vatNgnKobo !== 0n) {
    throw new RangeError('vatNgnKobo must be 0 per NRS Circular 2026/21');
  }
  const netAmountNgnKobo =
    input.netAmountNgnKobo !== undefined && input.netAmountNgnKobo !== null
      ? parseNonNegativeInt64(input.netAmountNgnKobo, 'netAmountNgnKobo').toString(10)
      : null;
  const executionMode = executionModeSchema.parse(input.executionMode ?? 'SIMULATED');
  const status = withdrawalStatusSchema.parse(input.status ?? 'PENDING');

  const res = await exec.query<WithdrawalRow>(
    `
      INSERT INTO withdrawals (
        id,
        merchant_id,
        destination_type,
        asset_symbol,
        amount_asset,
        amount_ngn_kobo,
        stamp_duty_ngn_kobo,
        vat_ngn_kobo,
        net_amount_ngn_kobo,
        destination_ref,
        provider_ref,
        l1_tx_hash,
        execution_mode,
        status,
        failure_reason
      )
      VALUES (
        COALESCE($1::uuid, gen_random_uuid()),
        $2,
        $3,
        $4,
        $5,
        $6,
        $7,
        $8,
        $9,
        $10::jsonb,
        $11,
        $12,
        $13,
        $14,
        $15
      )
      RETURNING *
    `,
    [
      id,
      merchantId,
      destinationType,
      assetSymbol,
      amountAsset,
      amountNgnKobo,
      stampDutyNgnKobo,
      vatNgnKobo.toString(10),
      netAmountNgnKobo,
      input.destinationRef ? JSON.stringify(input.destinationRef) : null,
      input.providerRef ?? null,
      input.l1TxHash ?? null,
      executionMode,
      status,
      input.failureReason ?? null,
    ],
  );
  return mapWithdrawalRow(res.rows[0]);
}

export async function getWithdrawalById(
  exec: QueryExecutor,
  withdrawalId: string,
): Promise<WithdrawalRecord | null> {
  const id = uuidSchema.parse(withdrawalId);
  const res = await exec.query<WithdrawalRow>('SELECT * FROM withdrawals WHERE id = $1', [id]);
  return res.rows[0] ? mapWithdrawalRow(res.rows[0]) : null;
}

export async function findWithdrawalForUpdate(
  exec: QueryExecutor,
  withdrawalId: string,
): Promise<WithdrawalRecord | null> {
  const id = uuidSchema.parse(withdrawalId);
  const res = await exec.query<WithdrawalRow>(
    'SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE',
    [id],
  );
  return res.rows[0] ? mapWithdrawalRow(res.rows[0]) : null;
}

export interface UpdateWithdrawalStatusInput {
  status: WithdrawalStatus;
  providerRef?: string | null;
  l1TxHash?: string | null;
  executionMode?: ExecutionMode;
  failureReason?: string | null;
  completedAt?: Date | string | null;
}

export async function updateWithdrawalStatus(
  exec: QueryExecutor,
  withdrawalId: string,
  patch: UpdateWithdrawalStatusInput,
): Promise<WithdrawalRecord | null> {
  const id = uuidSchema.parse(withdrawalId);
  const updates: Array<[string, unknown, string?]> = [
    ['status', withdrawalStatusSchema.parse(patch.status)],
  ];

  if (patch.providerRef !== undefined) {
    updates.push(['provider_ref', patch.providerRef]);
  }
  if (patch.l1TxHash !== undefined) {
    updates.push(['l1_tx_hash', patch.l1TxHash]);
  }
  if (patch.executionMode !== undefined) {
    updates.push(['execution_mode', executionModeSchema.parse(patch.executionMode)]);
  }
  if (patch.failureReason !== undefined) {
    updates.push(['failure_reason', patch.failureReason]);
  }
  if (patch.completedAt !== undefined) {
    const completedAt =
      patch.completedAt === null
        ? null
        : patch.completedAt instanceof Date
          ? patch.completedAt
          : new Date(patch.completedAt);
    if (completedAt !== null && Number.isNaN(completedAt.getTime())) {
      throw new RangeError('completedAt must be a valid Date or ISO timestamp');
    }
    updates.push(['completed_at', completedAt]);
  }

  const { setSql, values } = buildUpdateClause(updates);
  values.push(id);
  const res = await exec.query<WithdrawalRow>(
    `UPDATE withdrawals SET ${setSql} WHERE id = $${values.length} RETURNING *`,
    values,
  );
  return res.rows[0] ? mapWithdrawalRow(res.rows[0]) : null;
}

export async function listWithdrawalsByMerchant(
  exec: QueryExecutor,
  merchantId: string,
  options?: { status?: WithdrawalStatus; limit?: number; offset?: number },
): Promise<WithdrawalRecord[]> {
  const mId = uuidSchema.parse(merchantId);
  const { limit, offset } = normalizePagination(options);
  const status = options?.status ? withdrawalStatusSchema.parse(options.status) : null;

  const res = await exec.query<WithdrawalRow>(
    `
      SELECT *
      FROM withdrawals
      WHERE merchant_id = $1
        AND ($2::text IS NULL OR status = $2)
      ORDER BY created_at DESC
      LIMIT $3 OFFSET $4
    `,
    [mId, status, limit, offset],
  );
  return res.rows.map(mapWithdrawalRow);
}

// ============================================================================
// Swap Orders
// ============================================================================

export interface CreateSwapOrderInput {
  id?: string;
  orderId: string;
  mode: SwapMode;
  paymentHash: string;
  encryptedPreimage?: string | null;
  lightningInvoice?: string | null;
  fiberInvoice?: string | null;
  amountSats: bigint | string;
  feeSats?: bigint | string;
  spreadBps: number;
  status?: SwapOrderStatus;
  lndRef?: string | null;
}

export async function createSwapOrder(
  exec: QueryExecutor,
  input: CreateSwapOrderInput,
): Promise<SwapOrderRecord> {
  const id = input.id !== undefined ? uuidSchema.parse(input.id) : null;
  const orderId = uuidSchema.parse(input.orderId);
  const mode = swapModeSchema.parse(input.mode);
  const paymentHash = hex32Schema.parse(input.paymentHash);
  const amountSats = parsePositiveInt64(input.amountSats, 'amountSats');
  const feeSats = parseNonNegativeInt64(input.feeSats ?? 0n, 'feeSats');
  const spreadBps = z.number().int().min(30).max(50).parse(input.spreadBps);
  const status = swapOrderStatusSchema.parse(input.status ?? 'OPEN');

  const res = await exec.query<SwapOrderRow>(
    `
      INSERT INTO swap_orders (
        id,
        order_id,
        mode,
        payment_hash,
        encrypted_preimage,
        lightning_invoice,
        fiber_invoice,
        amount_sats,
        fee_sats,
        spread_bps,
        status,
        lnd_ref
      )
      VALUES (
        COALESCE($1::uuid, gen_random_uuid()),
        $2,
        $3,
        $4,
        $5,
        $6,
        $7,
        $8,
        $9,
        $10,
        $11,
        $12
      )
      RETURNING *
    `,
    [
      id,
      orderId,
      mode,
      paymentHash,
      input.encryptedPreimage ?? null,
      input.lightningInvoice ?? null,
      input.fiberInvoice ?? null,
      amountSats.toString(10),
      feeSats.toString(10),
      spreadBps,
      status,
      input.lndRef ?? null,
    ],
  );
  return mapSwapOrderRow(res.rows[0]);
}

export async function getSwapOrderByOrderId(
  exec: QueryExecutor,
  orderId: string,
): Promise<SwapOrderRecord | null> {
  const id = uuidSchema.parse(orderId);
  const res = await exec.query<SwapOrderRow>(
    'SELECT * FROM swap_orders WHERE order_id = $1',
    [id],
  );
  return res.rows[0] ? mapSwapOrderRow(res.rows[0]) : null;
}

export async function getSwapOrderByPaymentHash(
  exec: QueryExecutor,
  paymentHash: string,
): Promise<SwapOrderRecord | null> {
  const hash = hex32Schema.parse(paymentHash);
  const res = await exec.query<SwapOrderRow>(
    'SELECT * FROM swap_orders WHERE payment_hash = $1',
    [hash],
  );
  return res.rows[0] ? mapSwapOrderRow(res.rows[0]) : null;
}

export async function findSwapOrderByOrderIdForUpdate(
  exec: QueryExecutor,
  orderId: string,
): Promise<SwapOrderRecord | null> {
  const id = uuidSchema.parse(orderId);
  const res = await exec.query<SwapOrderRow>(
    'SELECT * FROM swap_orders WHERE order_id = $1 FOR UPDATE',
    [id],
  );
  return res.rows[0] ? mapSwapOrderRow(res.rows[0]) : null;
}

export interface UpdateSwapOrderStatusInput {
  status: SwapOrderStatus;
  encryptedPreimage?: string | null;
  lightningInvoice?: string | null;
  fiberInvoice?: string | null;
  feeSats?: bigint | string;
  lndRef?: string | null;
}

export async function updateSwapOrderStatus(
  exec: QueryExecutor,
  orderId: string,
  patch: UpdateSwapOrderStatusInput,
): Promise<SwapOrderRecord | null> {
  const id = uuidSchema.parse(orderId);
  const updates: Array<[string, unknown, string?]> = [
    ['status', swapOrderStatusSchema.parse(patch.status)],
  ];

  if (patch.encryptedPreimage !== undefined) {
    updates.push(['encrypted_preimage', patch.encryptedPreimage]);
  }
  if (patch.lightningInvoice !== undefined) {
    updates.push(['lightning_invoice', patch.lightningInvoice]);
  }
  if (patch.fiberInvoice !== undefined) {
    updates.push(['fiber_invoice', patch.fiberInvoice]);
  }
  if (patch.feeSats !== undefined) {
    updates.push(['fee_sats', parseNonNegativeInt64(patch.feeSats, 'feeSats').toString(10)]);
  }
  if (patch.lndRef !== undefined) {
    updates.push(['lnd_ref', patch.lndRef]);
  }

  const { setSql, values } = buildUpdateClause(updates);
  values.push(id);
  const res = await exec.query<SwapOrderRow>(
    `
      UPDATE swap_orders
      SET ${setSql}, updated_at = NOW()
      WHERE order_id = $${values.length}
      RETURNING *
    `,
    values,
  );
  return res.rows[0] ? mapSwapOrderRow(res.rows[0]) : null;
}

// ============================================================================
// Verification Events
// ============================================================================

export interface InsertVerificationEventInput {
  id?: string;
  orderId: string;
  paymentHash?: string | null;
  observedStatus?: string | null;
  verdict: VerificationVerdict;
  reason?: string | null;
  rawInvoice?: Record<string, unknown> | null;
}

export async function insertVerificationEvent(
  exec: QueryExecutor,
  input: InsertVerificationEventInput,
): Promise<VerificationEventRecord> {
  const id = input.id !== undefined ? uuidSchema.parse(input.id) : null;
  const orderId = uuidSchema.parse(input.orderId);
  const verdict = verificationVerdictSchema.parse(input.verdict);

  const res = await exec.query<VerificationEventRow>(
    `
      INSERT INTO verification_events (
        id,
        order_id,
        payment_hash,
        observed_status,
        verdict,
        reason,
        raw_invoice
      )
      VALUES (
        COALESCE($1::uuid, gen_random_uuid()),
        $2,
        $3,
        $4,
        $5,
        $6,
        $7::jsonb
      )
      RETURNING *
    `,
    [
      id,
      orderId,
      input.paymentHash ?? null,
      input.observedStatus ?? null,
      verdict,
      input.reason ?? null,
      input.rawInvoice ? JSON.stringify(input.rawInvoice) : null,
    ],
  );
  return mapVerificationEventRow(res.rows[0]);
}

export async function listVerificationEventsByOrder(
  exec: QueryExecutor,
  orderId: string,
  options?: { limit?: number; offset?: number },
): Promise<VerificationEventRecord[]> {
  const id = uuidSchema.parse(orderId);
  const { limit, offset } = normalizePagination(options);
  const res = await exec.query<VerificationEventRow>(
    `
      SELECT *
      FROM verification_events
      WHERE order_id = $1
      ORDER BY checked_at DESC, id DESC
      LIMIT $2 OFFSET $3
    `,
    [id, limit, offset],
  );
  return res.rows.map(mapVerificationEventRow);
}

// ============================================================================
// Users
// ============================================================================

export interface CreateUserInput {
  id?: string;
  role?: UserRole;
  displayName?: string | null;
  walletAddress: string;
  walletPubkey?: string | null;
  walletType?: WalletType | null;
  evmAddress?: string | null;
  walletProvider?: string | null;
  walletConnected?: boolean;
}

export async function createUser(exec: QueryExecutor, input: CreateUserInput): Promise<UserRecord> {
  const id = input.id !== undefined ? uuidSchema.parse(input.id) : null;
  const role = userRoleSchema.parse(input.role ?? 'BOTH');
  const displayName = input.displayName?.trim() || null;
  const walletAddress = nonEmptyTextSchema.parse(input.walletAddress);
  const walletPubkey = input.walletPubkey?.trim() || null;
  const walletType =
    input.walletType !== undefined && input.walletType !== null
      ? walletTypeSchema.parse(input.walletType)
      : 'CKB_NATIVE';
  const evmAddress = input.evmAddress?.trim().toLowerCase() || null;
  const walletProvider = input.walletProvider?.trim() || null;
  const walletConnected = Boolean(input.walletConnected ?? true);

  const res = await exec.query<UserRow>(
    `
      INSERT INTO users (
        id,
        email,
        password_hash,
        role,
        display_name,
        wallet_address,
        wallet_pubkey,
        encrypted_wallet_key,
        wallet_type,
        evm_address,
        wallet_provider,
        wallet_connected
      )
      VALUES (
        COALESCE($1::uuid, gen_random_uuid()),
        NULL,
        NULL,
        $2,
        $3,
        $4,
        $5,
        NULL,
        $6,
        $7,
        $8,
        $9
      )
      RETURNING *
    `,
    [
      id,
      role,
      displayName,
      walletAddress,
      walletPubkey,
      walletType,
      evmAddress,
      walletProvider,
      walletConnected,
    ],
  );
  return mapUserRow(res.rows[0]);
}

export async function getUserById(exec: QueryExecutor, userId: string): Promise<UserRecord | null> {
  const id = uuidSchema.parse(userId);
  const res = await exec.query<UserRow>('SELECT * FROM users WHERE id = $1', [id]);
  return res.rows[0] ? mapUserRow(res.rows[0]) : null;
}

export async function getUserByWalletAddress(
  exec: QueryExecutor,
  walletAddress: string,
): Promise<UserRecord | null> {
  const cleanAddress = nonEmptyTextSchema.parse(walletAddress);
  const res = await exec.query<UserRow>('SELECT * FROM users WHERE wallet_address = $1', [
    cleanAddress,
  ]);
  return res.rows[0] ? mapUserRow(res.rows[0]) : null;
}

export interface UpdateUserWalletInput {
  walletAddress?: string | null;
  walletPubkey?: string | null;
  walletType?: WalletType | null;
  evmAddress?: string | null;
  walletProvider?: string | null;
  walletConnected?: boolean;
}

export async function updateUserWallet(
  exec: QueryExecutor,
  userId: string,
  patch: UpdateUserWalletInput,
): Promise<UserRecord | null> {
  const id = uuidSchema.parse(userId);
  const updates: Array<[string, unknown, string?]> = [];
  if (patch.walletAddress !== undefined) {
    updates.push(['wallet_address', patch.walletAddress ? nonEmptyTextSchema.parse(patch.walletAddress) : null]);
  }
  if (patch.walletPubkey !== undefined) {
    updates.push(['wallet_pubkey', patch.walletPubkey ? nonEmptyTextSchema.parse(patch.walletPubkey) : null]);
  }
  if (patch.walletType !== undefined) {
    updates.push(['wallet_type', patch.walletType ? walletTypeSchema.parse(patch.walletType) : null]);
  }
  if (patch.evmAddress !== undefined) {
    updates.push(['evm_address', patch.evmAddress ? patch.evmAddress.trim().toLowerCase() : null]);
  }
  if (patch.walletProvider !== undefined) {
    updates.push(['wallet_provider', patch.walletProvider ? patch.walletProvider.trim() : null]);
  }
  if (patch.walletConnected !== undefined) {
    updates.push(['wallet_connected', Boolean(patch.walletConnected)]);
  }
  if (updates.length === 0) {
    return getUserById(exec, id);
  }
  const { setSql, values } = buildUpdateClause(updates);
  values.push(id);
  const res = await exec.query<UserRow>(
    `
      UPDATE users
      SET ${setSql}, updated_at = NOW()
      WHERE id = $${values.length}
      RETURNING *
    `,
    values,
  );
  return res.rows[0] ? mapUserRow(res.rows[0]) : null;
}

// ============================================================================
// Sessions
// ============================================================================

export interface CreateSessionInput {
  id?: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date | string;
}

export async function createSession(
  exec: QueryExecutor,
  input: CreateSessionInput,
): Promise<SessionRecord> {
  const id = input.id !== undefined ? uuidSchema.parse(input.id) : null;
  const userId = uuidSchema.parse(input.userId);
  const tokenHash = nonEmptyTextSchema.parse(input.tokenHash);
  const expiresAt = input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
  if (Number.isNaN(expiresAt.getTime())) {
    throw new RangeError('expiresAt must be a valid Date or ISO timestamp');
  }
  const res = await exec.query<SessionRow>(
    `
      INSERT INTO sessions (id, user_id, token_hash, expires_at)
      VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4)
      RETURNING *
    `,
    [id, userId, tokenHash, expiresAt],
  );
  return mapSessionRow(res.rows[0]);
}

export async function getSessionByTokenHash(
  exec: QueryExecutor,
  tokenHash: string,
): Promise<SessionRecord | null> {
  const cleanHash = nonEmptyTextSchema.parse(tokenHash);
  const res = await exec.query<SessionRow>(
    'SELECT * FROM sessions WHERE token_hash = $1 AND expires_at > NOW()',
    [cleanHash],
  );
  return res.rows[0] ? mapSessionRow(res.rows[0]) : null;
}

export async function deleteSessionByTokenHash(
  exec: QueryExecutor,
  tokenHash: string,
): Promise<boolean> {
  const cleanHash = nonEmptyTextSchema.parse(tokenHash);
  const res = await exec.query('DELETE FROM sessions WHERE token_hash = $1', [cleanHash]);
  return (res.rowCount ?? 0) > 0;
}

// ============================================================================
// Payment Links
// ============================================================================

export interface CreatePaymentLinkInput {
  id?: string;
  merchantId: string;
  slug: string;
  title: string;
  description?: string | null;
  amountNgnKobo?: bigint | string | null;
  assetSymbol: string;
  defaultRail?: OrderRail;
  active?: boolean;
  successUrl?: string | null;
}

export async function createPaymentLink(
  exec: QueryExecutor,
  input: CreatePaymentLinkInput,
): Promise<PaymentLinkRecord> {
  const id = input.id !== undefined ? uuidSchema.parse(input.id) : null;
  const merchantId = uuidSchema.parse(input.merchantId);
  const slug = slugSchema.parse(input.slug.trim().toLowerCase());
  const title = nonEmptyTextSchema.parse(input.title);
  const description = input.description?.trim() || null;
  const amountNgnKobo =
    input.amountNgnKobo !== undefined && input.amountNgnKobo !== null
      ? parsePositiveInt64(input.amountNgnKobo, 'amountNgnKobo').toString(10)
      : null;
  const assetSymbol = nonEmptyTextSchema.parse(input.assetSymbol);
  const defaultRail = orderRailSchema.parse(input.defaultRail ?? 'FIBER');
  const active = input.active ?? true;
  const successUrl = input.successUrl?.trim() || null;

  const res = await exec.query<PaymentLinkRow>(
    `
      INSERT INTO payment_links (
        id,
        merchant_id,
        slug,
        title,
        description,
        amount_ngn_kobo,
        asset_symbol,
        default_rail,
        active,
        success_url
      )
      VALUES (
        COALESCE($1::uuid, gen_random_uuid()),
        $2,
        $3,
        $4,
        $5,
        $6,
        $7,
        $8,
        $9,
        $10
      )
      RETURNING *
    `,
    [
      id,
      merchantId,
      slug,
      title,
      description,
      amountNgnKobo,
      assetSymbol,
      defaultRail,
      active,
      successUrl,
    ],
  );
  return mapPaymentLinkRow(res.rows[0]);
}

export async function getPaymentLinkById(
  exec: QueryExecutor,
  linkId: string,
): Promise<PaymentLinkRecord | null> {
  const id = uuidSchema.parse(linkId);
  const res = await exec.query<PaymentLinkRow>('SELECT * FROM payment_links WHERE id = $1', [id]);
  return res.rows[0] ? mapPaymentLinkRow(res.rows[0]) : null;
}

export async function getPaymentLinkBySlug(
  exec: QueryExecutor,
  slug: string,
): Promise<PaymentLinkRecord | null> {
  const cleanSlug = slugSchema.parse(slug.trim().toLowerCase());
  const res = await exec.query<PaymentLinkRow>(
    'SELECT * FROM payment_links WHERE slug = $1',
    [cleanSlug],
  );
  return res.rows[0] ? mapPaymentLinkRow(res.rows[0]) : null;
}

export async function listPaymentLinksByMerchant(
  exec: QueryExecutor,
  merchantId: string,
  options?: { limit?: number; offset?: number },
): Promise<PaymentLinkRecord[]> {
  const mId = uuidSchema.parse(merchantId);
  const { limit, offset } = normalizePagination(options);
  const res = await exec.query<PaymentLinkRow>(
    `
      SELECT *
      FROM payment_links
      WHERE merchant_id = $1
      ORDER BY created_at DESC
      LIMIT $2 OFFSET $3
    `,
    [mId, limit, offset],
  );
  return res.rows.map(mapPaymentLinkRow);
}

export interface UpdatePaymentLinkInput {
  title?: string;
  description?: string | null;
  amountNgnKobo?: bigint | string | null;
  assetSymbol?: string;
  defaultRail?: OrderRail;
  active?: boolean;
  successUrl?: string | null;
}

export async function updatePaymentLink(
  exec: QueryExecutor,
  slug: string,
  patch: UpdatePaymentLinkInput,
): Promise<PaymentLinkRecord | null> {
  const cleanSlug = slugSchema.parse(slug.trim().toLowerCase());
  const updates: Array<[string, unknown, string?]> = [];
  if (patch.title !== undefined) {
    updates.push(['title', nonEmptyTextSchema.parse(patch.title)]);
  }
  if (patch.description !== undefined) {
    updates.push(['description', patch.description?.trim() || null]);
  }
  if (patch.amountNgnKobo !== undefined) {
    updates.push([
      'amount_ngn_kobo',
      patch.amountNgnKobo === null
        ? null
        : parsePositiveInt64(patch.amountNgnKobo, 'amountNgnKobo').toString(10),
    ]);
  }
  if (patch.assetSymbol !== undefined) {
    updates.push(['asset_symbol', nonEmptyTextSchema.parse(patch.assetSymbol)]);
  }
  if (patch.defaultRail !== undefined) {
    updates.push(['default_rail', orderRailSchema.parse(patch.defaultRail)]);
  }
  if (patch.active !== undefined) {
    updates.push(['active', Boolean(patch.active)]);
  }
  if (patch.successUrl !== undefined) {
    updates.push(['success_url', patch.successUrl?.trim() || null]);
  }
  if (updates.length === 0) {
    return getPaymentLinkBySlug(exec, cleanSlug);
  }
  const { setSql, values } = buildUpdateClause(updates);
  values.push(cleanSlug);
  const res = await exec.query<PaymentLinkRow>(
    `
      UPDATE payment_links
      SET ${setSql}, updated_at = NOW()
      WHERE slug = $${values.length}
      RETURNING *
    `,
    values,
  );
  return res.rows[0] ? mapPaymentLinkRow(res.rows[0]) : null;
}

// ============================================================================
// Auth Challenges (Single-Use Wallet Signature Nonces)
// ============================================================================

export interface AuthChallengeRecord {
  nonce: string;
  walletAddress: string;
  walletType: WalletType;
  message: string;
  origin: string | null;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}

interface AuthChallengeRow {
  nonce: string;
  wallet_address: string;
  wallet_type: WalletType;
  message: string;
  origin: string | null;
  expires_at: Date;
  consumed_at: Date | null;
  created_at: Date;
}

function mapAuthChallengeRow(row: AuthChallengeRow): AuthChallengeRecord {
  return {
    nonce: row.nonce,
    walletAddress: row.wallet_address,
    walletType: row.wallet_type,
    message: row.message,
    origin: row.origin,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
  };
}

export interface CreateAuthChallengeInput {
  nonce: string;
  walletAddress: string;
  walletType: WalletType;
  message: string;
  origin?: string | null;
  expiresAt: Date;
}

export async function createAuthChallenge(
  exec: QueryExecutor,
  input: CreateAuthChallengeInput,
): Promise<AuthChallengeRecord> {
  const nonce = nonEmptyTextSchema.parse(input.nonce);
  const walletAddress = nonEmptyTextSchema.parse(input.walletAddress);
  const walletType = walletTypeSchema.parse(input.walletType);
  const message = nonEmptyTextSchema.parse(input.message);
  const res = await exec.query<AuthChallengeRow>(
    `
      INSERT INTO auth_challenges (
        nonce, wallet_address, wallet_type, message, origin, expires_at
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `,
    [nonce, walletAddress, walletType, message, input.origin?.trim() || null, input.expiresAt],
  );
  return mapAuthChallengeRow(res.rows[0]);
}

export async function consumeAuthChallenge(
  exec: QueryExecutor,
  input: { nonce: string; walletAddress: string; walletType: WalletType },
): Promise<AuthChallengeRecord | null> {
  const nonce = nonEmptyTextSchema.parse(input.nonce);
  const walletAddress = nonEmptyTextSchema.parse(input.walletAddress);
  const walletType = walletTypeSchema.parse(input.walletType);
  const res = await exec.query<AuthChallengeRow>(
    `
      UPDATE auth_challenges
      SET consumed_at = NOW()
      WHERE nonce = $1
        AND wallet_address = $2
        AND wallet_type = $3
        AND consumed_at IS NULL
        AND expires_at > NOW()
      RETURNING *
    `,
    [nonce, walletAddress, walletType],
  );
  return res.rows[0] ? mapAuthChallengeRow(res.rows[0]) : null;
}

export async function purgeExpiredAuthChallenges(exec: QueryExecutor): Promise<number> {
  const res = await exec.query(
    `
      DELETE FROM auth_challenges
      WHERE expires_at < NOW() - INTERVAL '1 hour'
         OR consumed_at < NOW() - INTERVAL '1 hour'
    `,
  );
  return res.rowCount ?? 0;
}
