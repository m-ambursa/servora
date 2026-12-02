import { createHmac, randomInt } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

interface FakeTxn {
  id: number;
  reference: string;
  amount: number;
  currency: string;
  status: 'abandoned' | 'success' | 'failed' | 'ongoing';
  fees: number;
}

interface FakeRefund {
  id: number;
  transaction: string;
  amount: number;
  status: 'pending' | 'processed' | 'failed';
}

/**
 * Local stand-in for the Paystack HTTP API, shaped after Paystack's documented responses. It lets
 * integration tests drive the REAL PaystackGateway adapter end to end (HTTP, auth header, JSON
 * mapping, HMAC webhooks) without network access. Test code only; never shipped.
 */
export class FakePaystack {
  readonly secret = `sk_test_fake_${randomInt(1e9)}`;
  readonly txns = new Map<string, FakeTxn>();
  readonly refunds: FakeRefund[] = [];
  readonly calls: string[] = [];
  /** What POST /refund returns next. */
  refundMode: 'pending' | 'processed' | 'failed' | 'error500' = 'processed';
  /** Make verify return HTTP 500 (gateway outage). */
  verifyDown = false;
  private server!: Server;
  url = '';

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Simulates the customer completing checkout. */
  pay(
    reference: string,
    opts: { amountKobo?: bigint; currency?: string; status?: FakeTxn['status'] } = {},
  ) {
    const t = this.txns.get(reference);
    if (!t) throw new Error(`unknown reference ${reference}`);
    if (opts.amountKobo !== undefined) t.amount = Number(opts.amountKobo);
    if (opts.currency) t.currency = opts.currency;
    t.status = opts.status ?? 'success';
    t.fees = Math.min(200_000, Math.ceil(t.amount * 0.015));
  }

  sign(body: string): string {
    return createHmac('sha512', this.secret).update(body).digest('hex');
  }

  chargeSuccessEvent(reference: string): string {
    const t = this.txns.get(reference)!;
    return JSON.stringify({
      event: 'charge.success',
      data: { id: t.id, reference, amount: t.amount, currency: t.currency, status: 'success' },
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${this.secret}`)
      return send(401, { status: false, message: 'Invalid key' });
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length
      ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, string>)
      : {};
    const url = new URL(req.url ?? '/', this.url);
    this.calls.push(`${req.method} ${url.pathname}`);

    if (req.method === 'POST' && url.pathname === '/transaction/initialize') {
      const reference = body.reference!;
      const t: FakeTxn = {
        id: randomInt(1e9),
        reference,
        amount: Number(body.amount),
        currency: body.currency ?? 'NGN',
        status: 'abandoned',
        fees: 0,
      };
      this.txns.set(reference, t);
      return send(200, {
        status: true,
        message: 'Authorization URL created',
        data: {
          authorization_url: `https://checkout.paystack.test/${reference}`,
          access_code: 'ac_x',
          reference,
        },
      });
    }
    const verify = /^\/transaction\/verify\/(.+)$/.exec(url.pathname);
    if (req.method === 'GET' && verify) {
      if (this.verifyDown) return send(500, { status: false, message: 'Server error' });
      const t = this.txns.get(decodeURIComponent(verify[1]!));
      if (!t) return send(404, { status: false, message: 'Transaction reference not found' });
      return send(200, {
        status: true,
        message: 'Verification successful',
        data: {
          id: t.id,
          reference: t.reference,
          amount: t.amount,
          currency: t.currency,
          status: t.status,
          fees: t.fees,
          channel: 'card',
          gateway_response: t.status === 'success' ? 'Approved' : 'Declined',
          paid_at: t.status === 'success' ? new Date().toISOString() : null,
          customer: { email: 'pii@example.com' },
          authorization: { last4: '4081' },
        },
      });
    }
    if (req.method === 'POST' && url.pathname === '/refund') {
      if (this.refundMode === 'error500')
        return send(500, { status: false, message: 'Server error' });
      const r: FakeRefund = {
        id: randomInt(1e9),
        transaction: body.transaction!,
        amount: Number(body.amount),
        status: this.refundMode,
      };
      this.refunds.push(r);
      return send(200, {
        status: true,
        message: 'Refund has been queued for processing',
        data: { id: r.id, amount: r.amount, status: r.status, transaction: { id: r.transaction } },
      });
    }
    const fetchRefund = /^\/refund\/(\d+)$/.exec(url.pathname);
    if (req.method === 'GET' && fetchRefund) {
      const r = this.refunds.find((x) => String(x.id) === fetchRefund[1]);
      return r
        ? send(200, { status: true, data: r })
        : send(404, { status: false, message: 'Refund not found' });
    }
    if (req.method === 'GET' && url.pathname === '/refund') {
      const tx = url.searchParams.get('transaction');
      return send(200, { status: true, data: this.refunds.filter((r) => r.transaction === tx) });
    }
    return send(404, { status: false, message: 'Not found' });
  }
}
