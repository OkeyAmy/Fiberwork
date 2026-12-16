import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FiberPay, FiberPayError } from '../src/index.js';

describe('@fiberpay/checkout-sdk', () => {
  let serverUrl = '';
  let closeServer: () => Promise<void>;
  const seenRequests: Array<{
    method: string;
    url: string;
    auth?: string;
    idempotencyKey?: string;
    body?: Record<string, unknown>;
  }> = [];

  beforeAll(async () => {
    const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;

      seenRequests.push({
        method: req.method || 'GET',
        url: req.url || '/',
        auth: req.headers.authorization,
        idempotencyKey:
          typeof req.headers['idempotency-key'] === 'string'
            ? req.headers['idempotency-key']
            : undefined,
        body,
      });

      if (req.url === '/api/v1/rates' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            rates: { rusdPerNgn: '1600' },
            fees: { fiberFeeBps: 0, lightningSpreadBps: { min: 30, max: 50, default: 40 } },
            nrs: { stampDutyBps: 150, vatBps: 0, circularRef: 'NRS-2026-21' },
            assets: [{ symbol: 'RUSD', name: 'RUSD', decimals: 8, enabled: true }],
          }),
        );
        return;
      }

      if (req.headers.authorization !== 'Bearer fp_dev_testkey123456') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'UNAUTHORIZED', message: 'Invalid Store API key' }));
        return;
      }

      if (req.url === '/api/v1/checkout/sessions' && req.method === 'POST') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            idempotentReplay: false,
            session: {
              id: 'sess-001',
              merchantId: 'merch-001',
              status: 'PENDING',
              rail: body?.rail ?? 'FIBER',
              assetSymbol: body?.assetSymbol ?? 'RUSD',
              amountNgnKobo: '160000',
              expectedAmount: '100000000',
              paymentHash: `0x${'ab'.repeat(32)}`,
              invoiceAddress: 'fibd1invoice',
              lightningInvoice: null,
              checkoutUrl: '/pay/sess-001',
              qrDataUrl: 'data:image/png;base64,AA==',
              fiberQrDataUrl: 'data:image/png;base64,AA==',
              lightningQrDataUrl: null,
              externalOrderRef: body?.externalOrderRef ?? null,
              successUrl: body?.successUrl ?? null,
              expiresAt: '2026-12-16T20:00:00.000Z',
              settledAt: null,
              createdAt: '2026-12-16T19:45:00.000Z',
            },
          }),
        );
        return;
      }

      if (req.url === '/api/v1/checkout/sessions/sess-001' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            session: {
              id: 'sess-001',
              merchantId: 'merch-001',
              status: 'PAID',
              rail: 'FIBER',
              assetSymbol: 'RUSD',
              amountNgnKobo: '160000',
              expectedAmount: '100000000',
              paymentHash: `0x${'ab'.repeat(32)}`,
              invoiceAddress: 'fibd1invoice',
              lightningInvoice: null,
              checkoutUrl: '/pay/sess-001',
              qrDataUrl: null,
              fiberQrDataUrl: null,
              lightningQrDataUrl: null,
              externalOrderRef: 'INV-42',
              successUrl: null,
              expiresAt: '2026-12-16T20:00:00.000Z',
              settledAt: '2026-12-16T19:46:00.000Z',
              createdAt: '2026-12-16T19:45:00.000Z',
            },
          }),
        );
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'NOT_FOUND', message: 'Not found' }));
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind local test HTTP server');
    }
    serverUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())));
  });

  afterAll(async () => {
    await closeServer();
  });

  it('calls createCheckout, getCheckout, getRates with Bearer auth & Idempotency-Key', async () => {
    const client = new FiberPay({ storeKey: 'fp_dev_testkey123456', baseUrl: serverUrl });

    const rates = await client.getRates();
    expect(rates.fees.fiberFeeBps).toBe(0);
    expect(rates.nrs.stampDutyBps).toBe(150);

    const created = await client.createCheckout({
      amountNgn: '1600',
      assetSymbol: 'RUSD',
      rail: 'FIBER',
      externalOrderRef: 'INV-42',
      idempotencyKey: 'order-42-attempt-1',
    });
    expect(created.session.id).toBe('sess-001');
    expect(created.session.checkoutUrl).toBe('/pay/sess-001');

    const postReq = seenRequests.find((r) => r.method === 'POST');
    expect(postReq?.auth).toBe('Bearer fp_dev_testkey123456');
    expect(postReq?.idempotencyKey).toBe('order-42-attempt-1');

    const fetched = await client.getCheckout('sess-001');
    expect(fetched.session.status).toBe('PAID');

    const badClient = new FiberPay({ storeKey: 'fp_dev_wrong', baseUrl: serverUrl });
    await expect(badClient.getCheckout('sess-001')).rejects.toBeInstanceOf(FiberPayError);
  });
});
