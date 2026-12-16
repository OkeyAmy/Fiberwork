import { z } from "zod";

export type HexString = `0x${string}`;

/** Compressed secp256k1 public key hex string without `0x` prefix (66 hex chars). */
export type Pubkey = string;

export type Currency = "Fibb" | "Fibt" | "Fibd";
export type HashAlgorithm = "ckb_hash" | "sha256";
export type HashType = "data" | "type" | "data1" | "data2";
export type DepType = "code" | "dep_group";

export const MAX_UINT64 = 0xffffffffffffffffn;
export const MAX_UINT128 = 0xffffffffffffffffffffffffffffffffn;

export const HexStringSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]*$/, "Expected 0x-prefixed hex string")
  .transform((v) => v.toLowerCase() as HexString);

export const Bytes32HexSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, "Expected 32-byte 0x-prefixed hex string")
  .transform((v) => v.toLowerCase() as HexString);

export const PubkeySchema = z
  .string()
  .regex(/^(02|03)[0-9a-fA-F]{64}$/, "Expected 33-byte compressed secp256k1 pubkey without 0x")
  .transform((v) => v.toLowerCase());

export const HashTypeSchema = z.enum(["data", "type", "data1", "data2"]);

export const ScriptSchema = z.object({
  code_hash: Bytes32HexSchema,
  hash_type: HashTypeSchema,
  args: HexStringSchema,
});

export interface Script {
  code_hash: HexString;
  hash_type: HashType;
  args: HexString;
}

export interface OutPoint {
  tx_hash: HexString;
  index: HexString;
}

export interface UdtCellDep {
  out_point: OutPoint;
  dep_type: DepType;
}

export interface UdtDep {
  cell_dep?: UdtCellDep;
  type_id?: Script;
}

export interface UdtArgInfo {
  name: string;
  script: Script;
  auto_accept_amount?: HexString;
  cell_deps: UdtDep[];
}

export type UdtCfgInfos = UdtArgInfo[];

export interface NodeInfoResult {
  version: string;
  commit_hash: string;
  pubkey: Pubkey;
  features?: string[];
  node_name?: string | null;
  addresses: string[];
  chain_hash: HexString;
  open_channel_auto_accept_min_ckb_funding_amount: HexString;
  auto_accept_channel_ckb_funding_amount: HexString;
  default_funding_lock_script: Script;
  tlc_expiry_delta: HexString;
  tlc_min_value: HexString;
  tlc_fee_proportional_millionths: HexString;
  channel_count: HexString;
  pending_channel_count: HexString;
  peers_count: HexString;
  synced_to_graph?: boolean | null;
  udt_cfg_infos: UdtCfgInfos;
}

export type CkbInvoiceStatus = "Open" | "Cancelled" | "Expired" | "Received" | "Paid";

export interface NewInvoiceParams {
  amount: HexString;
  description?: string;
  currency: Currency;
  payment_preimage?: HexString;
  payment_hash?: HexString;
  expiry?: HexString;
  fallback_address?: string;
  final_expiry_delta?: HexString;
  udt_type_script?: Script;
  hash_algorithm?: HashAlgorithm;
  allow_mpp?: boolean;
  allow_trampoline_routing?: boolean;
}

/**
 * fnn v0.11.0-rc2 JSON-RPC serializes invoice attrs in snake_case, whereas
 * @nervosnetwork/fiber-js TypeScript declarations list PascalCase keys.
 * Union supports both live fnn v0.11.0-rc2 RPC and browser WASM types.
 */
export type InvoiceAttribute =
  | { final_htlc_minimum_expiry_delta: HexString }
  | { FinalHtlcMinimumExpiryDelta: HexString }
  | { expiry_time: HexString }
  | { ExpiryTime: HexString }
  | { description: string }
  | { Description: string }
  | { fallback_addr: string }
  | { FallbackAddr: string }
  | { udt_script: HexString }
  | { UdtScript: HexString }
  | { payee_public_key: Pubkey }
  | { PayeePublicKey: Pubkey }
  | { hash_algorithm: HashAlgorithm | number }
  | { HashAlgorithm: HashAlgorithm | number }
  | { feature: string[] | HexString }
  | { Feature: string[] | HexString }
  | { payment_secret: HexString }
  | { PaymentSecret: HexString }
  | { trampoline_route_hint: Pubkey }
  | { TrampolineRouteHint: Pubkey };

export interface InvoiceData {
  timestamp: HexString;
  payment_hash: HexString;
  attrs: InvoiceAttribute[];
}

export interface CkbInvoice {
  currency: Currency;
  amount?: HexString;
  signature?: string;
  data: InvoiceData;
}

export interface InvoiceResult {
  invoice_address: string;
  invoice: CkbInvoice;
}

export interface ParseInvoiceParams {
  invoice: string;
}

export interface ParseInvoiceResult {
  invoice: CkbInvoice;
}

export interface InvoiceParams {
  payment_hash: HexString;
  tenant_id?: string;
}

export interface GetInvoiceResult {
  invoice_address: string;
  invoice: CkbInvoice;
  status: CkbInvoiceStatus;
}

export interface SettleInvoiceParams {
  payment_hash: HexString;
  payment_preimage: HexString;
}

export type SettleInvoiceResult = GetInvoiceResult | null;

export type PaymentSessionStatus = "Created" | "Inflight" | "Success" | "Failed";

export type PaymentCustomRecords = Record<HexString, HexString>;

export interface SessionRouteNode {
  pubkey: Pubkey;
  amount: HexString;
  channel_outpoint: HexString;
}

export interface HopHint {
  pubkey: Pubkey;
  channel_outpoint: HexString;
  fee_rate: HexString;
  tlc_expiry_delta: HexString;
}

export interface SendPaymentParams {
  target_pubkey?: Pubkey;
  amount?: HexString;
  payment_hash?: HexString;
  final_tlc_expiry_delta?: HexString;
  tlc_expiry_limit?: HexString;
  invoice?: string;
  timeout?: HexString;
  max_fee_amount?: HexString;
  max_fee_rate?: HexString;
  max_parts?: HexString;
  trampoline_hops?: Pubkey[];
  keysend?: boolean;
  udt_type_script?: Script;
  allow_self_payment?: boolean;
  custom_records?: PaymentCustomRecords;
  hop_hints?: HopHint[];
  dry_run?: boolean;
}

export interface GetPaymentParams {
  payment_hash: HexString;
  tenant_id?: string;
}

export interface GetPaymentResult {
  payment_hash: HexString;
  status: PaymentSessionStatus;
  created_at: HexString;
  last_updated_at: HexString;
  failed_error?: string;
  fee: HexString;
  custom_records?: PaymentCustomRecords;
  router?: SessionRouteNode[];
}

export interface ListChannelsParams {
  pubkey?: Pubkey;
  include_closed?: boolean;
}

export interface ChannelState {
  state_name: string;
  state_flags?: string | string[];
}

export interface Channel {
  channel_id: HexString;
  is_public: boolean;
  channel_outpoint: HexString;
  pubkey: Pubkey;
  funding_udt_type_script?: Script;
  state: ChannelState;
  local_balance: HexString;
  offered_tlc_balance: HexString;
  remote_balance: HexString;
  received_tlc_balance: HexString;
  latest_commitment_transaction_hash?: HexString;
  created_at: HexString;
  enabled: boolean;
  tlc_expiry_delta: HexString;
  tlc_fee_proportional_millionths: HexString;
  shutdown_transaction_hash?: HexString;
}

export interface ListChannelsResult {
  channels: Channel[];
}

export type TransportType = "tcp" | "ws" | "wss";

export interface ConnectPeerParams {
  address?: string;
  pubkey?: Pubkey;
  save?: boolean;
  addr_type?: TransportType;
}

export interface DisconnectPeerParams {
  pubkey: Pubkey;
}

export interface PeerInfo {
  pubkey: Pubkey;
  address: string;
}

export interface ListPeerResult {
  peers: PeerInfo[];
}

export interface OpenChannelParams {
  pubkey: Pubkey;
  funding_amount: HexString;
  public?: boolean;
  funding_udt_type_script?: Script;
  shutdown_script?: Script;
  commitment_delay_epoch?: HexString;
  commitment_fee_rate?: HexString;
  funding_fee_rate?: HexString;
  tlc_expiry_delta?: HexString;
  tlc_min_value?: HexString;
  tlc_fee_proportional_millionths?: HexString;
  max_tlc_value_in_flight?: HexString;
  max_tlc_number_in_flight?: HexString;
}

export interface OpenChannelResult {
  temporary_channel_id: HexString;
}

export interface AcceptChannelParams {
  temporary_channel_id: HexString;
  funding_amount: HexString;
  shutdown_script?: Script;
  max_tlc_value_in_flight?: HexString;
  max_tlc_number_in_flight?: HexString;
  tlc_min_value?: HexString;
  tlc_fee_proportional_millionths?: HexString;
  tlc_expiry_delta?: HexString;
}

export interface AcceptChannelResult {
  channel_id: HexString;
}

export interface ShutdownChannelParams {
  channel_id: HexString;
  close_script?: Script;
  fee_rate?: HexString;
  force?: boolean;
}

export interface ReceiveBtcParams {
  fiber_pay_req: string;
}

export interface SendBtcParams {
  btc_pay_req: string;
  currency: Currency;
}

export interface GetCchOrderParams {
  payment_hash: HexString;
}

export type CchOrderStatus =
  | "Pending"
  | "IncomingAccepted"
  | "OutgoingInFlight"
  | "OutgoingSucceeded"
  | "Settled"
  | "Failed"
  | string;

export interface CchOrderResult {
  payment_hash: HexString;
  status: CchOrderStatus;
  incoming_invoice?: string;
  outgoing_pay_req?: string;
  amount_sats?: HexString;
  fee_sats?: HexString;
  created_at?: HexString;
  expires_at?: HexString;
  [key: string]: unknown;
}

export function normalizeHex(value: string): HexString {
  return HexStringSchema.parse(value);
}

export function normalizePubkey(pubkey: string): Pubkey {
  return PubkeySchema.parse(pubkey);
}

function parseNonNegativeInt(value: bigint | number | string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new RangeError("Unsigned integer cannot be negative");
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`Unsafe or negative number: ${value}`);
    }
    return BigInt(value);
  }
  const trimmed = value.trim();
  if (/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(trimmed)) {
    const parsed = BigInt(trimmed);
    if (parsed < 0n) {
      throw new RangeError("Unsigned integer cannot be negative");
    }
    return parsed;
  }
  throw new TypeError(`Invalid unsigned integer string: ${value}`);
}

export function encodeU128Hex(value: bigint | number | string): HexString {
  const n = parseNonNegativeInt(value);
  if (n > MAX_UINT128) {
    throw new RangeError(`Value exceeds uint128 max: ${n.toString()}`);
  }
  return `0x${n.toString(16)}`;
}

export function decodeU128Hex(hex: string): bigint {
  const trimmed = hex.trim();
  if (!/^0x[0-9a-fA-F]+$/.test(trimmed)) {
    throw new TypeError(`Invalid uint128 hex string: ${hex}`);
  }
  const n = BigInt(trimmed);
  if (n < 0n || n > MAX_UINT128) {
    throw new RangeError(`Hex value outside uint128 bounds: ${hex}`);
  }
  return n;
}

export function encodeU64Hex(value: bigint | number | string): HexString {
  const n = parseNonNegativeInt(value);
  if (n > MAX_UINT64) {
    throw new RangeError(`Value exceeds uint64 max: ${n.toString()}`);
  }
  return `0x${n.toString(16)}`;
}

export function decodeU64Hex(hex: string): bigint {
  const trimmed = hex.trim();
  if (!/^0x[0-9a-fA-F]+$/.test(trimmed)) {
    throw new TypeError(`Invalid uint64 hex string: ${hex}`);
  }
  const n = BigInt(trimmed);
  if (n < 0n || n > MAX_UINT64) {
    throw new RangeError(`Hex value outside uint64 bounds: ${hex}`);
  }
  return n;
}
