import type { ServerResponse } from 'node:http';
import type { CrossChainSwapHub, StrictOrderVerifier, VerifyOrderResult } from '@fiberpay/core';
import type { OrderRail, OrderRecord, OrderStatus, Pool, SwapOrderRecord } from '@fiberpay/db';
import { jsonSafe, sanitizeSwapOrder } from './serialize.js';

export interface OrderSseEvent {
  type: 'order_update';
  timestamp: string;
  order: Record<string, unknown>;
  verification: Record<string, unknown> | null;
  swapOrder: Record<string, unknown> | null;
}

type OrderEventListener = (event: OrderSseEvent) => void;

export class OrderEventBus {
  private readonly listeners = new Map<string, Set<OrderEventListener>>();
  private readonly openStreams = new Set<ServerResponse>();

  subscribe(orderId: string, listener: OrderEventListener): () => void {
    let set = this.listeners.get(orderId);
    if (!set) {
      set = new Set();
      this.listeners.set(orderId, set);
    }
    set.add(listener);

    return () => {
      const current = this.listeners.get(orderId);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(orderId);
      }
    };
  }

  registerStream(res: ServerResponse): () => void {
    this.openStreams.add(res);
    return () => {
      this.openStreams.delete(res);
    };
  }

  publishOrderUpdate(payload: {
    order: OrderRecord;
    verification?: VerifyOrderResult | null;
    swapOrder?: SwapOrderRecord | null;
  }): void {
    const set = this.listeners.get(payload.order.id);
    if (!set || set.size === 0) {
      return;
    }

    const event: OrderSseEvent = {
      type: 'order_update',
      timestamp: new Date().toISOString(),
      order: jsonSafe(payload.order) as Record<string, unknown>,
      verification: payload.verification
        ? (jsonSafe(payload.verification) as Record<string, unknown>)
        : null,
      swapOrder: sanitizeSwapOrder(payload.swapOrder),
    };

    for (const listener of Array.from(set)) {
      try {
        listener(event);
      } catch {
        // Ignore broken listener; stream close hook will remove it.
      }
    }
  }

  subscriberCount(orderId?: string): number {
    if (orderId) {
      return this.listeners.get(orderId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.listeners.values()) {
      total += set.size;
    }
    return total;
  }

  closeAllStreams(): void {
    for (const res of Array.from(this.openStreams)) {
      try {
        res.end();
      } catch {
        // Ignore stream close errors on shutdown.
      }
    }
    this.openStreams.clear();
  }
}

interface PendingOrderCandidateRow {
  id: string;
  rail: OrderRail;
  status: OrderStatus;
  payment_hash: string | null;
  created_at: Date;
}

export interface OrderBackgroundPollerConfig {
  pool: Pool;
  verifier: StrictOrderVerifier;
  swapHub?: CrossChainSwapHub;
  eventBus: OrderEventBus;
  intervalMs?: number;
  onError?: (orderId: string, err: unknown) => void;
}

export class OrderBackgroundPoller {
  private readonly pool: Pool;
  private readonly verifier: StrictOrderVerifier;
  private readonly swapHub?: CrossChainSwapHub;
  private readonly eventBus: OrderEventBus;
  private readonly intervalMs: number;
  private readonly onError?: (orderId: string, err: unknown) => void;

  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private inFlight: Promise<void> | null = null;

  constructor(config: OrderBackgroundPollerConfig) {
    this.pool = config.pool;
    this.verifier = config.verifier;
    this.swapHub = config.swapHub;
    this.eventBus = config.eventBus;
    this.intervalMs = config.intervalMs ?? 1500;
    this.onError = config.onError;
  }

  start(): void {
    if (this.timer || this.stopped) {
      return;
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight.catch(() => {});
    }
    this.eventBus.closeAllStreams();
  }

  async tick(): Promise<void> {
    if (this.stopped || this.inFlight) {
      return;
    }
    const run = this.runOnce().finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    });
    this.inFlight = run;
    await run;
  }

  private async runOnce(): Promise<void> {
    let rows: PendingOrderCandidateRow[];
    try {
      const res = await this.pool.query<PendingOrderCandidateRow>(
        `
          SELECT id, rail, status, payment_hash, created_at
          FROM orders
          WHERE status = 'PENDING'
          ORDER BY created_at DESC
          LIMIT 50
        `,
      );
      rows = res.rows;
    } catch (err) {
      this.onError?.('poller_query', err);
      return;
    }

    const nowMs = Date.now();
    for (const row of rows) {
      if (this.stopped) {
        break;
      }
      if (!row.payment_hash && nowMs - new Date(row.created_at).getTime() < 15_000) {
        continue;
      }

      try {
        let swapOrder: SwapOrderRecord | null = null;
        if (this.swapHub && row.rail === 'LIGHTNING' && row.payment_hash) {
          swapOrder = await this.swapHub.advanceSwap(row.id);
        }

        if (this.stopped) {
          break;
        }

        const verification = await this.verifier.verifyOrder(row.id);
        if (verification.order.status !== row.status || verification.credited) {
          if (this.swapHub && row.rail === 'LIGHTNING') {
            swapOrder = await this.swapHub.getSwapOrder(row.id);
          }
          this.eventBus.publishOrderUpdate({
            order: verification.order,
            verification,
            swapOrder,
          });
        }
      } catch (err) {
        this.onError?.(row.id, err);
      }
    }
  }
}
