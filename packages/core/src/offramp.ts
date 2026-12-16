import { randomBytes } from 'node:crypto';
import {
  type ExecutionMode,
  type KybStatus,
  parseNonNegativeInt64,
  parsePositiveInt64,
  type WithdrawalStatus,
} from '@fiberpay/db';

export const NRS_STAMP_DUTY_BPS = 150n;
export const NRS_VAT_BPS = 0n;
const BPS_DENOMINATOR = 10_000n;
const NUBAN_RE = /^\d{10}$/;

export interface NigerianBankEntry {
  readonly code: string;
  readonly name: string;
  readonly category: 'COMMERCIAL' | 'MICROFINANCE' | 'MMO';
}

export const NIGERIAN_BANK_CATALOG: readonly NigerianBankEntry[] = Object.freeze([
  { code: '058', name: 'Guaranty Trust Bank', category: 'COMMERCIAL' },
  { code: '044', name: 'Access Bank', category: 'COMMERCIAL' },
  { code: '057', name: 'Zenith Bank', category: 'COMMERCIAL' },
  { code: '033', name: 'United Bank for Africa', category: 'COMMERCIAL' },
  { code: '011', name: 'First Bank of Nigeria', category: 'COMMERCIAL' },
  { code: '221', name: 'Stanbic IBTC Bank', category: 'COMMERCIAL' },
  { code: '070', name: 'Fidelity Bank', category: 'COMMERCIAL' },
  { code: '232', name: 'Sterling Bank', category: 'COMMERCIAL' },
  { code: '035', name: 'Wema Bank', category: 'COMMERCIAL' },
  { code: '50515', name: 'Moniepoint Microfinance Bank', category: 'MICROFINANCE' },
  { code: '999992', name: 'OPay Digital Services', category: 'MMO' },
  { code: '50211', name: 'Kuda Microfinance Bank', category: 'MICROFINANCE' },
  { code: '999991', name: 'PalmPay', category: 'MMO' },
]);

const BANK_BY_CODE = new Map<string, NigerianBankEntry>(
  NIGERIAN_BANK_CATALOG.map((entry) => [entry.code, entry]),
);

export interface NrsTaxBreakdown {
  grossNgnKobo: bigint;
  stampDutyBps: bigint;
  vatBps: bigint;
  stampDutyNgnKobo: bigint;
  vatNgnKobo: bigint;
  netAmountNgnKobo: bigint;
  circularRef: 'NRS-2026-21';
}

/**
 * Computes NRS Information Circular No. 2026/21 (July 31, 2026) withholding:
 * 1.5% (150 bps) stamp duty on token-to-fiat conversions and 0% VAT.
 */
export function calculateNrsTaxBreakdown(grossNgnKobo: bigint): NrsTaxBreakdown {
  const gross = parseNonNegativeInt64(grossNgnKobo, 'grossNgnKobo');
  const stampDutyNgnKobo = (gross * NRS_STAMP_DUTY_BPS) / BPS_DENOMINATOR;
  const vatNgnKobo = 0n;
  const netAmountNgnKobo = gross - stampDutyNgnKobo;

  return {
    grossNgnKobo: gross,
    stampDutyBps: NRS_STAMP_DUTY_BPS,
    vatBps: NRS_VAT_BPS,
    stampDutyNgnKobo,
    vatNgnKobo,
    netAmountNgnKobo,
    circularRef: 'NRS-2026-21',
  };
}

export function resolveNigerianBank(bankCode: string): NigerianBankEntry | null {
  const trimmed = bankCode.trim();
  return BANK_BY_CODE.get(trimmed) ?? null;
}

export function resolveNigerianBankByNameOrCode(query: string): NigerianBankEntry | null {
  const trimmed = query.trim();
  if (!trimmed) {
    return null;
  }
  const byCode = BANK_BY_CODE.get(trimmed);
  if (byCode) {
    return byCode;
  }
  const lower = trimmed.toLowerCase();
  return (
    NIGERIAN_BANK_CATALOG.find((entry) => entry.name.toLowerCase() === lower) ??
    NIGERIAN_BANK_CATALOG.find((entry) => entry.name.toLowerCase().includes(lower)) ??
    null
  );
}

export interface NubanValidationInput {
  bankCode: string;
  bankAccountNumber: string;
  bankAccountName?: string | null;
}

export type NubanValidationResult =
  | {
      valid: true;
      bankCode: string;
      bankName: string;
      bankAccountNumber: string;
      bankAccountName: string | null;
    }
  | {
      valid: false;
      reason: string;
    };

export function validateNubanDestination(input: NubanValidationInput): NubanValidationResult {
  const bankCode = input.bankCode.trim();
  const bank = resolveNigerianBankByNameOrCode(bankCode);
  if (!bank) {
    return {
      valid: false,
      reason: `Unsupported Nigerian CBN bank code or name: ${input.bankCode}`,
    };
  }

  const accountNumber = input.bankAccountNumber.trim();
  if (!NUBAN_RE.test(accountNumber)) {
    return {
      valid: false,
      reason: 'Bank account number must be 10 digits',
    };
  }

  const cleanName = input.bankAccountName?.trim();
  return {
    valid: true,
    bankCode: bank.code,
    bankName: bank.name,
    bankAccountNumber: accountNumber,
    bankAccountName: cleanName && cleanName.length > 0 ? cleanName : null,
  };
}

export const validateBankDestination = validateNubanDestination;

export interface BankPayoutRequest {
  withdrawalId: string;
  merchantId: string;
  bankCode: string;
  bankAccountNumber: string;
  bankAccountName?: string | null;
  grossAmountNgnKobo: bigint;
  assetSymbol: string;
  amountAsset: string;
  narration?: string;
  kybStatus?: KybStatus;
}

export interface BankPayoutResult {
  providerName: string;
  executionMode: 'SIMULATED' | 'LIVE';
  providerRef: string;
  status: 'COMPLETED' | 'PROCESSING' | 'FAILED';
  bankCode: string;
  bankName: string;
  bankAccountNumber: string;
  taxBreakdown: NrsTaxBreakdown;
  failureReason?: string;
  processedAt: Date;
}

export interface BankVerificationGatewayInput {
  bankCode: string;
  accountNumber: string;
  accountName?: string | null;
}

export interface BankVerificationGatewayResult {
  verified: boolean;
  bankCode: string;
  accountNumber: string;
  accountName: string;
  bankName?: string;
  providerRef?: string;
  reason?: string;
}

export interface NairaPayoutQuoteGatewayInput {
  amountNgnKobo: bigint;
  assetSymbol?: string;
  amountAsset?: bigint;
}

export interface NairaPayoutQuoteGatewayResult {
  grossAmountNgnKobo: bigint;
  stampDutyNgnKobo: bigint;
  vatNgnKobo: bigint;
  netAmountNgnKobo: bigint;
}

export interface InitiateNairaPayoutGatewayInput {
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

export interface InitiateNairaPayoutGatewayResult {
  providerRef: string;
  executionMode: ExecutionMode;
  status: WithdrawalStatus;
  grossAmountNgnKobo: bigint;
  stampDutyNgnKobo: bigint;
  vatNgnKobo: bigint;
  netAmountNgnKobo: bigint;
  failureReason?: string | null;
}

/**
 * CBN Nov 5, 2026 compliance boundary: delegates Naira custody, KYC/KYB
 * enforcement, and local bank disbursement to a licensed VASP partner.
 * Satisfies both direct OffRampAdapter calls and WithdrawalService OffRampGateway.
 */
export interface OffRampAdapter {
  readonly providerName: string;
  readonly executionMode: 'SIMULATED' | 'LIVE';
  validateBankDestination(input: NubanValidationInput): Promise<NubanValidationResult>;
  disburseNgn(request: BankPayoutRequest): Promise<BankPayoutResult>;
  verifyBankAccount(input: BankVerificationGatewayInput): Promise<BankVerificationGatewayResult>;
  quoteNairaPayout(input: NairaPayoutQuoteGatewayInput): NairaPayoutQuoteGatewayResult;
  initiatePayout(input: InitiateNairaPayoutGatewayInput): Promise<InitiateNairaPayoutGatewayResult>;
}

function assertValidPayoutRequest(request: BankPayoutRequest): {
  bankCode: string;
  bankName: string;
  bankAccountNumber: string;
  bankAccountName: string | null;
  taxBreakdown: NrsTaxBreakdown;
} {
  if (!request.withdrawalId.trim()) {
    throw new RangeError('withdrawalId is required');
  }
  if (!request.merchantId.trim()) {
    throw new RangeError('merchantId is required');
  }
  if (request.kybStatus === 'REJECTED') {
    throw new Error(`Merchant ${request.merchantId} KYB status is REJECTED by VASP compliance`);
  }

  const gross = parsePositiveInt64(request.grossAmountNgnKobo, 'grossAmountNgnKobo');
  const nuban = validateNubanDestination({
    bankCode: request.bankCode,
    bankAccountNumber: request.bankAccountNumber,
    bankAccountName: request.bankAccountName,
  });
  if (!nuban.valid) {
    throw new RangeError(nuban.reason);
  }

  const taxBreakdown = calculateNrsTaxBreakdown(gross);
  return {
    bankCode: nuban.bankCode,
    bankName: nuban.bankName,
    bankAccountNumber: nuban.bankAccountNumber,
    bankAccountName: nuban.bankAccountName,
    taxBreakdown,
  };
}

function toGatewayVerificationResult(
  input: BankVerificationGatewayInput,
  nuban: NubanValidationResult,
  providerRef?: string,
): BankVerificationGatewayResult {
  if (!nuban.valid) {
    return {
      verified: false,
      bankCode: input.bankCode.trim(),
      accountNumber: input.accountNumber.trim(),
      accountName: input.accountName?.trim() || '',
      reason: nuban.reason,
    };
  }
  return {
    verified: true,
    bankCode: nuban.bankCode,
    accountNumber: nuban.bankAccountNumber,
    accountName: nuban.bankAccountName ?? `${nuban.bankName} Account`,
    bankName: nuban.bankName,
    providerRef,
  };
}

function toGatewayPayoutResult(res: BankPayoutResult): InitiateNairaPayoutGatewayResult {
  return {
    providerRef: res.providerRef,
    executionMode: res.executionMode,
    status: res.status,
    grossAmountNgnKobo: res.taxBreakdown.grossNgnKobo,
    stampDutyNgnKobo: res.taxBreakdown.stampDutyNgnKobo,
    vatNgnKobo: res.taxBreakdown.vatNgnKobo,
    netAmountNgnKobo: res.taxBreakdown.netAmountNgnKobo,
    failureReason: res.failureReason ?? null,
  };
}

function quoteNrsGateway(input: NairaPayoutQuoteGatewayInput): NairaPayoutQuoteGatewayResult {
  const gross = parsePositiveInt64(input.amountNgnKobo, 'amountNgnKobo');
  const breakdown = calculateNrsTaxBreakdown(gross);
  return {
    grossAmountNgnKobo: breakdown.grossNgnKobo,
    stampDutyNgnKobo: breakdown.stampDutyNgnKobo,
    vatNgnKobo: breakdown.vatNgnKobo,
    netAmountNgnKobo: breakdown.netAmountNgnKobo,
  };
}

/**
 * Transparent CBN/NRS sandbox VASP adapter used strictly when VASP_API_URL and
 * VASP_API_KEY are unset. Always reports executionMode='SIMULATED'.
 */
export class SandboxNigeriaVaspAdapter implements OffRampAdapter {
  readonly providerName = 'Nigeria-VASP-Sandbox';
  readonly executionMode = 'SIMULATED' as const;

  async validateBankDestination(input: NubanValidationInput): Promise<NubanValidationResult> {
    return validateNubanDestination(input);
  }

  async verifyBankAccount(
    input: BankVerificationGatewayInput,
  ): Promise<BankVerificationGatewayResult> {
    const nuban = validateNubanDestination({
      bankCode: input.bankCode,
      bankAccountNumber: input.accountNumber,
      bankAccountName: input.accountName,
    });
    const ref = nuban.valid ? `vasp-sim-acct-${randomBytes(4).toString('hex')}` : undefined;
    return toGatewayVerificationResult(input, nuban, ref);
  }

  quoteNairaPayout(input: NairaPayoutQuoteGatewayInput): NairaPayoutQuoteGatewayResult {
    return quoteNrsGateway(input);
  }

  async disburseNgn(request: BankPayoutRequest): Promise<BankPayoutResult> {
    const validated = assertValidPayoutRequest(request);
    const shortId = request.withdrawalId.replace(/-/g, '').slice(0, 8);
    const providerRef = `vasp-sim-${shortId}-${randomBytes(4).toString('hex')}`;

    return {
      providerName: this.providerName,
      executionMode: this.executionMode,
      providerRef,
      status: 'COMPLETED',
      bankCode: validated.bankCode,
      bankName: validated.bankName,
      bankAccountNumber: validated.bankAccountNumber,
      taxBreakdown: validated.taxBreakdown,
      processedAt: new Date(),
    };
  }

  async initiatePayout(
    input: InitiateNairaPayoutGatewayInput,
  ): Promise<InitiateNairaPayoutGatewayResult> {
    const res = await this.disburseNgn({
      withdrawalId: input.withdrawalId,
      merchantId: input.merchantId,
      bankCode: input.bankCode,
      bankAccountNumber: input.accountNumber,
      bankAccountName: input.accountName,
      grossAmountNgnKobo: input.amountNgnKobo,
      assetSymbol: input.assetSymbol,
      amountAsset: input.amountAsset.toString(10),
      narration: input.narration,
    });
    return toGatewayPayoutResult(res);
  }
}

export interface HttpNigeriaVaspAdapterConfig {
  apiUrl: string;
  apiKey: string;
  providerName?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class HttpNigeriaVaspAdapter implements OffRampAdapter {
  readonly providerName: string;
  readonly executionMode = 'LIVE' as const;
  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: HttpNigeriaVaspAdapterConfig) {
    const url = config.apiUrl.trim().replace(/\/+$/, '');
    const key = config.apiKey.trim();
    if (!url || !/^https?:\/\//i.test(url)) {
      throw new RangeError('HttpNigeriaVaspAdapter requires a valid http(s) VASP_API_URL');
    }
    if (!key) {
      throw new RangeError('HttpNigeriaVaspAdapter requires a non-empty VASP_API_KEY');
    }
    this.apiUrl = url;
    this.apiKey = key;
    this.providerName = config.providerName?.trim() || 'Nigeria-VASP-Live';
    this.timeoutMs = config.timeoutMs ?? 20_000;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Fetch implementation is required for HttpNigeriaVaspAdapter');
    }
  }

  async validateBankDestination(input: NubanValidationInput): Promise<NubanValidationResult> {
    return validateNubanDestination(input);
  }

  async verifyBankAccount(
    input: BankVerificationGatewayInput,
  ): Promise<BankVerificationGatewayResult> {
    const nuban = validateNubanDestination({
      bankCode: input.bankCode,
      bankAccountNumber: input.accountNumber,
      bankAccountName: input.accountName,
    });
    if (!nuban.valid) {
      return toGatewayVerificationResult(input, nuban);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.apiUrl}/v1/accounts/resolve`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          bankCode: nuban.bankCode,
          accountNumber: nuban.bankAccountNumber,
        }),
        signal: controller.signal,
      });
      const rawText = await response.text();
      if (!response.ok) {
        return {
          verified: false,
          bankCode: nuban.bankCode,
          accountNumber: nuban.bankAccountNumber,
          accountName: nuban.bankAccountName ?? '',
          bankName: nuban.bankName,
          reason: `VASP account resolution failed (${response.status}): ${rawText || response.statusText}`,
        };
      }
      const payload = JSON.parse(rawText) as {
        verified?: boolean;
        accountName?: string;
        providerRef?: string;
        reason?: string;
      };
      return {
        verified: payload.verified ?? true,
        bankCode: nuban.bankCode,
        accountNumber: nuban.bankAccountNumber,
        accountName: payload.accountName?.trim() || nuban.bankAccountName || `${nuban.bankName} Account`,
        bankName: nuban.bankName,
        providerRef: payload.providerRef,
        reason: payload.reason,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  quoteNairaPayout(input: NairaPayoutQuoteGatewayInput): NairaPayoutQuoteGatewayResult {
    return quoteNrsGateway(input);
  }

  async disburseNgn(request: BankPayoutRequest): Promise<BankPayoutResult> {
    const validated = assertValidPayoutRequest(request);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(`${this.apiUrl}/v1/disbursements`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
          'idempotency-key': request.withdrawalId,
        },
        body: JSON.stringify({
          withdrawalId: request.withdrawalId,
          merchantId: request.merchantId,
          bankCode: validated.bankCode,
          bankAccountNumber: validated.bankAccountNumber,
          bankAccountName: validated.bankAccountName,
          grossNgnKobo: validated.taxBreakdown.grossNgnKobo.toString(10),
          stampDutyNgnKobo: validated.taxBreakdown.stampDutyNgnKobo.toString(10),
          vatNgnKobo: validated.taxBreakdown.vatNgnKobo.toString(10),
          netAmountNgnKobo: validated.taxBreakdown.netAmountNgnKobo.toString(10),
          circularRef: validated.taxBreakdown.circularRef,
          assetSymbol: request.assetSymbol,
          amountAsset: request.amountAsset,
          narration: request.narration ?? null,
        }),
        signal: controller.signal,
      });

      const rawText = await response.text();
      if (!response.ok) {
        throw new Error(`VASP API HTTP ${response.status}: ${rawText || response.statusText}`);
      }

      const payload = JSON.parse(rawText) as {
        providerRef?: string;
        status?: 'COMPLETED' | 'PROCESSING' | 'FAILED';
        failureReason?: string;
      };
      if (!payload.providerRef) {
        throw new Error('VASP API response missing providerRef');
      }

      return {
        providerName: this.providerName,
        executionMode: this.executionMode,
        providerRef: payload.providerRef,
        status: payload.status ?? 'PROCESSING',
        bankCode: validated.bankCode,
        bankName: validated.bankName,
        bankAccountNumber: validated.bankAccountNumber,
        taxBreakdown: validated.taxBreakdown,
        failureReason: payload.failureReason,
        processedAt: new Date(),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async initiatePayout(
    input: InitiateNairaPayoutGatewayInput,
  ): Promise<InitiateNairaPayoutGatewayResult> {
    const res = await this.disburseNgn({
      withdrawalId: input.withdrawalId,
      merchantId: input.merchantId,
      bankCode: input.bankCode,
      bankAccountNumber: input.accountNumber,
      bankAccountName: input.accountName,
      grossAmountNgnKobo: input.amountNgnKobo,
      assetSymbol: input.assetSymbol,
      amountAsset: input.amountAsset.toString(10),
      narration: input.narration,
    });
    return toGatewayPayoutResult(res);
  }
}

export function createOffRampAdapterFromEnv(
  env: Record<string, string | undefined> = process.env,
): OffRampAdapter {
  const apiUrl = env.VASP_API_URL?.trim() ?? '';
  const apiKey = env.VASP_API_KEY?.trim() ?? '';

  if (apiUrl && apiKey) {
    return new HttpNigeriaVaspAdapter({ apiUrl, apiKey });
  }
  if (apiUrl || apiKey) {
    throw new Error('Both VASP_API_URL and VASP_API_KEY must be set for LIVE OffRampAdapter');
  }
  return new SandboxNigeriaVaspAdapter();
}
