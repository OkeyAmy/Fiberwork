export type CheckoutRail = 'FIBER' | 'LIGHTNING';

export interface FiberPayConfig {
  storeKey: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface CreateCheckoutInput {
  amountNgn?: string | number;
  amountNgnKobo?: string | number;
  assetSymbol?: string;
  rail?: CheckoutRail;
  externalOrderRef?: string;
  successUrl?: string;
  idempotencyKey?: string;
}

export interface CheckoutSession {
  id: string;
  merchantId: string;
  status: 'PENDING' | 'PAID' | 'UNDER_REVIEW' | 'EXPIRED' | 'CANCELLED';
  rail: CheckoutRail;
  assetSymbol: string;
  amountNgnKobo: string;
  expectedAmount: string;
  paymentHash: string | null;
  invoiceAddress: string | null;
  lightningInvoice: string | null;
  checkoutUrl: string;
  qrDataUrl: string | null;
  fiberQrDataUrl: string | null;
  lightningQrDataUrl: string | null;
  externalOrderRef: string | null;
  successUrl: string | null;
  expiresAt: string;
  settledAt: string | null;
  createdAt: string;
  formatted?: {
    amountNgn: string;
    expectedAmount: string;
    decimals: number;
  };
}

export interface CreateCheckoutResponse {
  session: CheckoutSession;
  idempotentReplay: boolean;
}

export interface GetCheckoutResponse {
  session: CheckoutSession;
}

export interface RatesResponse {
  rates: Record<string, string>;
  fees: {
    fiberFeeBps: number;
    lightningSpreadBps: {
      min: number;
      max: number;
      default: number;
    };
  };
  nrs: {
    stampDutyBps: number;
    vatBps: number;
    circularRef: string;
  };
  assets: Array<{
    symbol: string;
    name: string;
    decimals: number;
    enabled: boolean;
  }>;
}

export class FiberPayError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: unknown;

  constructor(message: string, statusCode: number, code = 'FIBERPAY_ERROR', details?: unknown) {
    super(message);
    this.name = 'FiberPayError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class FiberPay {
  private readonly storeKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: FiberPayConfig) {
    const key = config.storeKey?.trim();
    if (!key) {
      throw new RangeError('FiberPay requires a non-empty storeKey');
    }
    const url = config.baseUrl?.trim().replace(/\/+$/, '');
    if (!url || !/^https?:\/\//i.test(url)) {
      throw new RangeError('FiberPay requires a valid http(s) baseUrl');
    }
    const fetchFn = config.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      throw new Error('A global or injected fetch implementation is required');
    }
    this.storeKey = key;
    this.baseUrl = url;
    this.fetchImpl = fetchFn;
    this.timeoutMs = config.timeoutMs ?? 20_000;
  }

  private async request<T>(
    path: string,
    options: { method: 'GET' | 'POST'; auth?: boolean; body?: unknown; headers?: Record<string, string> },
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
        ...(options.headers ?? {}),
      };
      if (options.auth !== false) {
        headers.authorization = `Bearer ${this.storeKey}`;
      }
      if (options.body !== undefined) {
        headers['content-type'] = 'application/json';
      }

      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: options.method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });

      const raw = await response.text();
      let payload: Record<string, unknown> = {};
      if (raw) {
        try {
          payload = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          payload = { message: raw };
        }
      }

      if (!response.ok) {
        throw new FiberPayError(
          typeof payload.message === 'string' ? payload.message : `HTTP ${response.status}`,
          response.status,
          typeof payload.error === 'string' ? payload.error : 'HTTP_ERROR',
          payload,
        );
      }

      return payload as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResponse> {
    const headers: Record<string, string> = {};
    if (input.idempotencyKey?.trim()) {
      headers['idempotency-key'] = input.idempotencyKey.trim();
    }
    return this.request<CreateCheckoutResponse>('/api/v1/checkout/sessions', {
      method: 'POST',
      auth: true,
      headers,
      body: {
        amountNgn: input.amountNgn,
        amountNgnKobo: input.amountNgnKobo,
        assetSymbol: input.assetSymbol,
        rail: input.rail,
        externalOrderRef: input.externalOrderRef,
        successUrl: input.successUrl,
        idempotencyKey: input.idempotencyKey,
      },
    });
  }

  async getCheckout(sessionId: string): Promise<GetCheckoutResponse> {
    const cleanId = sessionId?.trim();
    if (!cleanId) {
      throw new RangeError('sessionId is required');
    }
    return this.request<GetCheckoutResponse>(
      `/api/v1/checkout/sessions/${encodeURIComponent(cleanId)}`,
      {
        method: 'GET',
        auth: true,
      },
    );
  }

  async getRates(): Promise<RatesResponse> {
    return this.request<RatesResponse>('/api/v1/rates', {
      method: 'GET',
      auth: false,
    });
  }
}
