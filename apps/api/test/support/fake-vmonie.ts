import { createHmac } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type PayMode =
  | 'success'
  | 'pending'
  /** Creates the bill, then answers 500 (lost response). */
  | 'create-then-500'
  | 'insufficient-funds';

interface FakeBill {
  reference: string;
  idempotencyKey: string;
  status: 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REVERSED';
  type: string;
  billerId: string;
  productCode: string | null;
  customerIdentifier: string;
  vendType: 'PREPAID' | 'POSTPAID' | null;
  amountMinor: string;
  token: string | null;
  body: string;
}

const PREFIX = '/api/v1/business/v1';

/**
 * Local stand-in for the VMonie Business API, shaped after VMonie's public documentation
 * (docs.vmonieweb.com). Integration tests drive the REAL VmonieProvider through it: bearer auth,
 * Idempotency-Key replay, by-key lookups, validate, billers/products, wallet and signed
 * webhooks. VMonie has no sandbox, so this is the only place these calls run. Test code only.
 */
export class FakeVmonie {
  readonly apiKey = 'vmk_live_fake';
  readonly webhookSecret = 'whsec_fake_secret';
  readonly bills = new Map<string, FakeBill>();
  readonly payCalls: Array<{ key: string; body: Record<string, unknown> }> = [];
  readonly payModes: PayMode[] = [];
  balanceMinor = 50_000_000n;
  private seq = 0;
  private server!: Server;
  url = '';

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  env(): Record<string, string> {
    return {
      VMONIE_API_URL: this.url,
      VMONIE_API_KEY: this.apiKey,
      VMONIE_WEBHOOK_SECRET: this.webhookSecret,
    };
  }

  /** Bill view as VMonie returns it. */
  view(b: FakeBill): Record<string, unknown> {
    return {
      reference: b.reference,
      idempotencyKey: b.idempotencyKey,
      status: b.status,
      type: b.type,
      billerId: b.billerId,
      billerName: b.billerId,
      productCode: b.productCode,
      productName: b.productCode,
      customerIdentifier: b.customerIdentifier,
      customerName: b.type === 'ELECTRICITY' ? 'ADA OBI' : null,
      vendType: b.vendType,
      amountMinor: b.amountMinor,
      feeMinor: '0',
      discountMinor: '0',
      totalMinor: b.amountMinor,
      commissionMinor: '0',
      currency: 'NGN',
      token: b.token,
      failureReason: b.status === 'FAILED' ? 'Biller declined' : null,
      createdAt: new Date().toISOString(),
      completedAt: b.status === 'PENDING' ? null : new Date().toISOString(),
    };
  }

  /** Settles a pending bill and returns the signed webhook delivery for it. */
  complete(key: string, status: 'SUCCESSFUL' | 'FAILED' | 'REVERSED' = 'SUCCESSFUL') {
    const b = this.bills.get(key)!;
    b.status = status;
    if (status === 'SUCCESSFUL' && b.vendType === 'PREPAID') b.token = '2045-3302-7712-4466-0011';
    return this.webhook(`bill.${status.toLowerCase()}`, this.view(b));
  }

  webhook(event: string, data: Record<string, unknown>, at = Math.floor(Date.now() / 1000)) {
    const body = JSON.stringify({
      id: `evt_${++this.seq}`,
      event,
      createdAt: new Date().toISOString(),
      data,
    });
    const sig = createHmac('sha256', this.webhookSecret).update(`${at}.${body}`).digest('hex');
    return { body, signature: `t=${at},v1=${sig}` };
  }

  private async read(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }

  private send(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const raw = await this.read(req);
    if (req.headers.authorization !== `Bearer ${this.apiKey}`)
      return this.send(res, 401, { code: 'UNAUTHORIZED', message: 'Invalid API key' });
    const url = new URL(req.url ?? '/', this.url);
    const path = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : '';
    const body = (raw ? JSON.parse(raw) : {}) as Record<string, string | undefined>;

    if (req.method === 'GET' && path === '/wallet')
      return this.send(res, 200, { balanceMinor: this.balanceMinor.toString(), currency: 'NGN' });

    if (req.method === 'GET' && path === '/bills/billers') {
      const all = [
        { id: 'airtime-mtn', type: 'AIRTIME', name: 'MTN', isFixedAmount: false },
        { id: 'data-mtn', type: 'DATA', name: 'MTN Data', isFixedAmount: true },
        { id: 'power-ikedc', type: 'ELECTRICITY', name: 'Ikeja Electric', isFixedAmount: false },
        { id: 'cable-dstv', type: 'CABLE_TV', name: 'DStv', isFixedAmount: true },
      ];
      return this.send(
        res,
        200,
        all.filter((b) => b.type === url.searchParams.get('type')),
      );
    }

    const products = /^\/bills\/billers\/([^/]+)\/products$/.exec(path);
    if (req.method === 'GET' && products) {
      const list: Record<string, unknown[]> = {
        'data-mtn': [
          {
            code: 'mtn-1gb-30d',
            name: 'MTN 1GB',
            amountMinor: '50000',
            isAmountFixed: true,
            validity: '30 days',
          },
        ],
        'cable-dstv': [
          { code: 'dstv-padi', name: 'DStv Padi', amountMinor: '440000', isAmountFixed: true },
        ],
      };
      return this.send(res, 200, list[products[1]!] ?? []);
    }

    if (req.method === 'POST' && path === '/bills/validate') {
      const id = String(body.customerIdentifier ?? '');
      if (id.endsWith('0000'))
        return this.send(res, 422, { code: 'BILL_VALIDATION_FAILED', message: 'Invalid number' });
      return this.send(res, 200, {
        billerId: body.billerId,
        type: body.type,
        customerIdentifier: id,
        customerName: 'ADA OBI',
        vendType:
          body.type === 'ELECTRICITY' ? (id.startsWith('9') ? 'POSTPAID' : 'PREPAID') : null,
        minAmountMinor: body.type === 'ELECTRICITY' ? '90000' : null,
        maxAmountMinor: body.type === 'ELECTRICITY' ? '50000000' : null,
        outstandingMinor: null,
        address: '1 Test Street, Ikeja',
      });
    }

    const byKey = /^\/bills\/by-key\/([A-Za-z0-9_-]+)$/.exec(path);
    if (req.method === 'GET' && byKey) {
      const b = this.bills.get(byKey[1]!);
      return b ? this.send(res, 200, this.view(b)) : this.send(res, 404, { code: 'NOT_FOUND' });
    }

    if (req.method === 'POST' && path === '/bills') {
      const key = String(req.headers['idempotency-key'] ?? '');
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(key))
        return this.send(res, 400, { code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Bad key' });
      const existing = this.bills.get(key);
      if (existing) {
        if (existing.body !== raw) return this.send(res, 409, { code: 'IDEMPOTENCY_KEY_REUSED' });
        return this.send(res, 201, this.view(existing));
      }
      this.payCalls.push({ key, body });
      const mode = this.payModes.shift() ?? 'success';
      if (mode === 'insufficient-funds')
        return this.send(res, 422, { code: 'INSUFFICIENT_FUNDS', message: 'Wallet too low' });
      const amount = String(
        body.amountMinor ?? (body.productCode === 'dstv-padi' ? '440000' : '50000'),
      );
      const id = String(body.customerIdentifier);
      const vendType =
        body.type === 'ELECTRICITY' ? (id.startsWith('9') ? 'POSTPAID' : 'PREPAID') : null;
      const b: FakeBill = {
        reference: `VMB${(++this.seq).toString().padStart(8, '0')}`,
        idempotencyKey: key,
        status: mode === 'pending' ? 'PENDING' : 'SUCCESSFUL',
        type: String(body.type),
        billerId: String(body.billerId),
        productCode: typeof body.productCode === 'string' ? body.productCode : null,
        customerIdentifier: id,
        vendType,
        amountMinor: amount,
        token: mode !== 'pending' && vendType === 'PREPAID' ? '2045-3302-7712-4466-0011' : null,
        body: raw,
      };
      this.bills.set(key, b);
      this.balanceMinor -= BigInt(amount);
      if (mode === 'create-then-500') return this.send(res, 500, { code: 'INTERNAL_ERROR' });
      return this.send(res, 201, this.view(b));
    }

    return this.send(res, 404, { code: 'NOT_FOUND', message: `No route ${path}` });
  }
}
