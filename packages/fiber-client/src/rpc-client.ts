import {
  type AcceptChannelParams,
  type AcceptChannelResult,
  type CchOrderResult,
  type ConnectPeerParams,
  type DisconnectPeerParams,
  type GetCchOrderParams,
  type GetInvoiceResult,
  type GetPaymentParams,
  type GetPaymentResult,
  type HexString,
  type InvoiceParams,
  type InvoiceResult,
  type ListChannelsParams,
  type ListChannelsResult,
  type ListPeerResult,
  type NewInvoiceParams,
  type NodeInfoResult,
  type OpenChannelParams,
  type OpenChannelResult,
  type ParseInvoiceParams,
  type ParseInvoiceResult,
  type ReceiveBtcParams,
  type SendBtcParams,
  type SendPaymentParams,
  type SettleInvoiceParams,
  type SettleInvoiceResult,
  type ShutdownChannelParams,
  Bytes32HexSchema,
  decodeU128Hex,
} from "./types.js";

export class FiberRpcError extends Error {
  readonly code: number;
  readonly method: string;
  readonly data?: unknown;

  constructor(method: string, code: number, message: string, data?: unknown) {
    super(`Fiber RPC ${method} failed (${code}): ${message}`);
    this.name = "FiberRpcError";
    this.method = method;
    this.code = code;
    this.data = data;
  }
}

export interface FiberRpcClientConfig {
  rpcUrl?: string;
  authToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface JsonRpcResponse<T> {
  jsonrpc: string;
  id: number | string | null;
  result?: T;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export class FiberRpcClient {
  readonly rpcUrl: string;
  private readonly authToken?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private nextId = 1;

  constructor(config: FiberRpcClientConfig = {}) {
    this.rpcUrl = config.rpcUrl ?? "http://127.0.0.1:8227";
    this.authToken = config.authToken?.trim() || undefined;
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new Error("Fetch implementation is required for FiberRpcClient");
    }
  }

  async request<T>(method: string, params: unknown[] = []): Promise<T> {
    const id = this.nextId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.authToken) {
      headers.authorization = `Bearer ${this.authToken}`;
    }

    try {
      const response = await this.fetchImpl(this.rpcUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new FiberRpcError(
          method,
          response.status,
          `HTTP ${response.status} ${response.statusText}${text ? `: ${text}` : ""}`,
        );
      }

      const payload = (await response.json()) as JsonRpcResponse<T>;
      if (payload.error) {
        throw new FiberRpcError(
          method,
          payload.error.code,
          payload.error.message,
          payload.error.data,
        );
      }
      return payload.result as T;
    } catch (error) {
      if (error instanceof FiberRpcError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new FiberRpcError(method, -32099, `Transport failure: ${message}`, error);
    } finally {
      clearTimeout(timer);
    }
  }

  async nodeInfo(): Promise<NodeInfoResult> {
    return this.request<NodeInfoResult>("node_info", []);
  }

  async newInvoice(params: NewInvoiceParams): Promise<InvoiceResult> {
    decodeU128Hex(params.amount);
    if (params.payment_preimage !== undefined && params.payment_hash !== undefined) {
      throw new Error("newInvoice accepts either payment_preimage or payment_hash, not both");
    }
    if (params.payment_preimage !== undefined) {
      Bytes32HexSchema.parse(params.payment_preimage);
    }
    if (params.payment_hash !== undefined) {
      Bytes32HexSchema.parse(params.payment_hash);
    }
    return this.request<InvoiceResult>("new_invoice", [params]);
  }

  async parseInvoice(params: ParseInvoiceParams | string): Promise<ParseInvoiceResult> {
    const normalized = typeof params === "string" ? { invoice: params } : params;
    return this.request<ParseInvoiceResult>("parse_invoice", [normalized]);
  }

  async getInvoice(params: InvoiceParams | HexString): Promise<GetInvoiceResult> {
    const paymentHash = Bytes32HexSchema.parse(
      typeof params === "string" ? params : params.payment_hash,
    );
    return this.request<GetInvoiceResult>("get_invoice", [{ payment_hash: paymentHash }]);
  }

  async cancelInvoice(params: InvoiceParams | HexString): Promise<GetInvoiceResult> {
    const paymentHash = Bytes32HexSchema.parse(
      typeof params === "string" ? params : params.payment_hash,
    );
    return this.request<GetInvoiceResult>("cancel_invoice", [{ payment_hash: paymentHash }]);
  }

  async settleInvoice(params: SettleInvoiceParams): Promise<SettleInvoiceResult> {
    const paymentHash = Bytes32HexSchema.parse(params.payment_hash);
    const paymentPreimage = Bytes32HexSchema.parse(params.payment_preimage);
    return this.request<SettleInvoiceResult>("settle_invoice", [
      { payment_hash: paymentHash, payment_preimage: paymentPreimage },
    ]);
  }

  async sendPayment(params: SendPaymentParams): Promise<GetPaymentResult> {
    return this.request<GetPaymentResult>("send_payment", [params]);
  }

  async getPayment(params: GetPaymentParams | HexString): Promise<GetPaymentResult> {
    const paymentHash = Bytes32HexSchema.parse(
      typeof params === "string" ? params : params.payment_hash,
    );
    return this.request<GetPaymentResult>("get_payment", [{ payment_hash: paymentHash }]);
  }

  async listChannels(params: ListChannelsParams = {}): Promise<ListChannelsResult> {
    return this.request<ListChannelsResult>("list_channels", [params]);
  }

  async connectPeer(params: ConnectPeerParams): Promise<void> {
    await this.request<null>("connect_peer", [params]);
  }

  async disconnectPeer(params: DisconnectPeerParams): Promise<void> {
    await this.request<null>("disconnect_peer", [params]);
  }

  async listPeers(): Promise<ListPeerResult> {
    return this.request<ListPeerResult>("list_peers", []);
  }

  async openChannel(params: OpenChannelParams): Promise<OpenChannelResult> {
    decodeU128Hex(params.funding_amount);
    return this.request<OpenChannelResult>("open_channel", [params]);
  }

  async acceptChannel(params: AcceptChannelParams): Promise<AcceptChannelResult> {
    decodeU128Hex(params.funding_amount);
    return this.request<AcceptChannelResult>("accept_channel", [params]);
  }

  async shutdownChannel(params: ShutdownChannelParams): Promise<void> {
    await this.request<null>("shutdown_channel", [params]);
  }

  async receiveBtc(params: ReceiveBtcParams): Promise<CchOrderResult> {
    return this.request<CchOrderResult>("receive_btc", [params]);
  }

  async sendBtc(params: SendBtcParams): Promise<CchOrderResult> {
    return this.request<CchOrderResult>("send_btc", [params]);
  }

  async getCchOrder(params: GetCchOrderParams | HexString): Promise<CchOrderResult> {
    const paymentHash = Bytes32HexSchema.parse(
      typeof params === "string" ? params : params.payment_hash,
    );
    return this.request<CchOrderResult>("get_cch_order", [{ payment_hash: paymentHash }]);
  }
}
