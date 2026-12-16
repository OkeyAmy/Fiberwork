import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import {
  createSwapOrder,
  findOrderForUpdate,
  findSwapOrderByOrderIdForUpdate,
  getOrderById,
  getSwapOrderByOrderId,
  parseNonNegativeInt64,
  parsePositiveInt64,
  updateOrderStatus,
  updateSwapOrderStatus,
  withTransaction,
  type Pool,
  type SwapOrderRecord,
} from '@fiberpay/db';
import {
  encodeU128Hex,
  encodeU64Hex,
  FiberRpcClient,
  type Currency,
  type HexString,
  type Script,
} from '@fiberpay/fiber-client';

const HEX32_OPTIONAL_0X_RE = /^(?:0x)?([0-9a-fA-F]{64})$/;
const ENCRYPTED_PAYLOAD_RE = /^v1:([0-9a-f]{24}):([0-9a-f]{32}):([0-9a-f]{64})$/;
const PREIMAGE_SCRYPT_SALT = 'fiberpay-swap-preimage-aes256gcm-v1';
const TESTNET_GENESIS_HASH = '0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606';
const MAINNET_GENESIS_HASH = '0x92b197aa1fba0f63633922c61c92375c9c074a93e85963554f5499fe1450d0e5';

export const MIN_SWAP_SPREAD_BPS = 30;
export const MAX_SWAP_SPREAD_BPS = 50;

export type SwapHubMode = 'HOLD_INVOICE_LND' | 'FNN_CCH';
export type LndInvoiceState = 'OPEN' | 'SETTLED' | 'CANCELED' | 'ACCEPTED';

export class LndRestError extends Error {
  readonly statusCode: number;
  readonly method: string;
  readonly path: string;
  readonly body: string;

  constructor(method: string, path: string, statusCode: number, message: string, body = '') {
    super(`LND REST ${method} ${path} failed (${statusCode}): ${message}`);
    this.name = 'LndRestError';
    this.method = method;
    this.path = path;
    this.statusCode = statusCode;
    this.body = body;
  }
}

export interface LndRestClientConfig {
  restUrl?: string;
  macaroonHex?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface LndGetInfoResult {
  version: string;
  commit_hash?: string;
  identity_pubkey: string;
  alias: string;
  num_pending_channels: number;
  num_active_channels: number;
  num_inactive_channels: number;
  num_peers: number;
  block_height: number;
  block_hash?: string;
  synced_to_chain: boolean;
  synced_to_graph?: boolean;
  chains?: Array<{ chain: string; network: string }>;
}

export interface LndChannel {
  active: boolean;
  remote_pubkey: string;
  channel_point: string;
  chan_id: string;
  capacity: string;
  local_balance: string;
  remote_balance: string;
  unsettled_balance?: string;
  total_satoshis_sent?: string;
  total_satoshis_received?: string;
}

export interface LndListChannelsResult {
  channels: LndChannel[];
}

export interface AddHoldInvoiceParams {
  hashBase64?: string;
  hashHex?: string;
  valueSats: bigint | number | string;
  expirySeconds?: bigint | number | string;
  memo?: string;
  cltvExpiry?: bigint | number | string;
}

export interface AddHoldInvoiceResult {
  paymentRequest: string;
  addIndex: string;
  paymentAddr?: string;
}

export interface LndInvoiceLookupResult {
  state: LndInvoiceState;
  rHashHex: HexString;
  rHashBase64: string;
  paymentRequest: string;
  addIndex: string;
  settleIndex: string;
  valueSats: bigint;
  amtPaidSats: bigint;
  settled: boolean;
  memo: string;
  expirySeconds: bigint;
  raw: Record<string, unknown>;
}

export interface SendPaymentSyncParams {
  paymentRequest: string;
  feeLimitSat?: bigint | number | string;
  timeoutSeconds?: number;
}

export interface LndSendPaymentResult {
  status: 'SUCCEEDED' | 'FAILED' | 'IN_FLIGHT' | string;
  paymentHash: HexString;
  paymentPreimage: HexString | null;
  valueSat: bigint;
  feeSat: bigint;
  failureReason: string | null;
  raw: Record<string, unknown>;
}

function normalizeBytes32Hex(value: string, fieldName: string): HexString {
  const match = HEX32_OPTIONAL_0X_RE.exec(value.trim());
  if (!match) {
    throw new RangeError(`${fieldName} must be a 32-byte hex string`);
  }
  return `0x${match[1].toLowerCase()}` as HexString;
}

function bytes32HexToBuffer(value: string, fieldName: string): Buffer {
  const normalized = normalizeBytes32Hex(value, fieldName);
  return Buffer.from(normalized.slice(2), 'hex');
}

function resolveHashBase64(params: { hashBase64?: string; hashHex?: string }): string {
  const hasB64 = params.hashBase64 !== undefined && params.hashBase64.trim() !== '';
  const hasHex = params.hashHex !== undefined && params.hashHex.trim() !== '';
  if (!hasB64 && !hasHex) {
    throw new RangeError('Either hashBase64 or hashHex is required');
  }

  let bufFromB64: Buffer | null = null;
  if (hasB64) {
    bufFromB64 = Buffer.from(params.hashBase64!.trim(), 'base64');
    if (bufFromB64.length !== 32) {
      throw new RangeError('hashBase64 must decode to exactly 32 bytes');
    }
  }

  let bufFromHex: Buffer | null = null;
  if (hasHex) {
    bufFromHex = bytes32HexToBuffer(params.hashHex!, 'hashHex');
  }

  if (bufFromB64 && bufFromHex && !bufFromB64.equals(bufFromHex)) {
    throw new RangeError('hashBase64 and hashHex do not match');
  }

  return (bufFromHex ?? bufFromB64!).toString('base64');
}

export function computePaymentHash(preimageHex: string): HexString {
  const preimageBytes = bytes32HexToBuffer(preimageHex, 'preimage');
  return `0x${createHash('sha256').update(preimageBytes).digest('hex')}` as HexString;
}

export function verifyPreimageMatchesHash(preimageHex: string, paymentHashHex: string): boolean {
  const expected = bytes32HexToBuffer(paymentHashHex, 'paymentHash');
  const actual = createHash('sha256')
    .update(bytes32HexToBuffer(preimageHex, 'preimage'))
    .digest();
  return timingSafeEqual(actual, expected);
}

const derivedKeyCache = new Map<string, Buffer>();

export function deriveSwapPreimageKey(secret: string): Buffer {
  if (typeof secret !== 'string' || secret.trim().length < 8) {
    throw new Error('SWAP_PREIMAGE_SECRET must be at least 8 characters');
  }
  const cached = derivedKeyCache.get(secret);
  if (cached) {
    return cached;
  }
  const key = scryptSync(secret, PREIMAGE_SCRYPT_SALT, 32);
  derivedKeyCache.set(secret, key);
  return key;
}

/**
 * Encrypts a 32-byte hex preimage using AES-256-GCM.
 * Never persists or returns plaintext preimage material in the envelope.
 */
export function encryptPreimage(preimageHex: string, secret: string): string {
  const plain = bytes32HexToBuffer(preimageHex, 'preimage');
  const key = deriveSwapPreimageKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts an AES-256-GCM preimage envelope and verifies its authentication tag.
 */
export function decryptPreimage(encryptedPayload: string, secret: string): HexString {
  const match = ENCRYPTED_PAYLOAD_RE.exec(encryptedPayload.trim());
  if (!match) {
    throw new Error('Malformed encrypted preimage envelope');
  }
  const [, ivHex, tagHex, cipherHex] = match;
  const key = deriveSwapPreimageKey(secret);
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const ciphertext = Buffer.from(cipherHex, 'hex');

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (plain.length !== 32) {
    throw new Error('Decrypted preimage has invalid length');
  }
  return `0x${plain.toString('hex')}` as HexString;
}

function assertValidSpreadBps(spreadBps: number): number {
  if (
    !Number.isInteger(spreadBps) ||
    spreadBps < MIN_SWAP_SPREAD_BPS ||
    spreadBps > MAX_SWAP_SPREAD_BPS
  ) {
    throw new RangeError(
      `Lightning swap spreadBps must be an integer in [${MIN_SWAP_SPREAD_BPS}, ${MAX_SWAP_SPREAD_BPS}] (received ${spreadBps})`,
    );
  }
  return spreadBps;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export class LndRestClient {
  readonly restUrl: string;
  private readonly macaroonHex?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: LndRestClientConfig = {}) {
    const rawUrl =
      config.restUrl ??
      process.env.LND_HUB_REST_URL ??
      process.env.LND_REST_URL ??
      'http://127.0.0.1:18080';
    this.restUrl = rawUrl.replace(/\/+$/, '');
    const mac = config.macaroonHex?.trim();
    this.macaroonHex = mac && mac.length > 0 ? mac : undefined;
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Fetch implementation is required for LndRestClient');
    }
  }

  private buildHeaders(hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (hasBody) {
      headers['content-type'] = 'application/json';
    }
    if (this.macaroonHex) {
      headers['Grpc-Metadata-macaroon'] = this.macaroonHex;
    }
    return headers;
  }

  private async requestJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    timeoutMs: number = this.timeoutMs,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const url = `${this.restUrl}${path}`;

    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: this.buildHeaders(body !== undefined),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const rawText = await response.text();
      if (!response.ok) {
        let message = response.statusText;
        try {
          const parsedErr = JSON.parse(rawText) as { message?: string; error?: string };
          message = parsedErr.message ?? parsedErr.error ?? (rawText || response.statusText);
        } catch {
          if (rawText) {
            message = rawText;
          }
        }
        throw new LndRestError(method, path, response.status, message, rawText);
      }

      if (!rawText.trim()) {
        return {} as T;
      }
      return JSON.parse(rawText) as T;
    } catch (error) {
      if (error instanceof LndRestError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new LndRestError(method, path, 0, `Transport failure: ${msg}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async getInfo(): Promise<LndGetInfoResult> {
    return this.requestJson<LndGetInfoResult>('GET', '/v1/getinfo');
  }

  async listChannels(): Promise<LndListChannelsResult> {
    const res = await this.requestJson<{ channels?: LndChannel[] }>('GET', '/v1/channels');
    return { channels: res.channels ?? [] };
  }

  async addHoldInvoice(params: AddHoldInvoiceParams): Promise<AddHoldInvoiceResult> {
    const hashBase64 = resolveHashBase64(params);
    const valueSats = parsePositiveInt64(params.valueSats, 'valueSats');
    const expirySeconds = parsePositiveInt64(params.expirySeconds ?? 600n, 'expirySeconds');

    const body: Record<string, unknown> = {
      hash: hashBase64,
      value: valueSats.toString(10),
      expiry: expirySeconds.toString(10),
      memo: params.memo ?? '',
    };
    if (params.cltvExpiry !== undefined) {
      body.cltv_expiry = parsePositiveInt64(params.cltvExpiry, 'cltvExpiry').toString(10);
    }

    const res = await this.requestJson<{
      payment_request?: string;
      add_index?: string;
      payment_addr?: string;
    }>('POST', '/v2/invoices/hodl', body);

    if (!res.payment_request) {
      throw new LndRestError('POST', '/v2/invoices/hodl', 500, 'Missing payment_request in response');
    }

    return {
      paymentRequest: res.payment_request,
      addIndex: String(res.add_index ?? '0'),
      paymentAddr: res.payment_addr,
    };
  }

  async lookupInvoice(rHashHex: string): Promise<LndInvoiceLookupResult> {
    const hashBytes = bytes32HexToBuffer(rHashHex, 'rHashHex');
    const hashBase64 = hashBytes.toString('base64');
    const path = `/v2/invoices/lookup?payment_hash=${encodeURIComponent(hashBase64)}`;
    const raw = await this.requestJson<Record<string, unknown>>('GET', path);

    const stateRaw = String(raw.state ?? 'OPEN').toUpperCase();
    const state = (
      stateRaw === 'OPEN' ||
      stateRaw === 'SETTLED' ||
      stateRaw === 'CANCELED' ||
      stateRaw === 'ACCEPTED'
        ? stateRaw
        : 'OPEN'
    ) as LndInvoiceState;

    const rHashB64 = typeof raw.r_hash === 'string' ? raw.r_hash : hashBase64;
    const decodedHashHex = `0x${Buffer.from(rHashB64, 'base64').toString('hex')}` as HexString;

    return {
      state,
      rHashHex: decodedHashHex,
      rHashBase64: rHashB64,
      paymentRequest: String(raw.payment_request ?? ''),
      addIndex: String(raw.add_index ?? '0'),
      settleIndex: String(raw.settle_index ?? '0'),
      valueSats: BigInt(String(raw.value ?? '0')),
      amtPaidSats: BigInt(String(raw.amt_paid_sat ?? '0')),
      settled: Boolean(raw.settled),
      memo: String(raw.memo ?? ''),
      expirySeconds: BigInt(String(raw.expiry ?? '0')),
      raw,
    };
  }

  async settleInvoice(preimageHex: string): Promise<void> {
    const preimageBytes = bytes32HexToBuffer(preimageHex, 'preimageHex');
    await this.requestJson<Record<string, unknown>>('POST', '/v2/invoices/settle', {
      preimage: preimageBytes.toString('base64'),
    });
  }

  async cancelInvoice(paymentHashHex: string): Promise<void> {
    const hashBytes = bytes32HexToBuffer(paymentHashHex, 'paymentHashHex');
    await this.requestJson<Record<string, unknown>>('POST', '/v2/invoices/cancel', {
      payment_hash: hashBytes.toString('base64'),
    });
  }

  async sendPaymentSync(params: SendPaymentSyncParams): Promise<LndSendPaymentResult> {
    const paymentRequest = params.paymentRequest.trim();
    if (!paymentRequest) {
      throw new RangeError('paymentRequest must not be empty');
    }

    const feeLimitSat = parseNonNegativeInt64(params.feeLimitSat ?? 1000n, 'feeLimitSat');
    const timeoutSeconds = params.timeoutSeconds ?? 30;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0) {
      throw new RangeError(`timeoutSeconds must be a positive integer (received ${timeoutSeconds})`);
    }

    const path = '/v2/router/send';
    const url = `${this.restUrl}${path}`;
    const controller = new AbortController();
    const requestTimeoutMs = Math.max(this.timeoutMs, (timeoutSeconds + 10) * 1000);
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: this.buildHeaders(true),
        body: JSON.stringify({
          payment_request: paymentRequest,
          timeout_seconds: timeoutSeconds,
          fee_limit_sat: feeLimitSat.toString(10),
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new LndRestError('POST', path, response.status, errText || response.statusText, errText);
      }

      const rawRecords: Array<{ result?: Record<string, unknown>; error?: { code?: number; message?: string } }> = [];
      if (response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let doneTerminal = false;

        while (!doneTerminal) {
          const { done, value } = await reader.read();
          if (value) {
            buffer += decoder.decode(value, { stream: !done });
          } else if (done) {
            buffer += decoder.decode();
          }

          let newlineIdx = buffer.indexOf('\n');
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx).trim();
            buffer = buffer.slice(newlineIdx + 1);
            if (line) {
              const parsed = JSON.parse(line) as {
                result?: Record<string, unknown>;
                error?: { code?: number; message?: string };
              };
              if (parsed.error) {
                await reader.cancel().catch(() => {});
                throw new LndRestError(
                  'POST',
                  path,
                  parsed.error.code ?? 500,
                  parsed.error.message ?? 'Router send error',
                  line,
                );
              }
              rawRecords.push(parsed);
              const status = String(parsed.result?.status ?? '');
              if (status === 'SUCCEEDED' || status === 'FAILED') {
                doneTerminal = true;
                await reader.cancel().catch(() => {});
                break;
              }
            }
            newlineIdx = buffer.indexOf('\n');
          }

          if (done) {
            const tail = buffer.trim();
            if (tail && !doneTerminal) {
              const parsed = JSON.parse(tail) as {
                result?: Record<string, unknown>;
                error?: { code?: number; message?: string };
              };
              if (parsed.error) {
                throw new LndRestError(
                  'POST',
                  path,
                  parsed.error.code ?? 500,
                  parsed.error.message ?? 'Router send error',
                  tail,
                );
              }
              rawRecords.push(parsed);
            }
            break;
          }
        }
      } else {
        const text = await response.text();
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const parsed = JSON.parse(trimmed) as {
            result?: Record<string, unknown>;
            error?: { code?: number; message?: string };
          };
          if (parsed.error) {
            throw new LndRestError(
              'POST',
              path,
              parsed.error.code ?? 500,
              parsed.error.message ?? 'Router send error',
              trimmed,
            );
          }
          rawRecords.push(parsed);
        }
      }

      const last = rawRecords.at(-1)?.result;
      if (!last) {
        throw new LndRestError('POST', path, 500, 'Empty NDJSON stream from /v2/router/send');
      }

      const paymentHash = normalizeBytes32Hex(String(last.payment_hash ?? ''), 'payment_hash');
      const rawPreimage = typeof last.payment_preimage === 'string' ? last.payment_preimage : '';
      const nonZeroPreimage =
        /^[0-9a-fA-F]{64}$/.test(rawPreimage) && !/^0{64}$/.test(rawPreimage)
          ? (`0x${rawPreimage.toLowerCase()}` as HexString)
          : null;

      const failureRaw = typeof last.failure_reason === 'string' ? last.failure_reason : null;
      const failureReason =
        failureRaw && failureRaw !== 'FAILURE_REASON_NONE' ? failureRaw : null;

      return {
        status: String(last.status ?? 'UNKNOWN'),
        paymentHash,
        paymentPreimage: nonZeroPreimage,
        valueSat: BigInt(String(last.value_sat ?? last.value ?? '0')),
        feeSat: BigInt(String(last.fee_sat ?? last.fee ?? '0')),
        failureReason,
        raw: last,
      };
    } catch (error) {
      if (error instanceof LndRestError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new LndRestError('POST', path, 0, `Transport failure: ${msg}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createLndHubClientFromEnv(
  env: Record<string, string | undefined> = process.env,
): LndRestClient {
  return new LndRestClient({
    restUrl: env.LND_HUB_REST_URL ?? env.LND_REST_URL ?? 'http://127.0.0.1:18080',
    macaroonHex: env.LND_MACAROON_HEX,
  });
}

export function createLndCustomerClientFromEnv(
  env: Record<string, string | undefined> = process.env,
): LndRestClient {
  return new LndRestClient({
    restUrl: env.LND_CUSTOMER_REST_URL ?? 'http://127.0.0.1:18082',
    macaroonHex: env.LND_CUSTOMER_MACAROON_HEX ?? env.LND_MACAROON_HEX,
  });
}

export interface CrossChainSwapHubConfig {
  pool: Pool;
  fiberHub: FiberRpcClient;
  fiberPayer?: FiberRpcClient;
  lndHub?: LndRestClient;
  mode?: SwapHubMode;
  preimageSecret?: string;
  currency?: Currency;
}

export interface CreateLightningSwapOrderParams {
  orderId: string;
  amountNgnKobo: bigint;
  assetSymbol: string;
  expectedAmountAsset: bigint;
  amountSats: bigint;
  feeSats: bigint;
  spreadBps: number;
  expirySeconds: number;
  description: string;
  udtTypeScript?: Script | null;
  currency?: Currency;
}

export interface CreateLightningSwapOrderResult {
  swapOrder: SwapOrderRecord;
  fiberInvoiceAddress: string;
  lightningInvoice: string;
  paymentHash: HexString;
  mode: SwapHubMode;
}

export class CrossChainSwapHub {
  private readonly pool: Pool;
  private readonly fiberHub: FiberRpcClient;
  private readonly fiberPayer?: FiberRpcClient;
  private readonly lndHub?: LndRestClient;
  readonly mode: SwapHubMode;
  private readonly preimageSecret: string;
  private cachedCurrency?: Currency;
  private readonly inflightOrderLocks = new Map<string, Promise<unknown>>();

  constructor(config: CrossChainSwapHubConfig) {
    this.pool = config.pool;
    this.fiberHub = config.fiberHub;
    this.fiberPayer = config.fiberPayer;
    this.mode = config.mode ?? 'HOLD_INVOICE_LND';

    if (this.mode !== 'HOLD_INVOICE_LND' && this.mode !== 'FNN_CCH') {
      throw new RangeError(`Unsupported swap hub mode: ${String(this.mode)}`);
    }

    this.lndHub =
      config.lndHub ?? (this.mode === 'HOLD_INVOICE_LND' ? createLndHubClientFromEnv() : undefined);

    const secret = config.preimageSecret ?? process.env.SWAP_PREIMAGE_SECRET ?? '';
    deriveSwapPreimageKey(secret);
    this.preimageSecret = secret;
    this.cachedCurrency = config.currency;
  }

  private async withOrderLock<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.inflightOrderLocks.get(orderId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const marker = run.then(
      () => undefined,
      () => undefined,
    );
    this.inflightOrderLocks.set(orderId, marker);
    try {
      return await run;
    } finally {
      if (this.inflightOrderLocks.get(orderId) === marker) {
        this.inflightOrderLocks.delete(orderId);
      }
    }
  }

  private async resolveCurrency(override?: Currency): Promise<Currency> {
    if (override) {
      return override;
    }
    if (this.cachedCurrency) {
      return this.cachedCurrency;
    }
    const envCurrency = process.env.FIBER_CURRENCY?.trim();
    if (envCurrency === 'Fibb' || envCurrency === 'Fibt' || envCurrency === 'Fibd') {
      this.cachedCurrency = envCurrency;
      return envCurrency;
    }
    const info = await this.fiberHub.nodeInfo();
    const chainHash = info.chain_hash.toLowerCase();
    const detected: Currency =
      chainHash === MAINNET_GENESIS_HASH
        ? 'Fibb'
        : chainHash === TESTNET_GENESIS_HASH
          ? 'Fibt'
          : 'Fibd';
    this.cachedCurrency = detected;
    return detected;
  }

  async getSwapOrder(orderId: string): Promise<SwapOrderRecord | null> {
    return getSwapOrderByOrderId(this.pool, orderId);
  }

  async createLightningSwapOrder(
    params: CreateLightningSwapOrderParams,
  ): Promise<CreateLightningSwapOrderResult> {
    assertValidSpreadBps(params.spreadBps);
    parsePositiveInt64(params.amountNgnKobo, 'amountNgnKobo');
    parsePositiveInt64(params.amountSats, 'amountSats');
    parseNonNegativeInt64(params.feeSats, 'feeSats');
    if (params.expectedAmountAsset <= 0n) {
      throw new RangeError('expectedAmountAsset must be > 0');
    }
    if (!Number.isInteger(params.expirySeconds) || params.expirySeconds <= 0) {
      throw new RangeError('expirySeconds must be a positive integer');
    }

    const existingOrder = await getOrderById(this.pool, params.orderId);
    if (!existingOrder) {
      throw new Error(`Order ${params.orderId} not found`);
    }
    if (existingOrder.paymentHash !== null) {
      throw new Error(`Order ${params.orderId} already has bound paymentHash ${existingOrder.paymentHash}`);
    }

    const currency = await this.resolveCurrency(params.currency);
    const preimageBytes = randomBytes(32);
    const preimageHex = `0x${preimageBytes.toString('hex')}` as HexString;
    const paymentHash = computePaymentHash(preimageHex);
    const encryptedPreimage = encryptPreimage(preimageHex, this.preimageSecret);

    if (this.mode === 'FNN_CCH') {
      const fiberInv = await this.fiberHub.newInvoice({
        amount: encodeU128Hex(params.expectedAmountAsset),
        currency,
        description: params.description,
        expiry: encodeU64Hex(params.expirySeconds),
        udt_type_script: params.udtTypeScript ?? undefined,
        payment_preimage: preimageHex,
        hash_algorithm: 'sha256',
        allow_mpp: true,
        allow_trampoline_routing: true,
      });

      const cchOrder = await this.fiberHub.receiveBtc({
        fiber_pay_req: fiberInv.invoice_address,
      });
      const lightningInvoice = cchOrder.incoming_invoice ?? '';
      if (!lightningInvoice) {
        throw new Error('fnn receive_btc did not return an incoming Lightning invoice');
      }

      const swapOrder = await withTransaction(this.pool, async (client) => {
        const lockedOrder = await findOrderForUpdate(client, params.orderId);
        if (!lockedOrder || lockedOrder.paymentHash !== null) {
          throw new Error(`Order ${params.orderId} unavailable for swap binding`);
        }
        const created = await createSwapOrder(client, {
          orderId: params.orderId,
          mode: 'FNN_CCH',
          paymentHash: cchOrder.payment_hash,
          encryptedPreimage,
          lightningInvoice,
          fiberInvoice: fiberInv.invoice_address,
          amountSats: params.amountSats,
          feeSats: params.feeSats,
          spreadBps: params.spreadBps,
          status: 'OPEN',
        });
        await updateOrderStatus(client, params.orderId, {
          status: lockedOrder.status,
          paymentHash: cchOrder.payment_hash,
          invoiceAddress: fiberInv.invoice_address,
          lightningInvoice,
        });
        return created;
      });

      return {
        swapOrder,
        fiberInvoiceAddress: fiberInv.invoice_address,
        lightningInvoice,
        paymentHash: cchOrder.payment_hash,
        mode: 'FNN_CCH',
      };
    }

    const lndHub = this.lndHub;
    if (!lndHub) {
      throw new Error('LndRestClient is required for HOLD_INVOICE_LND mode');
    }

    // Create Fiber hold invoice (payment_hash only, no payment_preimage)
    const fiberInv = await this.fiberHub.newInvoice({
      amount: encodeU128Hex(params.expectedAmountAsset),
      currency,
      description: params.description,
      expiry: encodeU64Hex(params.expirySeconds),
      udt_type_script: params.udtTypeScript ?? undefined,
      payment_hash: paymentHash,
      hash_algorithm: 'sha256',
      allow_mpp: true,
      allow_trampoline_routing: true,
    });

    if (fiberInv.invoice.data.payment_hash.toLowerCase() !== paymentHash) {
      throw new Error('Fiber hold invoice returned mismatched payment_hash');
    }

    let lndHold: AddHoldInvoiceResult;
    try {
      lndHold = await lndHub.addHoldInvoice({
        hashHex: paymentHash,
        valueSats: params.amountSats,
        expirySeconds: params.expirySeconds,
        memo: params.description,
      });
    } catch (err) {
      await this.fiberHub.cancelInvoice(paymentHash).catch(() => {});
      throw err;
    }

    try {
      const swapOrder = await withTransaction(this.pool, async (client) => {
        const lockedOrder = await findOrderForUpdate(client, params.orderId);
        if (!lockedOrder || lockedOrder.paymentHash !== null) {
          throw new Error(`Order ${params.orderId} unavailable for swap binding`);
        }
        const created = await createSwapOrder(client, {
          orderId: params.orderId,
          mode: 'HOLD_INVOICE_LND',
          paymentHash,
          encryptedPreimage,
          lightningInvoice: lndHold.paymentRequest,
          fiberInvoice: fiberInv.invoice_address,
          amountSats: params.amountSats,
          feeSats: params.feeSats,
          spreadBps: params.spreadBps,
          status: 'OPEN',
          lndRef: lndHold.addIndex,
        });
        await updateOrderStatus(client, params.orderId, {
          status: lockedOrder.status,
          paymentHash,
          invoiceAddress: fiberInv.invoice_address,
          lightningInvoice: lndHold.paymentRequest,
        });
        return created;
      });

      return {
        swapOrder,
        fiberInvoiceAddress: fiberInv.invoice_address,
        lightningInvoice: lndHold.paymentRequest,
        paymentHash,
        mode: 'HOLD_INVOICE_LND',
      };
    } catch (err) {
      await Promise.allSettled([
        lndHub.cancelInvoice(paymentHash),
        this.fiberHub.cancelInvoice(paymentHash),
      ]);
      throw err;
    }
  }

  async advanceSwap(orderId: string): Promise<SwapOrderRecord> {
    return this.withOrderLock(orderId, async () => {
      const swapOrder = await getSwapOrderByOrderId(this.pool, orderId);
      if (!swapOrder) {
        throw new Error(`Swap order for orderId ${orderId} not found`);
      }

      if (
        swapOrder.status === 'SETTLED' ||
        swapOrder.status === 'CANCELLED' ||
        swapOrder.status === 'EXPIRED'
      ) {
        return swapOrder;
      }

      const paymentHash = normalizeBytes32Hex(swapOrder.paymentHash, 'paymentHash');

      if (swapOrder.mode === 'FNN_CCH') {
        const cch = await this.fiberHub.getCchOrder(paymentHash);
        const mappedStatus =
          cch.status === 'Settled'
            ? 'SETTLED'
            : cch.status === 'IncomingAccepted'
              ? 'LIGHTNING_ACCEPTED'
              : cch.status === 'OutgoingInFlight' || cch.status === 'OutgoingSucceeded'
                ? 'FIBER_HELD'
                : cch.status === 'Failed'
                  ? 'FAILED'
                  : swapOrder.status;
        if (mappedStatus === swapOrder.status) {
          return swapOrder;
        }
        const updated = await updateSwapOrderStatus(this.pool, orderId, { status: mappedStatus });
        return updated ?? swapOrder;
      }

      if (swapOrder.mode !== 'HOLD_INVOICE_LND') {
        throw new Error(`Disallowed swap mode ${swapOrder.mode} under zero-mock policy`);
      }

      const lndHub = this.lndHub;
      if (!lndHub) {
        throw new Error('LndRestClient is required to advance HOLD_INVOICE_LND swap');
      }

      const lndInv = await lndHub.lookupInvoice(paymentHash);

      if (lndInv.state === 'CANCELED') {
        const fiberInv = await this.fiberHub.getInvoice(paymentHash);
        if (fiberInv.status === 'Open') {
          await this.fiberHub.cancelInvoice(paymentHash).catch(() => {});
        }
        return (
          (await updateSwapOrderStatus(this.pool, orderId, { status: 'CANCELLED' })) ?? swapOrder
        );
      }

      if (lndInv.state === 'OPEN') {
        return swapOrder;
      }

      if (lndInv.amtPaidSats < swapOrder.amountSats) {
        throw new Error(
          `LND invoice underpaid: expected ${swapOrder.amountSats} sats, got ${lndInv.amtPaidSats} sats`,
        );
      }

      let fiberInv = await this.fiberHub.getInvoice(paymentHash);
      if (fiberInv.status === 'Cancelled' || fiberInv.status === 'Expired') {
        if (lndInv.state === 'ACCEPTED') {
          await lndHub.cancelInvoice(paymentHash);
        }
        const nextStatus = fiberInv.status === 'Expired' ? 'EXPIRED' : 'CANCELLED';
        return (
          (await updateSwapOrderStatus(this.pool, orderId, { status: nextStatus })) ?? swapOrder
        );
      }

      if (fiberInv.status === 'Open') {
        let current =
          swapOrder.status === 'OPEN'
            ? ((await updateSwapOrderStatus(this.pool, orderId, {
                status: 'LIGHTNING_ACCEPTED',
              })) ?? swapOrder)
            : swapOrder;

        if (!this.fiberPayer) {
          return current;
        }
        if (!swapOrder.fiberInvoice) {
          throw new Error(`Swap order ${orderId} missing fiberInvoice`);
        }

        const existingPayment = await this.fiberPayer
          .getPayment(paymentHash)
          .catch(() => null);
        if (!existingPayment || existingPayment.status === 'Failed') {
          const sent = await this.fiberPayer.sendPayment({
            invoice: swapOrder.fiberInvoice,
          });
          if (sent.status === 'Failed') {
            throw new Error(
              `fiber-payer failed sending TLC to hold invoice: ${sent.failed_error ?? 'unknown'}`,
            );
          }
        }

        for (let i = 0; i < 60; i += 1) {
          fiberInv = await this.fiberHub.getInvoice(paymentHash);
          if (fiberInv.status === 'Received' || fiberInv.status === 'Paid') {
            break;
          }
          if (fiberInv.status === 'Cancelled' || fiberInv.status === 'Expired') {
            throw new Error(`Fiber hold invoice transitioned to ${fiberInv.status} during TLC dispatch`);
          }
          await sleep(250);
        }

        if (fiberInv.status !== 'Received' && fiberInv.status !== 'Paid') {
          throw new Error(
            `Fiber hold invoice did not reach Received state before timeout (status=${fiberInv.status})`,
          );
        }
        current =
          (await updateSwapOrderStatus(this.pool, orderId, { status: 'FIBER_HELD' })) ?? current;
      }

      if (fiberInv.status === 'Received' || fiberInv.status === 'Paid') {
        if (!swapOrder.encryptedPreimage) {
          throw new Error(`Swap order ${orderId} missing encryptedPreimage`);
        }
        const preimageHex = decryptPreimage(swapOrder.encryptedPreimage, this.preimageSecret);
        if (!verifyPreimageMatchesHash(preimageHex, paymentHash)) {
          throw new Error('Decrypted preimage SHA-256 mismatch against swap paymentHash');
        }

        if (fiberInv.status === 'Received') {
          if (swapOrder.status !== 'FIBER_HELD') {
            await updateSwapOrderStatus(this.pool, orderId, { status: 'FIBER_HELD' });
          }
          await this.fiberHub.settleInvoice({
            payment_hash: paymentHash,
            payment_preimage: preimageHex,
          });

          for (let i = 0; i < 40; i += 1) {
            fiberInv = await this.fiberHub.getInvoice(paymentHash);
            if (fiberInv.status === 'Paid') {
              break;
            }
            await sleep(200);
          }
          if (fiberInv.status !== 'Paid') {
            throw new Error(`Fiber hold invoice failed to reach Paid after settle (status=${fiberInv.status})`);
          }
        }

        if (lndInv.state === 'ACCEPTED') {
          await lndHub.settleInvoice(preimageHex);
          let settledLnd = await lndHub.lookupInvoice(paymentHash);
          for (let i = 0; i < 40 && settledLnd.state !== 'SETTLED'; i += 1) {
            await sleep(200);
            settledLnd = await lndHub.lookupInvoice(paymentHash);
          }
          if (settledLnd.state !== 'SETTLED') {
            throw new Error(`LND hold invoice failed to reach SETTLED after settle (state=${settledLnd.state})`);
          }
        }

        const settledOrder = await withTransaction(this.pool, async (client) => {
          const locked = await findSwapOrderByOrderIdForUpdate(client, orderId);
          if (!locked) {
            return null;
          }
          return updateSwapOrderStatus(client, orderId, { status: 'SETTLED' });
        });
        if (!settledOrder) {
          throw new Error(`Failed updating swap_orders status to SETTLED for order ${orderId}`);
        }
        return settledOrder;
      }

      throw new Error(`Unexpected Fiber hold invoice status ${fiberInv.status}`);
    });
  }

  async cancelSwap(orderId: string): Promise<SwapOrderRecord> {
    return this.withOrderLock(orderId, async () => {
      const swapOrder = await getSwapOrderByOrderId(this.pool, orderId);
      if (!swapOrder) {
        throw new Error(`Swap order for orderId ${orderId} not found`);
      }
      if (swapOrder.status === 'SETTLED') {
        throw new Error(`Cannot cancel already settled swap order ${orderId}`);
      }
      if (swapOrder.status === 'CANCELLED') {
        return swapOrder;
      }

      const paymentHash = normalizeBytes32Hex(swapOrder.paymentHash, 'paymentHash');

      if (swapOrder.mode === 'HOLD_INVOICE_LND') {
        const lndHub = this.lndHub;
        if (!lndHub) {
          throw new Error('LndRestClient is required to cancel HOLD_INVOICE_LND swap');
        }
        const lndInv = await lndHub.lookupInvoice(paymentHash);
        if (lndInv.state === 'SETTLED') {
          throw new Error(`Cannot cancel swap order ${orderId}: LND invoice already SETTLED`);
        }
        if (lndInv.state === 'OPEN' || lndInv.state === 'ACCEPTED') {
          await lndHub.cancelInvoice(paymentHash);
        }
      }

      const fiberInv = await this.fiberHub.getInvoice(paymentHash);
      if (fiberInv.status === 'Paid') {
        throw new Error(`Cannot cancel swap order ${orderId}: Fiber invoice already Paid`);
      }
      if (fiberInv.status === 'Open') {
        await this.fiberHub.cancelInvoice(paymentHash);
      }

      const cancelled = await updateSwapOrderStatus(this.pool, orderId, {
        status: 'CANCELLED',
      });
      if (!cancelled) {
        throw new Error(`Failed updating swap order ${orderId} to CANCELLED`);
      }
      return cancelled;
    });
  }
}
