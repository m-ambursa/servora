import { createHmac, randomInt } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

interface FakeReserved {
  accountReference: string;
  accountName: string;
  customerEmail: string;
  accounts: Array<{
    bankCode: string;
    bankName: string;
    accountNumber: string;
    accountName: string;
  }>;
}

interface FakeTransfer {
  transactionReference: string;
  paymentReference: string;
  accountReference: string;
  amountNaira: string;
  status: 'PAID' | 'PENDING' | 'FAILED';
  currencyCode: string;
}

/**
 * Local stand-in for the Monnify API (auth, reserved accounts, transaction lookup), shaped after
 * Monnify's documented responses, so integration tests drive the REAL MonnifyGateway end to end.
 * Test code only; never shipped. Every request body it received is kept in `bodies` so tests can
 * check what was (and was not) sent.
 */
export class FakeMonnify {
  readonly apiKey = `MK_TEST_${randomInt(1e9)}`;
  readonly secretKey = `SK_${randomInt(1e9)}`;
  readonly contractCode = '7059707855';
  readonly reserved = new Map<string, FakeReserved>();
  readonly transfers = new Map<string, FakeTransfer>();
  readonly calls: string[] = [];
  readonly bodies: string[] = [];
  /** Create succeeds at Monnify but the response is lost (timeout-like 502). */
  loseNextCreateResponse = false;
  private seq = 0;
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

  /** Someone sends money to a reserved account; returns the webhook body. */
  transfer(
    accountReference: string,
    amountKobo: bigint,
    opts: { status?: FakeTransfer['status']; currencyCode?: string } = {},
  ): { body: string; transactionReference: string } {
    this.seq += 1;
    const t: FakeTransfer = {
      transactionReference: `MNFY|20|${Date.now()}|${this.seq}`,
      paymentReference: `MNFY|PR|${Date.now()}|${this.seq}`,
      accountReference,
      amountNaira: `${amountKobo / 100n}.${(amountKobo % 100n).toString().padStart(2, '0')}`,
      status: opts.status ?? 'PAID',
      currencyCode: opts.currencyCode ?? 'NGN',
    };
    this.transfers.set(t.transactionReference, t);
    return { body: this.webhookFor(t), transactionReference: t.transactionReference };
  }

  webhookFor(t: FakeTransfer): string {
    return JSON.stringify({
      eventType: 'SUCCESSFUL_TRANSACTION',
      eventData: {
        transactionReference: t.transactionReference,
        paymentReference: t.paymentReference,
        amountPaid: t.amountNaira,
        paymentStatus: t.status,
        product: { type: 'RESERVED_ACCOUNT', reference: t.accountReference },
      },
    });
  }

  sign(body: string): string {
    return createHmac('sha512', this.secretKey).update(body).digest('hex');
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    if (raw) this.bodies.push(raw);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const url = new URL(req.url ?? '/', this.url);
    this.calls.push(`${req.method} ${url.pathname}`);

    if (url.pathname === '/api/v1/auth/login') {
      const basic = Buffer.from(`${this.apiKey}:${this.secretKey}`).toString('base64');
      if (req.headers.authorization !== `Basic ${basic}`)
        return send(401, { requestSuccessful: false, responseMessage: 'Unauthorized' });
      return send(200, {
        requestSuccessful: true,
        responseBody: { accessToken: 'fake-token', expiresIn: 3600 },
      });
    }
    if (req.headers.authorization !== 'Bearer fake-token')
      return send(401, { requestSuccessful: false, responseMessage: 'Unauthorized' });

    if (req.method === 'POST' && url.pathname === '/api/v2/bank-transfer/reserved-accounts') {
      const ref = String(body.accountReference);
      if (body.contractCode !== this.contractCode)
        return send(400, { requestSuccessful: false, responseMessage: 'Invalid contract code' });
      if (this.reserved.has(ref))
        return send(422, {
          requestSuccessful: false,
          responseMessage: 'You cannot reserve more than one account for a customer',
        });
      const id = (body.bvn ?? body.nin) as string | undefined;
      if (!id || id === '00000000000')
        return send(400, {
          requestSuccessful: false,
          responseMessage: 'BVN/NIN validation failed',
        });
      this.seq += 1;
      const r: FakeReserved = {
        accountReference: ref,
        accountName: String(body.accountName),
        customerEmail: String(body.customerEmail),
        accounts: [
          {
            bankCode: '035',
            bankName: 'Wema bank',
            accountNumber: `50${String(this.seq).padStart(8, '0')}`,
            accountName: `Mon-${String(body.accountName)}`,
          },
          {
            bankCode: '50515',
            bankName: 'Moniepoint Microfinance Bank',
            accountNumber: `66${String(this.seq).padStart(8, '0')}`,
            accountName: `Mon-${String(body.accountName)}`,
          },
        ],
      };
      this.reserved.set(ref, r);
      if (this.loseNextCreateResponse) {
        this.loseNextCreateResponse = false;
        return send(502, {});
      }
      return send(200, { requestSuccessful: true, responseBody: { ...r, status: 'ACTIVE' } });
    }

    const reservedMatch = /^\/api\/v2\/bank-transfer\/reserved-accounts\/(.+)$/.exec(url.pathname);
    if (req.method === 'GET' && reservedMatch) {
      const r = this.reserved.get(decodeURIComponent(reservedMatch[1]!));
      if (!r) return send(404, { requestSuccessful: false, responseMessage: 'Account not found' });
      return send(200, { requestSuccessful: true, responseBody: { ...r, status: 'ACTIVE' } });
    }

    const txMatch = /^\/api\/v2\/transactions\/(.+)$/.exec(url.pathname);
    if (req.method === 'GET' && txMatch) {
      const t = this.transfers.get(decodeURIComponent(txMatch[1]!));
      if (!t)
        return send(404, { requestSuccessful: false, responseMessage: 'Transaction not found' });
      return send(200, {
        requestSuccessful: true,
        responseBody: {
          transactionReference: t.transactionReference,
          paymentReference: t.paymentReference,
          amountPaid: t.amountNaira,
          totalPayable: t.amountNaira,
          paymentStatus: t.status,
          paymentMethod: 'ACCOUNT_TRANSFER',
          currencyCode: t.currencyCode,
          paidOn: new Date().toISOString(),
          product: { type: 'RESERVED_ACCOUNT', reference: t.accountReference },
          accountDetails: { accountName: 'PAYER PERSON', accountNumber: '0123456789' },
        },
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/v2/merchant/transactions/query') {
      const ref = url.searchParams.get('paymentReference');
      const t = [...this.transfers.values()].find((x) => x.paymentReference === ref);
      if (!t)
        return send(404, { requestSuccessful: false, responseMessage: 'Transaction not found' });
      return send(200, {
        requestSuccessful: true,
        responseBody: {
          transactionReference: t.transactionReference,
          paymentReference: t.paymentReference,
          amountPaid: t.amountNaira,
          paymentStatus: t.status,
          currencyCode: t.currencyCode,
        },
      });
    }
    return send(404, { requestSuccessful: false, responseMessage: 'Not found' });
  }
}
